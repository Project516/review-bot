import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { codeFor, isBot, findThread, isSettled, isOpenPoint, staleRequests, skipReason, latestBotReview, shouldApprove, approveIfSettled, heldMarker, footer, fetchChecks, stalePR, failedReplyBody } from "../src/reply.js";

const SLUG = "review-bot";
const bot = (login) => ({ login });

// Thread/comment data comes from GraphQL, which reports the bot's login as
// the bare slug (REST appends "[bot]", used only for the reviews list).
const comment = (over) => ({ databaseId: 1, author: bot(SLUG), body: "issue", path: "a.js", line: 1, ...over });

test("isBot matches the app's login case-insensitively, with the bot suffix", () => {
  assert.equal(isBot(`${SLUG}[bot]`, SLUG), true);
  assert.equal(isBot(`${SLUG.toUpperCase()}[BOT]`, SLUG), true);
  assert.equal(isBot("octocat", SLUG), false);
  assert.equal(isBot(undefined, SLUG), false);
});

test("a failed-reply note is not an answer", () => {
  const note = { databaseId: 3, author: bot(SLUG), body: failedReplyBody("https://example.test/run/1") };
  const human = { databaseId: 2, author: bot("octocat"), body: "fixed it" };
  // A rerun of the failed job still answers the human.
  assert.equal(skipReason({ comments: { nodes: [comment(), human, note] } }, SLUG), null);
  // The note does not count toward the reply limit.
  const notes = [4, 5, 6].map((id) => ({ ...note, databaseId: id }));
  assert.equal(skipReason({ comments: { nodes: [comment(), human, ...notes] } }, SLUG), null);
  // A settled thread stays settled under a note.
  const settled = { databaseId: 2, author: bot(SLUG), body: "ok\n\n<!-- review-bot settled -->" };
  assert.equal(isSettled({ comments: { nodes: [comment(), settled, note] } }, SLUG), true);
  assert.match(note.body, /\[Run log\]\(https:\/\/example\.test\/run\/1\)/);
});

test("findThread locates the thread rooted at the given comment id", () => {
  const threads = [{ comments: { nodes: [comment({ databaseId: 5 })] } }, { comments: { nodes: [comment({ databaseId: 9 })] } }];
  assert.equal(findThread(threads, 9), threads[1]);
  assert.equal(findThread(threads, 404), undefined);
});

test("isSettled is true only when the bot's latest comment carries the marker", () => {
  const settled = { comments: { nodes: [comment(), { databaseId: 2, author: bot(SLUG), body: "fixed\n\n<!-- review-bot settled -->" }] } };
  const notYet = { comments: { nodes: [comment(), { databaseId: 2, author: bot(SLUG), body: "still wrong" }] } };
  const humanLast = { comments: { nodes: [comment(), { databaseId: 2, author: bot(SLUG), body: "fixed\n\n<!-- review-bot settled -->" }, { databaseId: 3, author: bot("octocat"), body: "thanks" }] } };
  assert.equal(isSettled(settled, SLUG), true);
  assert.equal(isSettled(notYet, SLUG), false);
  assert.equal(isSettled(humanLast, SLUG), false);
});

test("skipReason rejects a missing thread, a human root, an already-answered thread, and a maxed-out thread", () => {
  assert.equal(skipReason(undefined, SLUG), "thread not found");

  const humanRoot = { comments: { nodes: [comment({ author: bot("octocat") })] } };
  assert.equal(skipReason(humanRoot, SLUG), "root comment is not the bot's");

  const answered = { comments: { nodes: [comment(), { databaseId: 2, author: bot(SLUG), body: "already replied" }] } };
  assert.equal(skipReason(answered, SLUG), "bot already answered the latest comment");

  const maxed = {
    comments: {
      nodes: [
        comment(),
        { databaseId: 2, author: bot(SLUG), body: "1" },
        { databaseId: 3, author: bot("octocat"), body: "still no" },
        { databaseId: 4, author: bot(SLUG), body: "2" },
        { databaseId: 5, author: bot("octocat"), body: "still no" },
        { databaseId: 6, author: bot(SLUG), body: "3" },
        { databaseId: 7, author: bot("octocat"), body: "last word" },
      ],
    },
  };
  assert.equal(skipReason(maxed, SLUG), "bot has replied 3 times already, leaving it for the owner");

  const fresh = { comments: { nodes: [comment(), { databaseId: 2, author: bot("octocat"), body: "reply" }] } };
  assert.equal(skipReason(fresh, SLUG), null);
});

