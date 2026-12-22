// Answers a reply on one of the bot's inline review comments: asks the model
// whether the concern still stands and posts the reply. When settled, resolves
// the thread and lifts a CHANGES_REQUESTED review once every thread it raised
// is settled. The settled marker is the state that counts; a failed resolve is
// logged and changes nothing else.
import { buildReplyMessages, parseReply } from "./prompt.js";
import { complete } from "./openrouter.js";
import { rotation } from "./models.js";
import { renderDiff } from "./diff.js";
import { definitionsOf, downloadTree, filesNamedIn, identifiers, readFileAt, textsOf, usesOf, windowOf } from "./lookup.js";

const SETTLED_MARKER = "<!-- review-bot settled -->";
const HEAD_MARKER = "<!-- review-bot head=";
const HELD_MARKER = /<!-- review-bot held=([\d,]+)( own)? -->\s*$/;
const FAILED_MARKER = "<!-- review-bot reply-failed -->";

// failedReplyBody is the note the workflow's failure step leaves in a thread
// whose reply run died. It is not an answer: the thread reads as if it were not
// there, so the next reply, or a rerun, is answered.
export const failedReplyBody = (runUrl) => `review-bot could not answer this reply: the run failed.${runUrl ? ` [Run log](${runUrl})` : ""}\n\n${FAILED_MARKER}`;

// comments drops failure notes, so the thread is read as people and answers.
const comments = (thread) => thread.comments.nodes.filter((c, i) => i === 0 || !c.body?.includes(FAILED_MARKER));

// heldMarker names the root comments of the threads that kept a review from
// approving, and with `own` the threads the review itself started count too.
// Only the end of the body is read back, so the model cannot forge it.
export const heldMarker = (ids, own = false) => `<!-- review-bot held=${ids.join(",")}${own ? " own" : ""} -->`;

function parseHeld(body) {
  const m = body?.match(HELD_MARKER);
  return { ids: (m?.[1] ?? "").split(",").filter(Boolean).map(Number), own: Boolean(m?.[2]) };
}

