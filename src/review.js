// Entry point for the Actions job. Reads the job the Worker dispatched,
// applies reviewbot.json, and posts one review on the PR, or, for a reply
// job, hands off to reply.js.
import { pathToFileURL } from "node:url";
import { loadConfig, requireEnv, readJob } from "./config.js";
import { decide, trusted } from "./policy.js";
import { client, installationToken, appSlug, GitHubError } from "./github.js";
import { ignored, renderDiff, validLines, splitComments, settleVerdict, anchorByQuote } from "./diff.js";
import { buildMessages, parseReview } from "./prompt.js";
import { complete } from "./openrouter.js";
import { rotation } from "./models.js";
import { redactor } from "./log.js";
import { reply, fetchThreads, isSettled, isOpenPoint, staleRequests, approveIfSettled, heldMarker, footer, fetchChecks, stalePR } from "./reply.js";
import { siblingsOf, checksBrief, prFacts, renderFacts } from "./facts.js";
import { definitionsOf, downloadTree, headContext, namesIn, usesOf } from "./lookup.js";
import { verify } from "./verify.js";
import { syncDiff, syncPrompt } from "./sync.js";
import { statuses, statusApi } from "./status.js";

// Set once the job is parsed, so the top-level failure handler can scrub too.
let scrub = String;

// Every job runs on a token without Contents write. Only resolving a review
// thread needs it, so that one call gets its own short-lived token.
const JOB_PERMISSIONS = { contents: "read", issues: "write", pull_requests: "write", checks: "read" };
const RESOLVE_PERMISSIONS = { contents: "write", pull_requests: "write" };
const RESOLVE_MUTATION = `mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { id } } }`;

const VERDICT_EVENT = { approve: "APPROVE", comment: "COMMENT", request_changes: "REQUEST_CHANGES" };
const VERDICT_STATUS = { approve: "Reviewed: approved", comment: "Reviewed: commented", request_changes: "Reviewed: changes requested" };

// The run being read back is this job's own run in the review repo, which is
// not the repo under review, so it is named here rather than taken from the
// job.
const API_RUNS = () => `/repos/${process.env.GITHUB_REPOSITORY}/actions/runs`;