test("latestBotReview ignores dismissed and pending reviews, reply wrappers and other users", () => {
  // Reviews come from REST, which appends "[bot]" to the App's login.
  const reviews = [
    { id: 1, user: bot(`${SLUG}[bot]`), state: "CHANGES_REQUESTED", body: "fix it\n<!-- review-bot head=abc -->" },
    { id: 2, user: bot("octocat"), state: "APPROVED", body: "" },
    { id: 3, user: bot(`${SLUG}[bot]`), state: "DISMISSED", body: "<!-- review-bot head=abc -->" },
    { id: 4, user: bot(`${SLUG}[bot]`), state: "PENDING", body: "<!-- review-bot head=abc -->" },
    // The wrapper GitHub creates around one of the bot's thread replies.
    { id: 5, user: bot(`${SLUG}[bot]`), state: "COMMENTED", body: "" },
  ];
  assert.equal(latestBotReview(reviews, SLUG).id, 1);
  assert.equal(latestBotReview([], SLUG), undefined);
});

test("shouldApprove requires the settled thread to belong to a current, unfinished review with no stray comments", () => {
  const thread = { id: "t1", comments: { nodes: [{ ...comment(), pullRequestReview: { databaseId: 100 } }] } };
  const otherThread = { id: "t2", comments: { nodes: [{ ...comment({ databaseId: 20 }), pullRequestReview: { databaseId: 100 } }] } };
  const review = { id: 100, state: "CHANGES_REQUESTED", commit_id: "sha1", body: "summary" };
  const base = { review, threads: [thread], thread, slug: SLUG, headRefOid: "sha1", postVerdicts: true };

  assert.equal(shouldApprove(base).approve, true);
  assert.equal(shouldApprove({ ...base, postVerdicts: false }).approve, false);
  assert.equal(shouldApprove({ ...base, truncated: true }).approve, false);
  assert.equal(shouldApprove({ ...base, review: undefined }).approve, false);
  assert.equal(shouldApprove({ ...base, review: { ...review, state: "APPROVED" } }).approve, false);
  assert.equal(shouldApprove({ ...base, headRefOid: "sha2" }).approve, false);
  assert.equal(shouldApprove({ ...base, review: { ...review, body: "summary\n\n**Other notes**\n- x" } }).approve, false);
  assert.equal(shouldApprove({ ...base, threads: [thread, otherThread] }).approve, false);
});

test("shouldApprove lifts a comment that only open threads held back, once they are settled", () => {
  const settledReply = { databaseId: 2, author: bot(SLUG), body: "fixed\n\n<!-- review-bot settled -->" };
  const held = (id, over = {}) => ({ id: `t${id}`, isResolved: false, comments: { nodes: [comment({ databaseId: id }), settledReply] }, ...over });
  const body = (ids = [10, 11], extra = "") => `summary\n\nNot approved: 2 earlier points are still open in the threads.${extra}\n\n---\n<sub>x</sub>\n<!-- review-bot head=sha1 -->\n${heldMarker(ids)}`;
  const review = { id: 200, state: "COMMENTED", commit_id: "sha1", body: body() };
  const base = { review, threads: [held(10), held(11)], slug: SLUG, headRefOid: "sha1", postVerdicts: true };

  assert.equal(shouldApprove(base).approve, true, "lifted without a thread, as after a review");
  assert.equal(shouldApprove({ ...base, thread: held(10) }).approve, true, "lifted from a reply");
  assert.equal(shouldApprove({ ...base, threads: [held(10), held(11, { isResolved: true, comments: { nodes: [comment({ databaseId: 11 })] } })] }).approve, true, "a resolved thread is done");

  assert.equal(shouldApprove({ ...base, headRefOid: "sha2" }).approve, false, "the head moved");
  assert.equal(shouldApprove({ ...base, postVerdicts: false }).approve, false);
  assert.equal(shouldApprove({ ...base, truncated: true }).approve, false);
  assert.equal(shouldApprove({ ...base, review: { ...review, body: body([10, 11], "\n\n**Other notes**\n- x") } }).approve, false, "stray comments still block");

  const unsettled = held(11, { comments: { nodes: [comment({ databaseId: 11 })] } });
  assert.equal(shouldApprove({ ...base, threads: [held(10), unsettled] }).approve, false, "a thread is still open");
  assert.equal(shouldApprove({ ...base, threads: [held(10)] }).approve, false, "a thread that cannot be found is not settled");

  const other = { ...review, body: "unseen diff\n\n---\n<sub>x</sub>\n<!-- review-bot head=sha1 -->" };
  assert.equal(shouldApprove({ ...base, review: other }).approve, false, "a comment for another reason stays a comment");
  const forged = { ...review, body: `${heldMarker([10])}\n\nmodel text\n\n---\n<sub>x</sub>\n<!-- review-bot head=sha1 -->` };
  assert.equal(shouldApprove({ ...base, review: forged }).approve, false, "a marker not at the end is ignored");
});

