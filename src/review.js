// Entry point for the Actions job. Reads the job the Worker dispatched,
// applies reviewbot.json, and posts one review on the PR, or, for a reply
// job, hands off to reply.js.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { loadConfig, requireEnv } from "./config.js";
import { decide } from "./policy.js";
import { client, installationToken, appSlug, GitHubError } from "./github.js";
import { renderDiff, validLines, splitComments, settleVerdict, anchorByQuote } from "./diff.js";
import { buildMessages, parseReview } from "./prompt.js";
import { complete } from "./openrouter.js";
import { rotate } from "./models.js";
import { redactor } from "./log.js";
import { reply, fetchThreads, isSettled, isOpenPoint, staleRequests, approveIfSettled, heldMarker, footer, fetchChecks, stalePR } from "./reply.js";
import { siblingsOf, checksBrief, prFacts, renderFacts } from "./facts.js";
import { downloadTree, headContext } from "./lookup.js";
import { verify } from "./verify.js";
import { syncDiff, syncPrompt } from "./sync.js";

// Set once the job is parsed, so the top-level failure handler can scrub too.
let scrub = String;

// Every job runs on a token without Contents write. Only resolving a review
// thread needs it, so that one call gets its own short-lived token.
const JOB_PERMISSIONS = { contents: "read", issues: "write", pull_requests: "write", checks: "read" };
const RESOLVE_PERMISSIONS = { contents: "write", pull_requests: "write" };
const RESOLVE_MUTATION = `mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { id } } }`;

const VERDICT_EVENT = { approve: "APPROVE", comment: "COMMENT", request_changes: "REQUEST_CHANGES" };

// The run being read back is this job's own run in the review repo, which is
// not the repo under review, so it is named here rather than taken from the
// job.
const API_RUNS = () => `/repos/${process.env.GITHUB_REPOSITORY}/actions/runs`;