async function main() {
  const job = readJob();
  const cfg = loadConfig();
  const log = install(job);
  log(`job: ${job.event} ${job.action} on ${job.ref ?? "<repo>"}#${job.pr}`);

  const decision = decide(job, cfg);
  log(`decision: ${decision.review ? "review" : "skip"} (${decision.reason})`);
  if (!decision.review) return;

  const appId = requireEnv("APP_ID");
  const privateKey = requireEnv("APP_PRIVATE_KEY");
  const token = await installationToken(appId, privateKey, job.installation, JOB_PERMISSIONS);
  const api = client(token);
  const base = `/repos/${job.repo}`;

  if (decision.reply) {
    const slug = await appSlug(appId, privateKey);
    const resolveThread = async (id) => {
      const writer = client(await installationToken(appId, privateKey, job.installation, RESOLVE_PERMISSIONS));
      await writer.graphql(RESOLVE_MUTATION, { id });
    };
    await reply({ api, token, job, cfg, log, slug, resolveThread, apiKey: requireEnv("OPENROUTER_API_KEY") });
    return;
  }

  // The eyes reaction only applies to a /review issue comment; a reply job's
  // comment_id names a review comment, not an issue comment, and is handled above.
  if (job.comment_id) {
    await api.post(`${base}/issues/comments/${job.comment_id}/reactions`, { content: "eyes" }).catch((e) => log(`reaction failed: ${e.message}`));
  }

  const pr = await api.get(`${base}/pulls/${job.pr}`);
  const stale = stalePR(pr);
  if (stale) {
    log(`${stale}, not reviewing`);
    return;
  }
  const setStatus = statuses({ getApi: statusApi(appId, privateKey, job.installation), repo: job.repo, log });
  const done = (description) => setStatus(pr.head.sha, "success", description);
  await setStatus(pr.head.sha, "pending", "Reviewing");
  const marker = `<!-- review-bot head=${pr.head.sha} -->`;
  // Asked again just before the post, and of a forced review too: a /review
  // typed during the automatic run sees the same diff. A competing run can
  // finish and post between the two asks.
  const alreadyReviewed = async () => {
    const reviews = await api.paginate(`${base}/pulls/${job.pr}/reviews`);
    return reviews.some((r) => r.body?.includes(marker));
  };
  if (await alreadyReviewed()) {
    log(`already reviewed ${pr.head.sha}, skipping`);
    await done("Already reviewed this commit");
    return;
  }

  const prFiles = await api.paginate(`${base}/pulls/${job.pr}/files`);
  const sync = await syncDiff({ api, base, pr, prFiles, cfg, log });
  // A sync PR is read as the fork's patch on upstream. Inline comments still
  // anchor to the PR's own diff, so prFiles stays for that.
  const files = sync ? sync.files : prFiles;
  if (sync) log(`sync mode: ${files.length} of ${prFiles.length} changed files differ from upstream ${sync.upstream.slice(0, 7)}`);
  const prView = sync ? { ...pr, changed_files: files.length, additions: sum(files, "additions"), deletions: sum(files, "deletions") } : pr;
  const diff = renderDiff(files, cfg);
  if (!diff.text && !sync?.empty) {
    log("no reviewable text diff, skipping");
    await done("No text diff to review");
    return;
  }

  let settled = [];
  let open = null;
  try {
    const slug = await appSlug(appId, privateKey);
    const { threads } = await fetchThreads(api.graphql, job.repo, job.pr);
    const point = (t) => ({
      id: t.comments.nodes[0].databaseId,
      path: t.comments.nodes[0].path,
      body: t.comments.nodes[0].body,
      // Anyone can reply on a public repo, so only a trusted answer is passed on.
      answer: t.comments.nodes.slice(1).findLast((c) => trusted(c.author?.login, cfg))?.body,
    });
    settled = threads.filter((t) => isSettled(t, slug)).map(point);
    open = threads.filter((t) => isOpenPoint(t, slug)).map(point);
  } catch (e) {
    log(`earlier points unavailable, reviewing without them: ${e.message}`);
  }

  let tree = null;
  let review;
  let model = null;
  let comments = [];
  let unchecked = false;
  let audit = null;
  if (sync?.empty) {
    review = { summary: sync.note, verdict: "approve", complete: true, comments: [] };
    log("sync mode: nothing fork-specific to review, no model run");
  } else {
    // The head commit, read once: the facts take the code around each change from
    // it and the check on the comments takes declarations from it.
    try {
      tree = await downloadTree(token, job.repo, pr.head.sha);
    } catch (e) {
      log(`repository unreadable at head, reviewing on the diff alone: ${e.message}`);
    }

    // A claim the model cannot check from the diff comes out as a guess, so it
    // gets the code around each change at head, what sits beside added files,
    // and the check runs.
    let facts = "";
    try {
      const context = tree ? headContext(tree, files, cfg) : null;
      const siblings = await siblingsOf(api, job.repo, pr.base.ref, files, cfg);
      const checks = checksBrief(await fetchChecks(api, job.repo, pr.head.sha, log));
      const { declarations, uses } = tree ? related(tree, files, diff, cfg) : {};
      facts = renderFacts({ context, siblings, declarations, uses, checks, pr: prFacts({ files, baseRef: pr.base.ref }), max_chars: cfg.max_facts_chars });
      const shown = [...(context?.values() ?? [])].filter(Boolean).length;
      log(`facts: ${shown} files with surrounding code, ${declarations?.length ?? 0} declarations, ${uses?.length ?? 0} callers, ${siblings.size} folders listed, checks ${checks ? "read" : "unavailable"}`);
    } catch (e) {
      log(`facts unavailable, reviewing on the diff alone: ${e.message}`);
    }

    ({ value: review, model } = await complete({
      apiKey: requireEnv("OPENROUTER_API_KEY"),
      models: rotation(cfg),
      messages: buildMessages({ pr: prView, sync: sync ? syncPrompt(sync) : "", diffText: diff.text, omitted: diff.omitted, cut: diff.cut, settled, open: open ?? [], facts }),
      accept: parseReview,
      maxTokens: cfg.max_output_tokens,
      log,
    }));
    log(`model ${model} returned ${review.comments.length} comments, verdict ${review.verdict}`);

    const patches = new Map(files.map((f) => [f.filename, f.patch]));
    comments = anchorByQuote(review.comments, patches);
    if (cfg.verify !== false && comments.length) {
      try {
        audit = await verify({ comments, files, pr, dir: tree, cfg, apiKey: requireEnv("OPENROUTER_API_KEY"), log });
        comments = audit.kept;
      } catch (e) {
        unchecked = true;
        log(`verify failed, posting unchecked: ${e.message}`);
      }
    }
  }

  const dropped = audit ? droppedNote({ ...audit, verdict: review.verdict }) : "";
  const unseen = diff.omitted.filter((o) => o.reason === "diff budget exhausted").map((o) => o.path);
  const outcome = settleVerdict({ verdict: review.verdict, kept: comments, unchecked, unseen, open: open?.length ?? null, complete: review.complete });
  const valid = new Map(prFiles.map((f) => [f.filename, validLines(f.patch)]));
  const split = splitComments(comments, valid, outcome.verdict);
  const { inline, stray } = split;
  review.verdict = split.verdict;
  if (review.verdict !== outcome.verdict || outcome.note) log(`verdict ${review.verdict}: ${outcome.note.split("\n")[0] || "request without an inline comment"}`);

  const footerMarker = outcome.held && open?.length ? `${marker}\n${heldMarker(open.map((p) => p.id), outcome.own)}` : marker;
  const body = (extra) => [review.summary, sync && !sync.empty ? sync.note : "", outcome.note, extra.length ? `**Other notes**\n${extra.map(fmtStray).join("\n")}` : "", dropped, footer(model, review.verdict, footerMarker)].filter(Boolean).join("\n\n");
  const event = cfg.post_verdicts ? VERDICT_EVENT[review.verdict] : "COMMENT";

  // Nothing is published yet, so this is the last cheap point to notice the
  // run was superseded. The runner never signals node on a cancelled run, so
  // reading the run back is the only barrier.
  if (await superseded()) {
    log("run was cancelled while the model worked, not posting");
    return;
  }
  if (await alreadyReviewed()) {
    log(`already reviewed ${pr.head.sha} while this run worked, not posting a second`);
    await done("Already reviewed this commit");
    return;
  }
  // The PR may have merged or moved on while the model worked.
  const stillCurrent = stalePR(await api.get(`${base}/pulls/${job.pr}`), pr.head.sha);
  if (stillCurrent) {
    log(`${stillCurrent}, not posting`);
    await done(`Not posted: ${stillCurrent}`);
    return;
  }

  const CANCELLED = "run was cancelled";
  const movedOn = async () => stalePR(await api.get(`${base}/pulls/${job.pr}`), pr.head.sha) ?? ((await superseded()) ? CANCELLED : null);
  const post = (payload) => postReview({ post: () => api.post(`${base}/pulls/${job.pr}/reviews`, payload), posted: alreadyReviewed, stale: movedOn, log });
  let notPosted;
  try {
    notPosted = await post({ commit_id: pr.head.sha, event, body: body(stray), comments: inline });
    if (!notPosted) log(`posted review: ${inline.length} inline, ${stray.length} in body`);
  } catch (e) {
    if (!(e instanceof GitHubError && e.status === 422) || inline.length === 0) throw e;
    log(`inline comments rejected (${e.message}), posting body only`);
    notPosted = await post({ commit_id: pr.head.sha, event, body: body([...inline, ...stray]) });
  }
  if (notPosted) {
    // A cancelled run leaves the status to the newer run on the same head.
    if (notPosted !== CANCELLED) await done(`Not posted: ${notPosted}`);
    return;
  }
  await done(VERDICT_STATUS[review.verdict]);

  if (event === "COMMENT" && review.verdict === "comment" && !outcome.own && cfg.post_verdicts) {
    await liftStaleRequests({ api, base, job, pr, appId, privateKey, log }).catch((e) => log(`earlier requests not lifted: ${e.message}`));
  }

  // The threads may have been settled while the model worked, and no reply
  // will come after this review to lift it.
  if (event === "COMMENT" && outcome.held && !outcome.own && cfg.post_verdicts) {
    const slug = await appSlug(appId, privateKey);
    await approveIfSettled({ api, repo: job.repo, pr: job.pr, slug, cfg, model, log }).catch((e) => log(`held review not lifted: ${e.message}`));
  }
}

