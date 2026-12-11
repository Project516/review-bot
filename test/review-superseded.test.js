// The workflow marks a superseded run cancelled, but the runner never signals
// node. These cases pin the shape of such a run, which a status check alone
// would miss.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { calledOff } from "../src/review.js";

test("a cancelled run is called off before its status flips", () => {
  // The runner is still waiting on a process it never signalled, so status is
  // in_progress and only conclusion says the run is over.
  const run = { status: "in_progress", conclusion: "cancelled" };
  assert.equal(calledOff(run), true, "a cancelled conclusion is enough on its own");
});

test("a run that is over is called off whatever it concluded", () => {
  assert.equal(calledOff({ status: "completed", conclusion: "success" }), true);
  assert.equal(calledOff({ status: "completed", conclusion: "failure" }), true);
  assert.equal(calledOff({ status: "completed" }), true, "no conclusion yet is still over");
});

test("a live run is not called off", () => {
  // The ordinary case must stay false or nothing would be posted.
  assert.equal(calledOff({ status: "in_progress", conclusion: null }), false);
  assert.equal(calledOff({ status: "queued", conclusion: null }), false);
});

test("a run that could not be read is not treated as cancelled", () => {
  // Failing closed here would cost a real review over a transient API blip, and
  // the marker check is the backstop for the duplicate this is really about.
  assert.equal(calledOff(undefined), false);
  assert.equal(calledOff(null), false);
  assert.equal(calledOff({}), false);
});

test("the review step gets the token superseded() reads its run with", () => {
  const workflow = readFileSync(new URL("../.github/workflows/review.yml", import.meta.url), "utf8");
  assert.match(workflow, /^\s+GITHUB_TOKEN: \$\{\{ github\.token \}\}$/m);
});
