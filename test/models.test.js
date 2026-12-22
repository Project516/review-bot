import { test } from "node:test";
import assert from "node:assert/strict";
import { rank, planPins, compare, rotate, rotation, renderReport, renderPins, parseCatalog, settings, ROUTER, carryOverNotes, withNotes, NOTES_HEADING } from "../src/models.js";

// score is the published intelligence index; ctx and out are the context and output cap.
const model = (id, { score = 50, ctx = 262144, out = 32768, free = true, text = true, expiration = null } = {}) => ({
  id: free ? `${id}:free` : id,
  context_length: ctx,
  architecture: { input_modalities: text ? ["text"] : ["image"], output_modalities: ["text"] },
  pricing: { prompt: free ? 0 : 3, completion: free ? 0 : 15 },
  top_provider: { max_completion_tokens: out },
  benchmarks: score == null ? {} : { artificial_analysis: { coding_index: null, agentic_index: null, intelligence_index: score, engineering_index: score / 2 } },
  expiration_date: expiration,
});

test("ranks the free models that can actually review a PR, best intelligence score first", () => {
  const { ranked, rejected, free } = rank([
    model("a/weak", { score: 20 }),
    model("b/strong", { score: 70 }),
    model("c/middle", { score: 45 }),
    model("d/paid", { free: false, score: 99 }),
  ]);
  assert.deepEqual(ranked.map((r) => r.id), ["b/strong:free", "c/middle:free", "a/weak:free"]);
  // A paid model's id never carried :free, so there is nothing to report.
  assert.deepEqual(rejected, []);
  assert.equal(free, 3, "a paid model is not a free model");
});

test("leaves out a model with no published intelligence score, and says why", () => {
  const { ranked, rejected } = rank([model("a/unbenchmarked", { score: null }), model("b/scored", { score: 40 })]);
  assert.deepEqual(ranked.map((r) => r.id), ["b/scored:free"]);
  assert.deepEqual(rejected, [{ id: "a/unbenchmarked:free", reason: "no published intelligence score" }]);
});

