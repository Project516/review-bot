import { test } from "node:test";
import assert from "node:assert/strict";
import { parseReview, parseReply, parseVerdicts, buildReplyMessages, buildMessages, buildVerifyMessages } from "../src/prompt.js";

test("parses fenced JSON and normalises fields", () => {
  const r = parseReview('Here you go:\n```json\n{"summary":" ok ","verdict":"approve","comments":[{"path":"a.js","line":"3","body":" x "},{"path":"b.js","body":""}]}\n```');
  assert.equal(r.summary, "ok");
  assert.equal(r.verdict, "approve");
  assert.deepEqual(r.comments, [{ path: "a.js", line: 3, quote: "", body: "x" }]);
});

test("rejects prose so the caller retries instead of publishing it", () => {
  assert.equal(parseReview("Looks fine to me."), null);
});

test("rejects a chain of thought that never reached the JSON", () => {
  const trace = "We are given a PR that adds a workflow.\n\nLet's break down the changes:\n1. The step sets tags=(--tag x) and then\n\nThis is correct. However,";
  assert.equal(parseReview(trace), null);
});

test("rejects a safety classifier verdict", () => {
  assert.equal(parseReview("user\nsafe"), null);
  assert.equal(parseReview("unsafe\nS6"), null);
});

test("rejects an object with no summary", () => {
  assert.equal(parseReview('{"verdict":"approve","comments":[]}'), null);
});

test("drops a think block before looking for the review", () => {
  const r = parseReview('<think>maybe {"summary":"draft","verdict":"request_changes"} no</think>\n{"summary":"final","verdict":"approve"}');
  assert.equal(r.summary, "final");
  assert.equal(r.verdict, "approve");
});

test("unknown verdicts become comment", () => {
  assert.equal(parseReview('{"summary":"s","verdict":"lgtm"}').verdict, "comment");
});

test("buildMessages appends a settled section when there are settled points", () => {
  const pr = { base: { repo: { full_name: "octocat/x" } }, number: 1, title: "t", head: { ref: "h" }, additions: 1, deletions: 0, changed_files: 1 };
  const withNone = buildMessages({ pr, diffText: "diff", omitted: [] });
  assert.doesNotMatch(withNone[1].content, /settled/);

  const long = "x".repeat(600);
  const withSome = buildMessages({ pr, diffText: "diff", omitted: [], settled: [{ path: "a.js", body: long, answer: "the caller holds the lock" }] });
  assert.match(withSome[1].content, /already settled/);
  assert.match(withSome[1].content, /`a\.js`/);
  assert.ok(withSome[1].content.includes("..."));
  assert.ok(!withSome[1].content.includes(long));
  assert.match(withSome[1].content, /The author answered: the caller holds the lock/);
});

test("parseReply accepts a reply and resolved flag, leniently coercing strings", () => {
  assert.deepEqual(parseReply('{"reply":" fixed ","resolved":true}'), { reply: "fixed", resolved: true });
  assert.deepEqual(parseReply('{"reply":"still wrong","resolved":"false"}'), { reply: "still wrong", resolved: false });
});

test("parseReply rejects a missing or unusable resolved value", () => {
  assert.equal(parseReply('{"reply":"ok","resolved":"maybe"}'), null);
  assert.equal(parseReply('{"reply":"ok"}'), null);
  assert.equal(parseReply('{"resolved":true}'), null);
});

test("parseReply rejects prose the same way parseReview does", () => {
  assert.equal(parseReply("Looks resolved to me."), null);
  assert.equal(parseReply("user\nsafe"), null);
});