// related looks up what the diff relies on but does not show: declarations of
// the names its added lines use, and callers of the functions it changes.
function related(dir, files, { cut, omitted }, { ignore_paths = [] }) {
  const read = files.filter((f) => f.patch && !ignored(f.filename, ignore_paths));
  const { used, changed } = namesIn(read.map((f) => f.patch));
  // A file the diff budget cut is not one the model has read.
  const unread = new Set([...cut, ...omitted.map((o) => o.path)]);
  const shown = new Map(read.filter((f) => !unread.has(f.filename)).map((f) => [f.filename, validLines(f.patch)]));
  return { declarations: definitionsOf(dir, used, { ignore_paths, shown }), uses: usesOf(dir, changed, { ignore_paths, shown }) };
}

const BASIS_NOTE = { recalled: "It rests on something the model recalled.", assumed: "It rests on code that was not shown." };

// GitHub refuses a body over 65,536 characters, and the rest of it needs room.
const DROPPED_ROOM = 20000;

// asText shows model text as it was written, cut to max characters. Markdown
// never reads a character reference as syntax, so nothing in the text can end the
// fold, open a block or hide what follows, and GitHub links no name inside code.
function asText(text, max) {
  const plain = text.replaceAll("<span>$</span>", "$").trim();
  const cut = plain.length > max ? `${plain.slice(0, max)}...` : plain;
  const escaped = cut.replace(/[!-+/:-@[-`{-~]/g, (c) => `&#${c.charCodeAt(0)};`);
  return `<code>${escaped.replace(/\r?\n/g, "<br>")}</code>`;
}

// droppedNote lists the comments the audit dropped, folded, so a person can spot
// a real finding that was lost. verdict is the one the review gave before the
// audit.
export function droppedNote({ kept, dropped, model, verdict }) {
  if (!dropped.length) return "";
  const items = [];
  let room = DROPPED_ROOM;
  for (const c of dropped) {
    const why = [c.reason && asText(c.reason, 500), BASIS_NOTE[c.basis]].filter(Boolean).join(" ") || "No reason given.";
    const item = `- ${asText(c.path, 300)}${Number.isFinite(c.line) ? `:${c.line}` : ""}: ${asText(c.body, 1500)}<br>**Why it was dropped:** ${why}`;
    if (item.length > room) break;
    items.push(item);
    room -= item.length;
  }
  if (items.length < dropped.length) items.push(`- ${dropped.length - items.length} more not listed, to keep this review short enough to post.`);
  const lost = verdict === "request_changes" && !kept.length ? " The review asked for changes before this check." : "";
  const n = dropped.length === 1 ? "1 comment" : `${dropped.length} comments`;
  return `<details>\n<summary>${n} dropped by the check</summary>\n\n\`${model}\` judged these wrong or unproven. They are not findings and need no reply.${lost}\n\n${items.join("\n")}\n\n</details>`;
}

// postReview retries a review GitHub answered with a 5xx, once, and returns
// why it gave up instead, or null once the review is up. A 5xx can still have
// created the review, and the head can move during the wait, so both are
// checked before the second post.
export async function postReview({ post, posted, stale, log, wait = 5000 }) {
  try {
    await post();
    return null;
  } catch (e) {
    if (!(e instanceof GitHubError && e.status >= 500)) throw e;
    log(`review post got ${e.status}, retrying once`);
    await new Promise((r) => setTimeout(r, wait));
    if (await posted()) {
      log("the review was created despite the error");
      return null;
    }
    const reason = await stale();
    if (reason) {
      log(`${reason}, not retrying`);
      return reason;
    }
    await post();
    return null;
  }
}

// liftStaleRequests dismisses the bot's own earlier CHANGES_REQUESTED reviews
// once the threads they started are settled and this head has no request.
async function liftStaleRequests({ api, base, job, pr, appId, privateKey, log }) {
  const slug = await appSlug(appId, privateKey);
  const { threads, truncated } = await fetchThreads(api.graphql, job.repo, job.pr);
  const reviews = await api.paginate(`${base}/pulls/${job.pr}/reviews`);
  for (const r of staleRequests({ reviews, threads, slug, headSha: pr.head.sha, truncated })) {
    await api.put(`${base}/pulls/${job.pr}/reviews/${r.id}/dismissals`, { message: `Superseded by the review of ${pr.head.sha.slice(0, 7)}, which has no blocking findings, and its threads are settled.` });
    log(`dismissed an earlier request for changes on ${r.commit_id.slice(0, 7)}`);
  }
}

// calledOff is what a run that has been superseded looks like. A cancelled run
// reports conclusion cancelled while status is still in_progress, because the
// runner is waiting on a process it never managed to signal, so conclusion alone
// is the case that actually happens.
export const calledOff = (run) => run?.status === "completed" || run?.conclusion === "cancelled";

// superseded reports whether this job's own run has already been called off.
// It reads the run with the workflow's token rather than the App's, so the
// App is not given actions: read it has no other use for.
async function superseded() {
  const runId = process.env.GITHUB_RUN_ID;
  if (!runId || !process.env.GITHUB_TOKEN) return false;
  try {
    const run = await client(process.env.GITHUB_TOKEN).get(`${API_RUNS()}/${runId}`);
    return calledOff(run);
  } catch (e) {
    // Unknowable is not cancelled, and failing closed here would cost a real
    // review over a transient API blip. The marker check is the backstop for
    // the duplicate this is really about.
    console.error(scrub(`run status unavailable: ${e.message}`));
    return false;
  }
}

function install(job) {
  const r = redactor(job);
  scrub = r.scrub;
  return r.log;
}

const sum = (list, key) => list.reduce((n, f) => n + f[key], 0);

const fmtStray = (c) => `- \`${c.path}\`${Number.isFinite(c.line) ? `:${c.line}` : ""}: ${c.body}`;

// main runs on import only when this file is the entry point, so a test can
// import the helpers above without the job starting and reaching for a token.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((e) => {
    console.error(scrub(e?.stack ?? e));
    process.exit(1);
  });
}
