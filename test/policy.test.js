import { test } from "node:test";
import assert from "node:assert/strict";
import { decide, trusted } from "../src/policy.js";

const cfg = { owner: "octocat", allowed_repo_owners: ["octocat"], allowed_authors: ["octocat", "helper-bot"] };
const pr = (over) => ({ event: "pull_request", action: "opened", repo: "octocat/x", pr: 1, author: "octocat", sender: "octocat", draft: false, ...over });

test("reviews PRs from allowed authors, case insensitive", () => {
  assert.equal(decide(pr(), cfg).review, true);
  assert.equal(decide(pr({ author: "HELPER-BOT" }), cfg).review, true);
});

test("skips PRs from strangers and drafts", () => {
  assert.equal(decide(pr({ author: "someone" }), cfg).review, false);
  assert.equal(decide(pr({ draft: true }), cfg).review, false);
});

test("skips repos owned by others even for allowed authors", () => {
  assert.equal(decide(pr({ repo: "OtherOrg/x" }), cfg).review, false);
});

test("/review by owner forces a review of anyone's PR", () => {
  const d = decide(pr({ event: "issue_comment", action: "created", author: "someone", sender: "octocat", comment_id: 5 }), cfg);
  assert.equal(d.review, true);
});

test("/review by anyone else is ignored", () => {
  assert.equal(decide(pr({ event: "issue_comment", sender: "helper-bot" }), cfg).review, false);
});

test("a reply from the owner or an allowed author is answered", () => {
  const fromOwner = decide(pr({ event: "pull_request_review_comment", sender: "OCTOCAT", thread: 5 }), cfg);
  assert.deepEqual([fromOwner.review, fromOwner.reply], [true, true]);
  const fromAllowed = decide(pr({ event: "pull_request_review_comment", sender: "helper-bot", thread: 5 }), cfg);
  assert.deepEqual([fromAllowed.review, fromAllowed.reply], [true, true]);
});

test("a reply from anyone else is skipped", () => {
  assert.equal(decide(pr({ event: "pull_request_review_comment", sender: "someone", thread: 5 }), cfg).review, false);
});

test("only the owner and allowed authors are trusted", () => {
  const cfg = { owner: "Octocat", allowed_authors: ["helper"] };
  assert.equal(trusted("octocat", cfg), true);
  assert.equal(trusted("Helper", cfg), true);
  assert.equal(trusted("stranger", cfg), false);
  assert.equal(trusted(undefined, cfg), false);
  assert.equal(trusted(undefined, {}), false, "an unset owner does not match a deleted account");
});