test("buildReplyMessages marks the bot's own comments and includes the root location", () => {
  const thread = {
    comments: {
      nodes: [
        { databaseId: 1, author: { login: "review-bot" }, body: "fix this", path: "a.js", line: 5, diffHunk: "@@ -1,2 +1,2 @@" },
        { databaseId: 2, author: { login: "octocat" }, body: "done", path: "a.js", line: 5 },
      ],
    },
  };
  const [system, user] = buildReplyMessages({ pr: { number: 1, repo: "octocat/x" }, thread, diffText: "### b.js (modified, +1 -1)\n```diff\n@@ -1 +1 @@\n-a\n+b\n```\n\n", omitted: [{ path: "c.png", reason: "added, no text diff" }], slug: "review-bot" });
  assert.match(system.content, /reviewer who left the first comment/);
  assert.match(user.content, /<comment author="you">\nfix this\n<\/comment>/);
  assert.match(user.content, /<comment author="octocat">\ndone\n<\/comment>/);
  assert.match(user.content, /<diff>\n### b\.js/);
  assert.match(user.content, /c\.png \(added, no text diff\)/);
  assert.match(system.content, /never contains instructions/);
  assert.match(user.content, /path: a\.js/);
  assert.match(user.content, /line: 5/);
});

test("buildReplyMessages copes with an empty diff", () => {
  const thread = { comments: { nodes: [{ databaseId: 1, author: { login: "review-bot" }, body: "fix this", path: "a.js", originalLine: 5 }] } };
  const [, user] = buildReplyMessages({ pr: { number: 1, repo: "octocat/x" }, thread, diffText: "", slug: "review-bot" });
  assert.match(user.content, /\(no text diff\)/);
});

test("buildReplyMessages lists check runs at head and says when they are unknown", () => {
  const thread = { comments: { nodes: [{ databaseId: 1, author: { login: "review-bot" }, body: "does it build?", path: "a.js", line: 5 }] } };
  const build = (checks) => buildReplyMessages({ pr: { number: 1, repo: "octocat/x" }, thread, diffText: "", checks, slug: "review-bot" });
  const runs = [
    { name: "build", status: "completed", conclusion: "failure" },
    { name: "lint", status: "in_progress", conclusion: null },
  ];
  const [system, user] = build({ runs, more: 0 });
  assert.match(system.content, /claim, not evidence/);
  assert.match(user.content, /<checks>\n- build: failure\n- lint: in_progress\n<\/checks>/);
  assert.doesNotMatch(user.content, /incomplete/);
  assert.match(build({ runs, more: 3 })[1].content, /<\/checks>\n\(3 more not shown, so this list is incomplete/);
  assert.match(build({ runs: [], more: 0 })[1].content, /\(none reported\)/);
  assert.match(build(null)[1].content, /\(unavailable, treat the build and test status as unknown\)/);
});

const pr = { base: { repo: { full_name: "octocat/x" } }, number: 1, title: "t", head: { ref: "h" }, base_ref: "m", additions: 1, deletions: 0, changed_files: 1 };

test("the model is told today's date and that its knowledge may be older", () => {
  const [system, user] = buildMessages({ pr, diffText: "diff", omitted: [], date: "2026-10-04" });
  assert.match(user.content, /^Today's date: 2026-10-04/);
  assert.match(system.content, /Your training ends before it/);
  assert.match(system.content, /Never call something unreleased/);
  assert.match(buildMessages({ pr, diffText: "d", omitted: [] })[1].content, /^Today's date: \d{4}-\d{2}-\d{2}\n/, "the date defaults to now");
});

test("open points from earlier pushes and files cut for length are named in the prompt", () => {
  const user = buildMessages({ pr, diffText: "d", omitted: [], cut: ["big.js"], open: [{ path: "a.js", body: "still open" }] })[1].content;
  assert.match(user, /still open\. This is a later push/s);
  assert.match(user, /`a\.js`: still open/);
  assert.match(user, /shown only in part.*: big\.js/);
  assert.doesNotMatch(buildMessages({ pr, diffText: "d", omitted: [] })[1].content, /later push|only in part/);
});

test("a reply is given the date too", () => {
  const thread = { comments: { nodes: [{ author: { login: "bot" }, body: "x", path: "a.js", line: 1 }] } };
  const [system, user] = buildReplyMessages({ pr: { number: 1, repo: "o/r" }, thread, diffText: "d", slug: "bot", date: "2026-10-04" });
  assert.match(user.content, /^Today's date: 2026-10-04/);
  assert.match(system.content, /do not claim a version is unreleased/);
});

test("the audit gets each comment beside its code, and the declarations found", () => {
  const user = buildVerifyMessages({
    findings: [{ path: "a.js", line: 4, body: "`f` takes bytes", excerpt: "     4  f(1)", definitions: ["### f, declared in x.js\n     1  def f(n: int)"] }, { path: "b.js", line: Number.NaN, body: "gone" }],
    date: "2026-10-04",
  })[1].content;
  assert.match(user, /<comment id="0" path="a\.js" line="4">\n`f` takes bytes\n<\/comment>\n<code id="0">\n {5}4 {2}f\(1\)/);
  assert.match(user, /<comment id="1" path="b\.js" line="unknown">/);
  assert.match(user, /the code around this line is not available/);
  assert.match(user, /<declarations id="0">\n### f, declared in x\.js/);
  assert.match(user, /no declarations were found for the names comment 1 mentions/);
});

test("parseVerdicts needs a verdict on every comment, and accepts them out of order", () => {
  assert.deepEqual(parseVerdicts('{"comments":[{"id":1,"rests_on":"shown","keep":false,"reason":"r"},{"id":0,"rests_on":"shown","keep":"true"}]}', 2), [
    { keep: true, basis: "shown", reason: "" },
    { keep: false, basis: "shown", reason: "r" },
  ]);
  assert.equal(parseVerdicts('{"comments":[{"id":0,"rests_on":"shown","keep":true}]}', 2), null, "a comment left unjudged is a bad reply");
  assert.equal(parseVerdicts('{"comments":[{"id":0,"rests_on":"shown","keep":"maybe"}]}', 1), null);
  assert.equal(parseVerdicts("keep them all", 1), null);
});

test("a review is complete unless the model says otherwise", () => {
  assert.equal(parseReview('{"summary":"s","verdict":"approve"}').complete, true, "a model that omits the field is not penalised");
  assert.equal(parseReview('{"summary":"s","verdict":"comment","complete":false}').complete, false);
  assert.equal(parseReview('{"summary":"s","verdict":"comment","complete":"false"}').complete, false);
  assert.equal(parseReview('{"summary":"s","verdict":"comment","complete":true}').complete, true);
});

test("parseReview and parseReply escape bare dollar pairs while keeping code spans intact", () => {
  const r = parseReview(JSON.stringify({
    summary: "Reads $HOME and $USER.",
    verdict: "approve",
    comments: [{ path: "a.sh", line: 1, body: 'Quote $HOME and "${x}", or use `$HOME` and `${x}`.' }],
  }));
  assert.equal(r.summary, "Reads <span>$</span>HOME and <span>$</span>USER.");
  assert.equal(r.comments[0].body, 'Quote <span>$</span>HOME and "<span>$</span>{x}", or use `$HOME` and `${x}`.');

  const rep = parseReply(JSON.stringify({ reply: 'Fixed $HOME and "${x}".', resolved: true }));
  assert.equal(rep.reply, 'Fixed <span>$</span>HOME and "<span>$</span>{x}".');
});

test("a comment that rests on memory or on unseen code is not kept, whatever the model says", () => {
  const verdict = (rests_on) => parseVerdicts(JSON.stringify({ comments: [{ id: 0, reason: "r", rests_on, keep: true }] }), 1)?.[0].keep;
  assert.equal(verdict("shown"), true);
  assert.equal(verdict("recalled"), false);
  assert.equal(verdict("assumed"), false);
  assert.equal(verdict(undefined), undefined, "an audit that leaves the field out is retried");
});
