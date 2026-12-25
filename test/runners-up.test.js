// How the weekly refresh records the runners-up in reviewbot.json.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { withRunnersUp } from "../src/refresh-models.js";
import { RUNNERS_KEY } from "../src/models.js";

const CONFIG = new URL("../reviewbot.json", import.meta.url);

test("the runners-up land in the config beside the pins, and the pins survive", () => {
  // Built, not read from reviewbot.json, which the weekly refresh rewrites.
  const before = JSON.stringify({ models: ["a/pin:free", "b/pin:free"], post_verdicts: true });
  const after = withRunnersUp(before, ["c/spare:free", "d/spare:free"]);
  const config = JSON.parse(after);
  assert.deepEqual(config.models, JSON.parse(before).models, "the pins are untouched");
  assert.deepEqual(config[RUNNERS_KEY], ["c/spare:free", "d/spare:free"]);
  // Every key the operator set is still there with the same value.
  for (const [key, value] of Object.entries(JSON.parse(before))) {
    if (key === "models") continue;
    assert.deepEqual(config[key], value, `${key} survived`);
  }
});

test("importing the module does not run the weekly job", () => {
  const before = readFileSync(CONFIG, "utf8");
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", 'await import("./src/refresh-models.js")'], { encoding: "utf8" });
  assert.doesNotMatch(out, /catalog:/, `no catalog fetch on import, got: ${out}`);
  assert.equal(readFileSync(CONFIG, "utf8"), before, "the config on disk is untouched");
});

test("a week with no runners-up clears a stale list instead of keeping it", () => {
  // A review cannot notice a stale name is no longer free.
  const stale = withRunnersUp(readFileSync(CONFIG, "utf8"), ["old/gone:free"]);
  assert.ok(RUNNERS_KEY in JSON.parse(stale));
  assert.ok(!(RUNNERS_KEY in JSON.parse(withRunnersUp(stale, []))), "the key is gone, not left empty");
});

test("a config that never had runners-up is left alone, key for key", () => {
  // Compares parsed shape, not bytes. Built, not read: the refresh adds the key.
  const before = JSON.stringify({ models: ["a/pin:free"], post_verdicts: true });
  assert.deepEqual(JSON.parse(withRunnersUp(before, [])), JSON.parse(before));
});