const THREADS_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      headRefOid
      reviewThreads(first: 100) {
        pageInfo { hasNextPage }
        nodes {
          id
          isResolved
          comments(first: 100) {
            pageInfo { hasNextPage }
            nodes {
              databaseId
              author { login }
              body
              path
              line
              originalLine
              diffHunk
              pullRequestReview { databaseId }
            }
          }
        }
      }
    }
  }
}`;

export async function fetchThreads(graphql, repo, pr) {
  const [owner, name] = repo.split("/");
  const data = await graphql(THREADS_QUERY, { owner, name, number: pr });
  const node = data.repository.pullRequest;
  const threads = node.reviewThreads.nodes;
  // Only the first page is fetched. truncated tells a caller the list is not
  // the whole story, so it must not approve on it.
  const truncated = node.reviewThreads.pageInfo.hasNextPage || threads.some((t) => t.comments.pageInfo?.hasNextPage);
  return { headRefOid: node.headRefOid, threads, truncated };
}

// GraphQL reports a bot's login as the bare App slug; REST appends "[bot]".
// isGraphQLBot compares against the thread and mutation data, which is all
// GraphQL; isBot compares against REST data, namely the reviews list.
function isGraphQLBot(login, slug) {
  return typeof login === "string" && typeof slug === "string" && login.toLowerCase() === slug.toLowerCase();
}

export function isBot(login, slug) {
  return isGraphQLBot(login, `${slug}[bot]`);
}

export function findThread(threads, rootId) {
  return threads.find((t) => t.comments.nodes[0]?.databaseId === rootId);
}

function latestComment(thread) {
  return comments(thread).at(-1);
}

// Counts the bot's replies, excluding the root comment.
function botReplyCount(thread, slug) {
  return comments(thread).slice(1).filter((c) => isGraphQLBot(c.author?.login, slug)).length;
}

// isSettled is true once the bot's latest comment in the thread carries the
// marker, which survives a human toggling the thread's resolved state.
export function isSettled(thread, slug) {
  const last = latestComment(thread);
  return isGraphQLBot(last?.author?.login, slug) && last.body.includes(SETTLED_MARKER);
}

// A thread the bot started that nobody has settled or resolved.
export function isOpenPoint(thread, slug) {
  return isGraphQLBot(thread.comments.nodes[0]?.author?.login, slug) && !thread.isResolved && !isSettled(thread, slug);
}

// skipReason says why a reply job should not get an answer, or null to proceed.
export function skipReason(thread, slug) {
  if (!thread) return "thread not found";
  const root = thread.comments.nodes[0];
  if (!isGraphQLBot(root.author?.login, slug)) return "root comment is not the bot's";
  if (isGraphQLBot(latestComment(thread).author?.login, slug)) return "bot already answered the latest comment";
  if (botReplyCount(thread, slug) >= 3) return "bot has replied 3 times already, leaving it for the owner";
  return null;
}

// latestBotReview picks the bot's most recent review that still counts,
// ignoring ones it dismissed or left pending, and the empty COMMENTED reviews
// GitHub wraps each thread reply in: only a real review carries the head
// marker. Reviews come back chronological.
export function latestBotReview(reviews, slug) {
  return reviews
    .filter((r) => isBot(r.user?.login, slug) && r.body?.includes(HEAD_MARKER))
    .filter((r) => r.state !== "DISMISSED" && r.state !== "PENDING")
    .at(-1);
}

// shouldApprove decides whether settling `thread` clears the bot's last
// review. A CHANGES_REQUESTED review must still apply to the current head,
// have no stray comments, and have every thread it rooted settled, counting
// `thread` itself since its marker was just posted. A COMMENTED review lifts
// only when it carries a held marker and every thread the marker covers is
// settled. review is REST data (`id`), threads are GraphQL (`databaseId`); the
// numbers match. `thread` may be omitted for a COMMENTED review.
export function shouldApprove({ review, threads, thread, slug, headRefOid, postVerdicts, truncated = false }) {
  if (!postVerdicts) return { approve: false, reason: "post_verdicts is false" };
  if (truncated) return { approve: false, reason: "too many threads to check them all" };
  if (!review) return { approve: false, reason: "no open review from the bot" };
  if (review.state === "COMMENTED") return shouldLiftHeld({ review, threads, thread, slug, headRefOid });
  const root = thread.comments.nodes[0];
  if (root.pullRequestReview?.databaseId !== review.id) {
    return { approve: false, reason: "thread is not from the latest review" };
  }
  if (review.state !== "CHANGES_REQUESTED") return { approve: false, reason: `latest review state is ${review.state}` };
  if (review.commit_id !== headRefOid) return { approve: false, reason: "latest review predates the current head" };
  if (review.body?.includes("**Other notes**")) return { approve: false, reason: "latest review has stray comments outstanding" };
  const unsettled = unsettledOwn({ review, threads, thread, slug });
  if (unsettled) return { approve: false, reason: `${unsettled} other thread(s) from that review are not settled` };
  return { approve: true, reason: "all points from the last review are settled" };
}

function shouldLiftHeld({ review, threads, thread, slug, headRefOid }) {
  const { ids: held, own } = parseHeld(review.body);
  if (!held.length) return { approve: false, reason: "latest review state is COMMENTED" };
  if (review.commit_id !== headRefOid) return { approve: false, reason: "latest review predates the current head" };
  if (review.body.includes("**Other notes**")) return { approve: false, reason: "latest review has stray comments outstanding" };
  const done = held.filter((id) => {
    const t = threads.find((x) => x.comments.nodes[0]?.databaseId === id);
    return t && (t.isResolved || isSettled(t, slug));
  });
  if (done.length < held.length) return { approve: false, reason: `${held.length - done.length} thread(s) that held the review are not settled` };
  const unsettled = own ? unsettledOwn({ review, threads, thread, slug }) : 0;
  if (unsettled) return { approve: false, reason: `${unsettled} thread(s) from that review are not settled` };
  return { approve: true, reason: "all points that held the last review are settled" };
}

// Counts the threads `review` started that are not settled, other than `thread`.
function unsettledOwn({ review, threads, thread, slug }) {
  return threads.filter((t) => t.comments.nodes[0]?.pullRequestReview?.databaseId === review.id && t.id !== thread?.id && !isSettled(t, slug)).length;
}

// staleRequests are the bot's own CHANGES_REQUESTED reviews on earlier heads
// that a new non-blocking review can lift: every thread the old review started
// has been settled or resolved. A COMMENTED review does not replace a
// CHANGES_REQUESTED one on GitHub, so without this the old request stays.
export function staleRequests({ reviews, threads, slug, headSha, truncated = false }) {
  if (truncated) return [];
  return reviews.filter(
    (r) =>
      isBot(r.user?.login, slug) &&
      r.state === "CHANGES_REQUESTED" &&
      r.commit_id !== headSha &&
      !threads.some((t) => t.comments.nodes[0]?.pullRequestReview?.databaseId === r.id && isOpenPoint(t, slug)),
  );
}

// stalePR says why a review or reply read on this PR must not be posted, or null.
// A moved head has its own run queued, so the old one stands down.
export function stalePR(pr, reviewedSha) {
  if (pr.state !== "open") return `PR is ${pr.state}`;
  if (reviewedSha && pr.head.sha !== reviewedSha) return `head moved to ${pr.head.sha.slice(0, 7)}`;
  return null;
}

export function footer(model, verdict, marker) {
  return `---\n<sub>review-bot, ${model ? `model ${model}` : "no model run"}, verdict ${verdict}</sub>\n${marker}`;
}

// fetchChecks lists the first page of check runs on a commit as
// { runs: [{ name, status, conclusion }], more }, where more counts the runs
// past that page, or null when they cannot be read, so the model is told they
// are unknown rather than that nothing ran.
export async function fetchChecks(api, repo, sha, log) {
  try {
    const res = await api.get(`/repos/${repo}/commits/${sha}/check-runs?per_page=100`);
    const runs = res.check_runs.map((c) => ({ name: c.name, status: c.status, conclusion: c.conclusion }));
    return { runs, more: Math.max(0, res.total_count - runs.length) };
  } catch (e) {
    log(`checks unavailable: ${e.message}`);
    return null;
  }
}

// codeFor is what the repository holds on one thread: the code at the comment,
// the files the author names, and the declarations and callers of the names
// anyone mentions.
export function codeFor(dir, thread, { ignore_paths = [], max_chars = 40000 } = {}) {
  const root = thread.comments.nodes[0];
  const said = comments(thread).map((c) => c.body).join("\n");
  const names = identifiers(said, 12);
  const blocks = [];
  const line = root.line ?? root.originalLine;
  const text = readFileAt(dir, root.path);
  if (text != null && line) {
    // Narrowed to fit half the room rather than dropped: it is the code in question.
    const views = [60, 15, 0].map((around) => `### ${root.path}\n${windowOf(textsOf(text), [line], around)}`);
    blocks.push((views.find((v) => v.length <= max_chars / 2) ?? views.at(-1)).slice(0, max_chars / 2));
  }
  for (const [path, code] of filesNamedIn(dir, said)) if (path !== root.path) blocks.push(`### ${path}\n${code}`);
  blocks.push(...definitionsOf(dir, names, { ignore_paths, lines: 25 }), ...usesOf(dir, names, { ignore_paths }));
  let room = max_chars;
  return blocks.filter((b) => b.length <= room && (room -= b.length) >= 0).join("\n\n");
}