// readJob takes EVENT_JSON when set, for a run by hand, and otherwise the
// repository_dispatch payload from the file Actions writes to GITHUB_EVENT_PATH.
// By hand, with APP_ID, APP_PRIVATE_KEY and OPENROUTER_API_KEY in .env:
//   EVENT_JSON='{"event":"pull_request","action":"opened","repo":"you/x","pr":1,"installation":123,"author":"you","sender":"you","draft":false,"ref":"local"}' \
//   REVIEWBOT_POLICY='{"owner":"you","allowed_repo_owners":["you"],"allowed_authors":["you"]}' node --env-file=.env src/review.js
function readJob() {
  if (process.env.EVENT_JSON) return JSON.parse(process.env.EVENT_JSON);
  return JSON.parse(readFileSync(requireEnv("GITHUB_EVENT_PATH"), "utf8")).client_payload;
}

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
    await reply({ api, job, cfg, log, slug, resolveThread, apiKey: requireEnv("OPENROUTER_API_KEY") });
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
  const marker = `<!-- review-bot head=${pr.head.sha} -->`;
  // Asked here and again just before the post, and asked of a forced
  // review too. The marker says this head has been read already, and a
  // /review typed while the automatic review was still working is looking
  // at the same diff the automatic one is looking at, so the second one has
  // nothing to add. The gap between the two asks is one model call, which
  // is long enough for a competing run to finish and post in between.
  const alreadyReviewed = async () => {
    const reviews = await api.paginate(`${base}/pulls/${job.pr}/reviews`);
    return reviews.some((r) => r.body?.includes(marker));
  };
  if (await alreadyReviewed()) {
    log(`already reviewed ${pr.head.sha}, skipping`);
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
    return;
  }

  let settled = [];
  let open = null;
  try {
    const slug = await appSlug(appId, privateKey);
    const { threads } = await fetchThreads(api.graphql, job.repo, job.pr);
    const point = (t) => ({ id: t.comments.nodes[0].databaseId, path: t.comments.nodes[0].path, body: t.comments.nodes[0].body });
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

    // The model sees a diff and nothing else, so a claim it cannot check from the
    // diff comes out as a guess. Hand it the code around each change at head, what
    // else sits beside the files it adds, and the check runs at head, so those
    // guesses stop.
    let facts = "";
    try {
      const context = tree ? headContext(tree, files, cfg) : null;
      const siblings = await siblingsOf(api, job.repo, pr.base.ref, files, cfg);
      const checks = checksBrief(await fetchChecks(api, job.repo, pr.head.sha, log));
      facts = renderFacts({ context, siblings, checks, pr: prFacts({ files, baseRef: pr.base.ref }), max_chars: cfg.max_facts_chars });
      const shown = [...(context?.values() ?? [])].filter(Boolean).length;
      log(`facts: ${shown} files with surrounding code, ${[...siblings.keys()].filter((k) => !k.endsWith("/")).length} folders listed, checks ${checks ? "read" : "unavailable"}`);
    } catch (e) {
      log(`facts unavailable, reviewing on the diff alone: ${e.message}`);
    }

    ({ value: review, model } = await complete({
      apiKey: requireEnv("OPENROUTER_API_KEY"),
      models: rotate(cfg.models, cfg.model_runners_up ?? [], cfg),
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
        comments = await verify({ comments, files, dir: tree, cfg, apiKey: requireEnv("OPENROUTER_API_KEY"), log });
      } catch (e) {
        unchecked = true;
        log(`verify failed, posting unchecked: ${e.message}`);
      }
    }
  }

  const unseen = diff.omitted.filter((o) => o.reason === "diff budget exhausted").map((o) => o.path);
  const outcome = settleVerdict({ verdict: review.verdict, kept: comments, unchecked, unseen, open: open?.length ?? null, complete: review.complete });
  const valid = new Map(prFiles.map((f) => [f.filename, validLines(f.patch)]));
  const split = splitComments(comments, valid, outcome.verdict);
  const { inline, stray } = split;
  review.verdict = split.verdict;
  if (review.verdict !== outcome.verdict || outcome.note) log(`verdict ${review.verdict}: ${outcome.note || "request without an inline comment"}`);

  const footerMarker = outcome.held && open?.length ? `${marker}\n${heldMarker(open.map((p) => p.id), outcome.own)}` : marker;
  const body = (extra) => reviewBody({ summary: review.summary, sync: sync && !sync.empty ? sync.note : "", note: outcome.note, stray: extra, verdict: review.verdict, footer: footer(model, review.verdict, footerMarker) });
  const event = cfg.post_verdicts ? VERDICT_EVENT[review.verdict] : "COMMENT";

  // Nothing has been published up to here, so this is the last cheap moment
  // to notice the run was superseded. A run that something replaced is
  // marked cancelled without the runner signalling node, so it used to carry
  // on and post a review several seconds after the run that replaced it had
  // already started. Reading the run back is the only barrier that works.
  if (await superseded()) {
    log("run was cancelled while the model worked, not posting");
    return;
  }
  if (await alreadyReviewed()) {
    log(`already reviewed ${pr.head.sha} while this run worked, not posting a second`);
    return;
  }
  // The PR may have merged or moved on while the model worked.
  const stillCurrent = stalePR(await api.get(`${base}/pulls/${job.pr}`), pr.head.sha);
  if (stillCurrent) {
    log(`${stillCurrent}, not posting`);
    return;
  }

  try {
    await api.post(`${base}/pulls/${job.pr}/reviews`, { commit_id: pr.head.sha, event, body: body(stray), comments: inline });
    log(`posted review: ${inline.length} inline, ${stray.length} in body`);
  } catch (e) {
    if (!(e instanceof GitHubError && e.status === 422) || inline.length === 0) throw e;
    log(`inline comments rejected (${e.message}), posting body only`);
    await api.post(`${base}/pulls/${job.pr}/reviews`, { commit_id: pr.head.sha, event, body: body([...inline, ...stray]) });
  }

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

const COLLAPSED = { comment: "Review: not approved", request_changes: "Review: changes requested" };

// reviewBody folds a review that does not approve into a closed <details>, so a
// big PR's list of unread files does not fill the page. The footer stays out,
// so the model name and the markers are always there.
export function reviewBody({ summary, sync = "", note = "", stray = [], verdict, footer }) {
  const text = [summary, sync, note, stray.length ? `**Other notes**\n${stray.map(fmtStray).join("\n")}` : ""].filter(Boolean).join("\n\n");
  const label = COLLAPSED[verdict];
  return [label ? `<details>\n<summary>${label}</summary>\n\n${text}\n\n</details>` : text, footer].join("\n\n");
}

// main runs on import only when this file is the entry point, so a test can
// import the helpers above without the job starting and reaching for a token.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((e) => {
    console.error(scrub(e?.stack ?? e));
    process.exit(1);
  });
}