test("shouldApprove lifts a comment held by open threads and its own findings once both are settled", () => {
  const settledReply = { databaseId: 2, author: bot(SLUG), body: "fixed\n\n<!-- review-bot settled -->" };
  const thread = (id, over = {}) => ({ id: `t${id}`, isResolved: false, comments: { nodes: [comment({ databaseId: id }), settledReply] }, ...over });
  const own = (id, nodes = [settledReply]) => thread(id, { comments: { nodes: [comment({ databaseId: id, pullRequestReview: { databaseId: 300 } }), ...nodes] } });
  const review = { id: 300, state: "COMMENTED", commit_id: "sha1", body: `summary\n\n---\n<sub>x</sub>\n<!-- review-bot head=sha1 -->\n${heldMarker([10], true)}` };
  const base = { review, threads: [thread(10), own(20)], slug: SLUG, headRefOid: "sha1", postVerdicts: true };

  assert.equal(shouldApprove(base).approve, true);
  assert.equal(shouldApprove({ ...base, threads: [thread(10), own(20), own(21, [])] }).approve, false, "a finding of this review is still open");
  assert.equal(shouldApprove({ ...base, threads: [thread(10), own(20), own(21, [])], thread: own(21, []) }).approve, true, "the thread just settled counts");
  assert.equal(shouldApprove({ ...base, threads: [thread(10, { comments: { nodes: [comment({ databaseId: 10 })] } }), own(20)] }).approve, false, "an earlier point is still open");
  const openOnly = { ...review, body: review.body.replace(" own -->", " -->") };
  assert.equal(shouldApprove({ ...base, review: openOnly, threads: [thread(10), own(21, [])] }).approve, true, "without own, the review's comments ride along");
});

test("footer names the model, verdict and carries the marker", () => {
  assert.equal(footer("m/x", "approve", "<!-- review-bot head=sha -->"), "---\n<sub>review-bot, model m/x, verdict approve</sub>\n<!-- review-bot head=sha -->");
});

test("fetchChecks keeps name, status and conclusion, counts runs past the first page, and is null when the checks cannot be read", async () => {
  const api = {
    get: async (path) => {
      assert.equal(path, "/repos/o/r/commits/abc/check-runs?per_page=100");
      return { total_count: 101, check_runs: [{ name: "build", status: "completed", conclusion: "success", id: 9 }] };
    },
  };
  assert.deepEqual(await fetchChecks(api, "o/r", "abc", () => {}), { runs: [{ name: "build", status: "completed", conclusion: "success" }], more: 100 });
  const lines = [];
  const denied = { get: async () => { throw new Error("403"); } };
  assert.equal(await fetchChecks(denied, "o/r", "abc", (l) => lines.push(l)), null);
  assert.deepEqual(lines, ["checks unavailable: 403"]);
});

test("an open point is a bot thread nobody has settled or resolved", () => {
  const settled = { comments: { nodes: [comment(), { databaseId: 2, author: bot(SLUG), body: "fixed\n\n<!-- review-bot settled -->" }] } };
  assert.equal(isOpenPoint({ isResolved: false, comments: { nodes: [comment()] } }, SLUG), true);
  assert.equal(isOpenPoint({ isResolved: true, comments: { nodes: [comment()] } }, SLUG), false);
  assert.equal(isOpenPoint({ isResolved: false, ...settled }, SLUG), false);
  assert.equal(isOpenPoint({ isResolved: false, comments: { nodes: [comment({ author: bot("octocat") })] } }, SLUG), false, "a human's thread is not the bot's point");
});

test("an earlier request for changes is lifted only when its own threads are settled and the head moved on", () => {
  const request = (id, over = {}) => ({ id, user: { login: `${SLUG}[bot]` }, state: "CHANGES_REQUESTED", commit_id: "old", ...over });
  const thread = (reviewId, over = {}) => ({ isResolved: false, comments: { nodes: [comment({ pullRequestReview: { databaseId: reviewId } })] }, ...over });
  const lift = (reviews, threads, extra = {}) => staleRequests({ reviews, threads, slug: SLUG, headSha: "new", ...extra }).map((r) => r.id);

  assert.deepEqual(lift([request(1)], [thread(1, { isResolved: true })]), [1]);
  assert.deepEqual(lift([request(1)], []), [1], "a request with no threads has nothing left to settle");
  assert.deepEqual(lift([request(1)], [thread(1)]), [], "an open thread from that review keeps it");
  assert.deepEqual(lift([request(1), request(2)], [thread(2), thread(1, { isResolved: true })]), [1], "a thread from another review does not block this one");
  assert.deepEqual(lift([request(1, { commit_id: "new" })], []), [], "a request on the current head is not stale");
  assert.deepEqual(lift([request(1, { state: "COMMENTED" })], []), []);
  assert.deepEqual(lift([request(1, { user: { login: "octocat" } })], []), [], "someone else's review is never touched");
  assert.deepEqual(lift([request(1)], [], { truncated: true }), [], "unknown threads are not assumed settled");
});

