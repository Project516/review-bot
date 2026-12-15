import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { statuses, markFailed, CONTEXT } from "../src/status.js";
import { postReview } from "../src/review.js";
import { GitHubError } from "../src/github.js";

function fakeApi({ statuses: existing = [], fail = false, unreadable = false } = {}) {
  const posts = [];
  return {
    posts,
    async post(path, body) {
      if (fail) throw new GitHubError(403, "POST", path, "Resource not accessible by integration");
      posts.push({ path, body });
    },
    async get(path) {
      if (unreadable) throw new GitHubError(502, "GET", path, "");
      return { statuses: existing };
    },
  };
}

test("statuses posts the review-bot context and fetches its token once", async () => {
  const api = fakeApi();
  let tokens = 0;
  const set = statuses({ getApi: async () => (tokens++, api), repo: "o/r", log: () => {} });
  await set("abc", "pending", "Reviewing");
  await set("abc", "success", "x".repeat(200));
  assert.equal(tokens, 1);
  assert.equal(api.posts[0].path, "/repos/o/r/statuses/abc");
  assert.equal(api.posts[0].body.context, CONTEXT);
  assert.equal(api.posts[0].body.state, "pending");
  assert.equal(api.posts[1].body.description.length, 140, "GitHub rejects a longer description");
});

test("a status that cannot be set never stops the review", async () => {
  const lines = [];
  const set = statuses({ getApi: async () => fakeApi({ fail: true }), repo: "o/r", log: (m) => lines.push(m) });
  await set("abc", "pending", "Reviewing");
  const noToken = statuses({ getApi: async () => { throw new Error("permission not granted"); }, repo: "o/r", log: (m) => lines.push(m) });
  await noToken("abc", "pending", "Reviewing");
  assert.equal(lines.length, 2);
  assert.match(lines[1], /not set: permission not granted/);
});

test("a pending status records its head for the failure step", async () => {
  const dir = mkdtempSync(join(tmpdir(), "status-"));
  const before = process.env.RUNNER_TEMP;
  process.env.RUNNER_TEMP = dir;
  try {
    const set = statuses({ getApi: async () => fakeApi(), repo: "o/r", log: () => {} });
    await set("def", "success", "done");
    assert.equal(existsSync(join(dir, "review-bot-sha")), false, "only pending is recorded");
    await set("abc", "pending", "Reviewing");
    assert.equal(readFileSync(join(dir, "review-bot-sha"), "utf8"), "abc");
  } finally {
    if (before === undefined) delete process.env.RUNNER_TEMP;
    else process.env.RUNNER_TEMP = before;
    rmSync(dir, { recursive: true });
  }
});

test("the failure step turns a pending or missing status red", async () => {
  for (const existing of [[{ context: CONTEXT, state: "pending" }], [{ context: "other", state: "success" }]]) {
    const calls = [];
    const changed = await markFailed({ api: fakeApi({ statuses: existing }), repo: "o/r", sha: "abc", set: async (...a) => calls.push(a), log: () => {} });
    assert.equal(changed, true);
    assert.deepEqual(calls, [["abc", "failure", "Review failed, see the run"]]);
  }
});

test("the failure step keeps a final status", async () => {
  // A run that posted its review and then crashed in follow-up work.
  const calls = [];
  const changed = await markFailed({ api: fakeApi({ statuses: [{ context: CONTEXT, state: "success" }] }), repo: "o/r", sha: "abc", set: async (...a) => calls.push(a), log: () => {} });
  assert.equal(changed, false);
  assert.equal(calls.length, 0);
});

test("a status that cannot be read is still marked failed", async () => {
  const calls = [];
  const lines = [];
  const changed = await markFailed({ api: fakeApi({ unreadable: true }), repo: "o/r", sha: "abc", set: async (...a) => calls.push(a), log: (m) => lines.push(m) });
  assert.equal(changed, true);
  assert.equal(calls.length, 1);
  assert.match(lines[0], /unreadable/);
});

const err = (status) => new GitHubError(status, "POST", "/reviews", "");

test("a 5xx on the review post is retried once", async () => {
  let tries = 0;
  const post = async () => {
    if (tries++ === 0) throw err(500);
    return "posted";
  };
  assert.equal(await postReview({ post, posted: async () => false, log: () => {}, wait: 0 }), "posted");
  assert.equal(tries, 2);
});

test("a 5xx that still created the review is not posted twice", async () => {
  let tries = 0;
  const post = async () => {
    tries++;
    throw err(502);
  };
  await postReview({ post, posted: async () => true, log: () => {}, wait: 0 });
  assert.equal(tries, 1);
});

test("other errors on the review post are not retried", async () => {
  let tries = 0;
  const post = async () => {
    tries++;
    throw err(422);
  };
  await assert.rejects(postReview({ post, posted: async () => false, log: () => {}, wait: 0 }), (e) => e.status === 422);
  assert.equal(tries, 1);
});

test("a timed out review step still reaches the failure step", () => {
  // A job timeout cancels the job and skips failure() steps; a step timeout
  // fails the step, so the review step must time out first.
  const wf = readFileSync(new URL("../.github/workflows/review.yml", import.meta.url), "utf8");
  const job = Number(wf.match(/^    timeout-minutes: (\d+)$/m)[1]);
  const step = wf.match(/- run: node src\/review\.js\n\s+timeout-minutes: (\d+)/);
  assert.ok(step, "the review step has its own timeout");
  assert.ok(Number(step[1]) < job);
  assert.match(wf, /- if: failure\(\)\n\s+run: node src\/status\.js/);
});
