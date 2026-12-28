import { test } from "node:test";
import assert from "node:assert/strict";
import { aaSlug, fillScores } from "../src/aa.js";
import { rank } from "../src/models.js";

const model = (id, benchmarks = null) => ({
  id,
  context_length: 262144,
  architecture: { input_modalities: ["text"], output_modalities: ["text"] },
  pricing: { prompt: 0, completion: 0 },
  top_provider: { max_completion_tokens: 32768 },
  benchmarks,
});
const scored = (slug, score) => ({ slug, evaluations: { artificial_analysis_intelligence_index: score } });

function stubFetch(t, respond) {
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), key: init.headers["x-api-key"] });
    return respond(new URL(url).searchParams.get("page"));
  };
  return calls;
}

test("an OpenRouter id maps to the slug Artificial Analysis uses", () => {
  assert.equal(aaSlug("z-ai/glm-5.3:free"), "glm-5-3");
  assert.equal(aaSlug("google/gemma-4-31b-it:free"), "gemma-4-31b");
  assert.equal(aaSlug("nvidia/nemotron-3-ultra-550b-a55b:free"), "nemotron-3-ultra-550b-a55b");
});

test("a newcomer OpenRouter has no score for is ranked on the Artificial Analysis one, from any page", async (t) => {
  const pages = { 1: [scored("glm-5-3", 32), scored("known", 99)], 2: [scored("gemma-4-31b", 20), scored("unscored", null)] };
  const calls = stubFetch(t, (page) => Response.json({ pagination: { total_pages: 2 }, data: pages[page] }));
  const catalog = [
    model("google/gemma-4-31b-it:free"),
    model("z-ai/glm-5.3:free", { artificial_analysis: { intelligence_index: null, engineering_index: 34 } }),
    model("a/known:free", { artificial_analysis: { intelligence_index: 13 } }),
    model("b/unscored:free"),
    model("c/absent:free"),
    { name: "an entry with no id" },
  ];
  await fillScores(catalog, { key: "test-key", log: () => {} });

  assert.deepEqual(calls.map((c) => [new URL(c.url).search, c.key]), [["?page=1", "test-key"], ["?page=2", "test-key"]]);
  const { ranked, rejected } = rank(catalog);
  assert.deepEqual(ranked.map((r) => [r.id, r.intelligence, r.engineering]), [
    ["z-ai/glm-5.3:free", 32, 34],
    ["google/gemma-4-31b-it:free", 20, null],
    ["a/known:free", 13, null],
    ["b/unscored:free", null, null],
    ["c/absent:free", null, null],
  ], "OpenRouter's own score wins, and its other scores survive; unscored newcomers rank after the scored ones");
  assert.deepEqual(rejected.map((r) => r.id), []);
});

test("the refresh goes on with OpenRouter's scores when Artificial Analysis cannot answer", async (t) => {
  for (const respond of [
    () => new Response("no", { status: 401 }),
    () => Response.json({ error: "no data" }),
    (page) => (page === "1" ? Response.json({ pagination: { total_pages: 2 }, data: [scored("glm-5-3", 32)] }) : new Response("", { status: 429 })),
  ]) {
    stubFetch(t, respond);
    const catalog = [model("z-ai/glm-5.3:free")];
    const logs = [];
    await fillScores(catalog, { key: "test-key", log: (m) => logs.push(m) });
    assert.deepEqual(catalog, [model("z-ai/glm-5.3:free")]);
    assert.match(logs.join("\n"), /scores unavailable/);
  }
});

test("no key means no request", async (t) => {
  const calls = stubFetch(t, () => assert.fail("fetched without a key"));
  await fillScores([model("z-ai/glm-5.3:free")], { key: "" });
  assert.equal(calls.length, 0);
});