test("a model already in the rotation keeps its place when its score goes missing", () => {
  // OpenRouter once dropped the score for most free models in one week.
  const cfg = { models: ["a/pin:free", "b/pin:free", "c/pin:free"], model_runners_up: ["d/spare:free"] };
  const { ranked, rejected } = rank(
    [
      model("a/pin", { score: null }),
      model("b/pin", { score: 10 }),
      model("c/pin", { score: null, ctx: 1024 }),
      model("d/spare", { score: null }),
      model("e/new", { score: 90 }),
      model("f/new-unscored", { score: null }),
    ],
    cfg,
  );
  assert.deepEqual(ranked.map((r) => r.id), ["a/pin:free", "b/pin:free", "d/spare:free", "e/new:free"], "last week's order stands, newcomers go after it");
  assert.deepEqual(ranked.filter((r) => r.held).map((r) => r.id), ["a/pin:free", "d/spare:free"]);
  assert.deepEqual(rejected, [
    { id: "c/pin:free", reason: "context under 200000" },
    { id: "f/new-unscored:free", reason: "no published intelligence score" },
  ], "only the missing score is forgiven, and only for a model already in the rotation");
  const change = compare(cfg.models, ranked, rejected, { ...cfg, model_selection: { pin: 2 } });
  assert.equal(change.changed, true, "c/pin failed a real threshold");
  assert.deepEqual(planPins(ranked, { model_selection: { pin: 2 } }), ["a/pin:free", "b/pin:free"]);
  const body = renderReport({ ranked, rejected, change, cfg: { model_selection: { pin: 2 } }, free: 6 });
  assert.match(body, /## Kept without a score[\s\S]*- `a\/pin:free`\n- `d\/spare:free`/, body);
});

test("a week where every pin lost its score changes nothing", () => {
  const cfg = { models: ["a/pin:free", "b/pin:free"] };
  const { ranked, rejected } = rank([model("a/pin", { score: null }), model("b/pin", { score: null })], cfg);
  assert.equal(compare(cfg.models, ranked, rejected, cfg).changed, false);
});

test("leaves out a model too small for a PR diff or a review", () => {
  const { ranked, rejected } = rank([
    model("a/tiny-context", { score: 90, ctx: 8192 }),
    model("b/tiny-output", { score: 90, out: 2048 }),
    model("c/fine", { score: 30 }),
  ]);
  assert.deepEqual(ranked.map((r) => r.id), ["c/fine:free"]);
  assert.deepEqual(
    rejected.map((r) => `${r.id}: ${r.reason}`),
    ["a/tiny-context:free: context under 200000", "b/tiny-output:free: output cap under 16384"],
  );
});

test("a pin's output cap fits the max_tokens every review asks for", () => {
  const { ranked, rejected } = rank([model("a/roomy", { out: 32768 }), model("b/short", { out: 20000 })], { max_output_tokens: 24000 });
  assert.deepEqual(ranked.map((r) => r.id), ["a/roomy:free"]);
  assert.deepEqual(rejected, [{ id: "b/short:free", reason: "output cap under 24000" }]);
});

test("leaves out an image-only model and an expired one", () => {
  const { ranked, rejected } = rank([
    model("a/vision-only", { score: 95, text: false }),
    model("b/expired", { score: 95, expiration: 1_700_000_000 }),
  ]);
  assert.deepEqual(ranked, []);
  assert.deepEqual(rejected.map((r) => r.reason).sort(), ["expired", "not a text model"]);
});

test("a model named in excluded_ids is left out even though it qualifies", () => {
  // Harness-gated 403 models are not marked in the catalog.
  const { ranked, rejected, free } = rank(
    [model("a/gated", { score: 95 }), model("b/fine", { score: 70 })],
    { model_selection: { excluded_ids: ["a/gated:free"] } },
  );
  assert.deepEqual(ranked.map((r) => r.id), ["b/fine:free"]);
  assert.deepEqual(rejected, [{ id: "a/gated:free", reason: "excluded" }]);
  assert.equal(free, 2, "still counted as free, just excluded from the pins");
});

test("the order does not wobble when two models score the same", () => {
  const { ranked } = rank([model("b/twin", { score: 40 }), model("a/twin", { score: 40 })]);
  assert.deepEqual(ranked.map((r) => r.id), ["a/twin:free", "b/twin:free"]);
});

test("pins the top of the ranking and nothing more", () => {
  const { ranked } = rank([model("a", { score: 70 }), model("b", { score: 60 }), model("c", { score: 50 })]);
  assert.deepEqual(planPins(ranked), ["a:free", "b:free", "c:free"]);
  assert.deepEqual(planPins(ranked, { model_selection: { pin: 2 } }), ["a:free", "b:free"]);
  assert.equal(settings({ model_selection: { pin: 2 } }).pin, 2);
  assert.equal(settings({}).pin, 5, "the default number of pins");
});

test("a pin that left the free list is reported apart from one that ranked lower", () => {
  // Only gone pins cost the reviewer an attempt:
  //   c/repriced  still in the catalog, now costs money  -> gone
  //   d/vanished  not in the catalog at all              -> gone
  //   e/unscored  still free, but no published score     -> outranked
  //   f/small     still free, but too little context     -> outranked
  // Outranked models still work, so they must not be filed under "no longer free".
  const repriced = model("c/repriced", { score: 70 });
  repriced.pricing = { prompt: "0.0005", completion: "0.0015" };
  const { ranked, rejected } = rank([
    model("a/stays", { score: 70 }),
    model("b/also-stays", { score: 60 }),
    repriced,
    model("e/unscored", { score: null }),
    model("f/small", { score: 65, ctx: 1024 }),
  ]);
  const change = compare(
    ["a/stays:free", "c/repriced:free", "d/vanished:free", "e/unscored:free", "f/small:free"],
    ranked,
    rejected,
    { model_selection: { pin: 2 } },
  );
  assert.deepEqual(change.gone, [
    { id: "c/repriced:free", reason: "no longer free" },
    { id: "d/vanished:free", reason: "no longer in the catalog" },
  ]);
  assert.deepEqual(change.outranked, [
    { id: "e/unscored:free", reason: "no published intelligence score" },
    { id: "f/small:free", reason: "context under 200000" },
  ]);
  assert.equal(change.changed, true);
});

test("the report tells a human not to delete a model that merely ranked out", () => {
  const { ranked, rejected } = rank([model("a/stays", { score: 70 }), model("b/low", { score: null })]);
  const change = compare(["a/stays:free", "b/low:free"], ranked, rejected, { model_selection: { pin: 1 } });
  const body = renderReport({ ranked, rejected, current: ["a/stays:free", "b/low:free"], change, cfg: { model_selection: { pin: 1 } }, free: 2 });
  assert.ok(body.includes("## Out of the pins this week"), body);
  assert.match(body, /## Out of the pins this week\n\n- `b\/low:free`/, "the demoted model is listed on its own");
  assert.ok(!/## No longer free/.test(body), "a demotion is not a departure");
});

test("a ranking that matches the pins is not a change", () => {
  const { ranked, rejected } = rank([model("a", { score: 70 }), model("b", { score: 60 })]);
  const change = compare(["a:free", "b:free"], ranked, rejected);
  assert.equal(change.changed, false);
  assert.deepEqual(change.gone, []);
});

test("a run tries the pins in order, then the runners-up, and the router last", () => {
  const { ranked } = rank([model("a/pin", { score: 90 }), model("b/next", { score: 60 }), model("c/after", { score: 40 })]);
  const order = rotate(["a/pin:free", "b/next:free"], ranked);
  assert.deepEqual(order, ["a/pin:free", "b/next:free", "c/after:free", ROUTER]);
});

test("every model call tries the pins, then the recorded runners-up, then the router", () => {
  const cfg = { models: ["a/pin:free"], model_runners_up: ["b/spare:free"] };
  assert.deepEqual(rotation(cfg), ["a/pin:free", "b/spare:free", ROUTER]);
  assert.deepEqual(rotation({ models: ["a/pin:free"] }), ["a/pin:free", ROUTER], "a config before the first refresh");
});

test("the router is only ever the last resort, and never a pin", () => {
  const order = rotate(["a:free"], []);
  assert.deepEqual(order, ["a:free", ROUTER]);
  assert.equal(order.at(-1), ROUTER);
  assert.ok(!rotate([ROUTER, "a:free"], [{ id: "b:free" }]).slice(0, -1).includes(ROUTER), "a pin never overrides the router");
  assert.equal(new Set(rotate(["a:free", "a:free"], [{ id: "a:free" }, { id: "b:free" }])).size, 3, "no name is tried twice");
});

test("the last resort is whatever the config says it is, and still goes last", () => {
  const cfg = { model_selection: { fallback: "router/free-alt" } };
  const order = rotate(["a/pin:free"], ["b/spare:free"], cfg);
  assert.deepEqual(order, ["a/pin:free", "b/spare:free", "router/free-alt"]);
  assert.equal(order.at(-1), "router/free-alt");
  assert.ok(!rotate(["router/free-alt", "a/pin:free"], [], cfg).slice(0, -1).includes("router/free-alt"), "a pin never overrides the configured fallback");
});

test("an unusable fallback setting falls back to the default rather than breaking the run", () => {
  for (const value of [42, null, "", "   ", true, [], {}]) {
    assert.equal(rotate(["a/pin:free"], [], { model_selection: { fallback: value } }).at(-1), ROUTER, `fallback ${JSON.stringify(value)} is not a usable name`);
  }
  assert.equal(rotate(["a/pin:free"], [], {}).at(-1), ROUTER, "no setting at all still gets the default");
  assert.equal(rotate(["a/pin:free"], [], { model_selection: { fallback: "some/router:free" } }).at(-1), "some/router:free", "a real name is used as given");
});

test("the report names the order, the runners-up, and the dead pins", () => {
  const { ranked, rejected, free } = rank([
    model("a/best", { score: 70 }),
    model("b/second", { score: 60 }),
    model("c/third", { score: 50 }),
    model("d/no-score", { score: null }),
  ]);
  const current = ["a/best:free", "x/departed:free"];
  const change = compare(current, ranked, rejected);
  const body = renderReport({ ranked, rejected, current, change, free, generated: "2026-09-25T07:17:00Z" });
  assert.match(body, /## Pinned/);
  assert.match(body, /- `a\/best:free`/);
  assert.match(body, /- `c\/third:free`/, "the runners-up are listed, they take over when a pin is gone");
  assert.match(body, /## No longer free[\s\S]*- `x\/departed:free`/);
  assert.match(body, /Fetched 2026-09-25/);
  assert.ok(!/[\u2014]/.test(body), "no em dashes");
});

test("the report says so when nothing on the free list qualifies", () => {
  const { ranked, rejected, free } = rank([model("a/tiny", { score: 90, ctx: 4096 })]);
  const change = compare([], ranked, rejected);
  const body = renderReport({ ranked, rejected, current: [], change, free });
  assert.match(body, /Nothing on the free list qualifies this week/);
  assert.match(body, /falls back to the free router/);
});

test("the catalog has to be a list of models", () => {
  assert.equal(parseCatalog({ data: [{ id: "a" }] }).length, 1);
  assert.equal(parseCatalog(JSON.stringify({ data: [{ id: "a" }] })).length, 1);
  assert.throws(() => parseCatalog({ error: "nope" }), /not a list of models/);
});

test("the pins are rewritten by parsing the config, not by matching a pattern", () => {
  // A look-alike key must survive untouched.
  const text = `${JSON.stringify({ prefs: { models: ["nested"] }, models: ["a:free", "b:free"], post_verdicts: true, ignore_paths: ["dist/"] }, null, 2)}\n`;
  const out = JSON.parse(renderPins(text, ["c:free"]));
  assert.deepEqual(out.models, ["c:free"], "the real pins were replaced");
  assert.deepEqual(out.prefs.models, ["nested"], "the nested key is not the pins and was left alone");
  assert.equal(out.post_verdicts, true, "the rest of the config survives");
  assert.deepEqual(out.ignore_paths, ["dist/"]);
});

test("writing the same pins leaves the file byte for byte alone", () => {
  const text = `${JSON.stringify({ models: ["a:free", "b:free"], post_verdicts: true }, null, 2)}\n`;
  assert.equal(renderPins(text, ["a:free", "b:free"]), text, "a week with no change writes nothing");
  assert.notEqual(renderPins(text, ["b:free", "a:free"]), text, "reordering is a change, since the order is the ranking");
});

test("the config must be a JSON object, and a broken one is a loud failure", () => {
  assert.throws(() => renderPins("not json", ["a:free"]), /JSON/);
  assert.throws(() => renderPins("[1,2]", ["a:free"]), /not a JSON object/, "an array would stringify to something with no models key, dropping the pins");
  assert.throws(() => renderPins("null", ["a:free"]), /not a JSON object/);
  assert.equal(renderPins("{}", ["a:free"]), `${JSON.stringify({ models: ["a:free"] }, null, 2)}\n`, "an object with no models yet is fine, it gains one");
});

// The weekly job replaces the whole PR body, so human notes must be carried over.

const oneReport = () => {
  const { ranked, rejected, free } = rank([model("a/best", { score: 70 }), model("b/second", { score: 60 }), model("c/third", { score: 50 })]);
  const current = ["a/best:free", "x/departed:free"];
  return renderReport({ ranked, rejected, current, change: compare(current, ranked, rejected), free, generated: "2026-09-25T07:17:00Z" });
};

test("a note a human left under its own heading survives the weekly update", () => {
  const previous = `${oneReport()}\n${NOTES_HEADING}\n\nHeld off on qwen, it was 429 all week.`;
  const notes = carryOverNotes(previous);
  assert.match(notes, /Held off on qwen/, notes);
  const next = withNotes(oneReport(), notes);
  assert.match(next, /## Pinned/, "this week's ranking is still there");
  assert.match(next, /Held off on qwen/, "and so is the note");
  assert.ok(next.indexOf("## Pinned") < next.indexOf(NOTES_HEADING), "the note sits below this week's ranking");
});

test("a body the human rewrote whole is kept whole", () => {
  // No bot section means a person replaced the body.
  const previous = "I disagree with this order. Keeping the old pins until the rate limits settle.";
  assert.equal(carryOverNotes(previous), previous.trim());
});

test("a body with no human note carries nothing over", () => {
  assert.equal(carryOverNotes(oneReport()), null);
  assert.equal(carryOverNotes(""), null);
  assert.equal(carryOverNotes(null), null);
});

test("the bot never writes under the notes heading itself", () => {
  // Otherwise bot output would be carried over as human notes and pile up.
  const report = oneReport();
  assert.ok(!report.includes(NOTES_HEADING), report);
});

test("the body says what the PR is and that it auto-merges", () => {
  const body = oneReport();
  assert.match(body, /## What this is/, body);
  assert.ok(!/Before you merge|## Left out|## Was pinned/.test(body), body);
  assert.match(body, /reviewbot\.json/, "it names the one file that changes");
  assert.match(body, /merges automatically/, body);
  assert.ok(!/\u2014/.test(body), "no em dashes");
});

test("a model with no published output cap is left out, not treated as unlimited", () => {
  const noCap = model("a/nocap", { score: 90 });
  delete noCap.top_provider.max_completion_tokens;
  const { ranked, rejected } = rank([noCap]);
  assert.deepEqual(ranked, []);
  assert.match(rejected[0].reason, /output cap/);
});

test("the free count counts the free models, and a pin that went paid is named", () => {
  const { ranked, rejected, free } = rank([
    model("a/good", { score: 70 }),
    model("b/also-good", { score: 60 }),
    model("c/tiny", { ctx: 1024 }),
  ]);
  assert.equal(free, 3, "all three are priced at zero, and all three count as free");
  assert.equal(ranked.length, 2, "one of them is too small to review a PR");
  assert.deepEqual(rejected, [{ id: "c/tiny:free", reason: "context under 200000" }]);
  const body = renderReport({ ranked, rejected, current: [], change: compare([], ranked, rejected), free });
  assert.match(body, /3 free models, 2 big enough/, body);
  assert.doesNotMatch(body, /cost money now/, "nothing here went paid yet");

  // A :free id that stopped being free.
  const repriced = model("d/repriced", { score: 95 });
  repriced.pricing = { prompt: "0.001", completion: "0.002" };
  const mixed = rank([model("a/good", { score: 70 }), repriced]);
  assert.deepEqual(mixed.rejected, [{ id: "d/repriced:free", reason: "no longer free" }]);
  const paidBody = renderReport({
    ranked: mixed.ranked,
    rejected: mixed.rejected,
    current: [],
    change: compare([], mixed.ranked, mixed.rejected),
    free: mixed.free,
  });
  assert.match(paidBody, /1 free models, 1 big enough to review a PR, 1 pinned\. 1 more now cost money\./, paidBody);
});