export async function reply({ api, token, job, cfg, log, slug, resolveThread, apiKey }) {
  const { headRefOid, threads } = await fetchThreads(api.graphql, job.repo, job.pr);
  const thread = findThread(threads, job.thread);
  const reason = skipReason(thread, slug);
  if (reason) {
    log(`reply: ${reason}`);
    return;
  }

  const root = thread.comments.nodes[0];
  const files = await api.paginate(`/repos/${job.repo}/pulls/${job.pr}/files`);
  // The commented file goes first so the diff budget never squeezes it out.
  const diff = renderDiff(files, { ...cfg, first: root.path });
  const checks = await fetchChecks(api, job.repo, headRefOid, log);

  let code = "";
  try {
    code = codeFor(await downloadTree(token, job.repo, headRefOid), thread, cfg);
  } catch (e) {
    log(`repository unreadable at head, answering from the diff alone: ${e.message}`);
  }

  const { value, model } = await complete({
    apiKey,
    models: rotation(cfg),
    messages: buildReplyMessages({ pr: { number: job.pr, repo: job.repo }, thread: { ...thread, comments: { ...thread.comments, nodes: comments(thread) } }, diffText: diff.text, omitted: diff.omitted, cut: diff.cut, checks, code, slug }),
    accept: parseReply,
    maxTokens: cfg.max_output_tokens,
    log,
  });

  const marker = value.resolved ? `\n\n${SETTLED_MARKER}` : "";
  // The model must not be able to mark a thread settled by writing the marker itself.
  const text = value.reply.replaceAll(SETTLED_MARKER, "").trim();
  const body = `${text}\n\n<sub>review-bot, model ${model}</sub>${marker}`;
  const stale = stalePR(await api.get(`/repos/${job.repo}/pulls/${job.pr}`));
  if (stale) {
    log(`reply: ${stale}, not posting`);
    return;
  }
  await api.post(`/repos/${job.repo}/pulls/${job.pr}/comments/${job.thread}/replies`, { body });
  log(`reply: posted, resolved=${value.resolved}`);
  if (!value.resolved) return;

  await resolveThread(thread.id).catch((e) => log(`reply: resolve failed: ${e.message}`));

  await approveIfSettled({ api, repo: job.repo, pr: job.pr, thread, slug, cfg, model, log });
}

// Re-reads the threads and the bot's latest review, and approves the head when
// shouldApprove clears it. A reply in another thread of the same review may
// have settled it while the model was thinking.
export async function approveIfSettled({ api, repo, pr, thread, slug, cfg, model, log }) {
  const fresh = await fetchThreads(api.graphql, repo, pr);
  const reviews = await api.paginate(`/repos/${repo}/pulls/${pr}/reviews`);
  const review = latestBotReview(reviews, slug);
  const decision = shouldApprove({ review, threads: fresh.threads, thread, slug, headRefOid: fresh.headRefOid, postVerdicts: cfg.post_verdicts, truncated: fresh.truncated });
  if (!decision.approve) {
    log(`reply: not approving (${decision.reason})`);
    return;
  }

  const stale = stalePR(await api.get(`/repos/${repo}/pulls/${pr}`), fresh.headRefOid);
  if (stale) {
    log(`reply: ${stale}, not approving`);
    return;
  }

  const headMarker = `<!-- review-bot head=${fresh.headRefOid} -->`;
  await api.post(`/repos/${repo}/pulls/${pr}/reviews`, {
    commit_id: fresh.headRefOid,
    event: "APPROVE",
    body: `All points from the last review are settled in the threads.\n\n${footer(model, "approve", headMarker)}`,
  });
  log("reply: approved, settled review lifted");
}