test("approveIfSettled approves the head when the held threads are already settled", async () => {
  const settled = { id: "t", isResolved: true, comments: { nodes: [comment({ databaseId: 10 })], pageInfo: {} } };
  const posted = [];
  const reviews = [{ id: 1, user: bot(`${SLUG}[bot]`), state: "COMMENTED", commit_id: "sha1", body: `x\n<!-- review-bot head=sha1 -->\n${heldMarker([10])}` }];
  const api = {
    graphql: async () => ({ repository: { pullRequest: { headRefOid: "sha1", reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [settled] } } } }),
    paginate: async () => reviews,
    get: async () => ({ state: "open", head: { sha: "sha1" } }),
    post: async (path, body) => posted.push({ path, body }),
  };
  await approveIfSettled({ api, repo: "o/r", pr: 3, slug: SLUG, cfg: { post_verdicts: true }, model: "m/x", log: () => {} });
  assert.equal(posted.length, 1);
  assert.equal(posted[0].path, "/repos/o/r/pulls/3/reviews");
  assert.equal(posted[0].body.event, "APPROVE");
  assert.equal(posted[0].body.commit_id, "sha1");
  assert.match(posted[0].body.body, /^All points from the last review are settled/);
});

test("stalePR stops a post on a PR that is no longer open or whose head moved", () => {
  const open = { state: "open", head: { sha: "abc1234def" } };
  assert.equal(stalePR({ state: "closed", head: { sha: "abc1234def" } }), "PR is closed");
  assert.equal(stalePR({ state: "closed", head: { sha: "abc1234def" } }, "abc1234def"), "PR is closed");
  assert.equal(stalePR(open, "abc1234def"), null);
  assert.equal(stalePR(open), null, "without a reviewed head only the state counts");
  assert.equal(stalePR({ state: "open", head: { sha: "fff9999aaa" } }, "abc1234def"), "head moved to fff9999");
});

test("approveIfSettled does not approve a PR that closed or moved since the threads were read", async () => {
  const settled = { id: "t", isResolved: true, comments: { nodes: [comment({ databaseId: 10 })], pageInfo: {} } };
  const reviews = [{ id: 1, user: bot(`${SLUG}[bot]`), state: "COMMENTED", commit_id: "sha1", body: `x\n<!-- review-bot head=sha1 -->\n${heldMarker([10])}` }];
  for (const pr of [{ state: "closed", head: { sha: "sha1" } }, { state: "open", head: { sha: "sha2" } }]) {
    const posted = [];
    const api = {
      graphql: async () => ({ repository: { pullRequest: { headRefOid: "sha1", reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [settled] } } } }),
      paginate: async () => reviews,
      get: async () => pr,
      post: async (path, body) => posted.push({ path, body }),
    };
    await approveIfSettled({ api, repo: "o/r", pr: 3, slug: SLUG, cfg: { post_verdicts: true }, model: "m/x", log: () => {} });
    assert.equal(posted.length, 0);
  }
});

test("an answer reads the code the thread is about, not only the diff", () => {
  const tree = fileURLToPath(new URL("./fixtures/tree", import.meta.url));
  const nodes = [comment({ path: "app/Main.java", line: 5, body: "`readChunk` can return null" }), comment({ author: bot("octocat"), body: "It cannot, see pkg/exceptions.py" })];
  const code = codeFor(tree, { comments: { nodes } });
  assert.match(code, /### app\/Main\.java\n/);
  assert.match(code, /### pkg\/exceptions\.py\n/, "the file the author points at");
  const elsewhere = [nodes[0], comment({ author: bot("octocat"), body: "The guard is at app/Main.java:3" })];
  assert.match(codeFor(tree, { comments: { nodes: elsewhere } }), /### app\/Main\.java:3\n/, "another line of the same file");
  assert.match(code, /### readChunk, declared in app\/Reader\.java/);
  const tight = codeFor(tree, { comments: { nodes } }, { max_chars: 120 });
  assert.equal(tight, "### app/Main.java\n     5      return Reader.readChunk(in);", "the window narrows to the line itself");
  assert.ok(tight.length <= 120);
});
