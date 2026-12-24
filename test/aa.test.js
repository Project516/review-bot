// Tests for the Artificial Analysis v2 API intelligence helper.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchAAIntelligence, orModelIdToAaSlug } from "../src/aa.js";

test("orModelIdToAaSlug normalises OpenRouter ids to AA slugs", () => {
  assert.equal(orModelIdToAaSlug("z-ai/glm-5.3:free"), "glm-5-3");
  assert.equal(orModelIdToAaSlug("nvidia/nemotron-3.5-super-vl:free"), "nemotron-3-5-super-vl");
  assert.equal(orModelIdToAaSlug("google/gemma-4-31b-it:free"), "gemma-4-31b-it");
  assert.equal(orModelIdToAaSlug("prime-intellect/intellect-4:free"), "intellect-4");
  assert.equal(orModelIdToAaSlug("liquid/lfm-3-1.7b:free"), "lfm-3-1-7b");
  assert.equal(orModelIdToAaSlug("~z-ai/glm-latest:free"), "glm-latest");
});

test("orModelIdToAaSlug handles ids without :free", () => {
  assert.equal(orModelIdToAaSlug("z-ai/glm-5.3"), "glm-5-3");
  assert.equal(orModelIdToAaSlug("z-ai/glm-5.3:batch"), "glm-5-3");
});

test("fetchAAIntelligence returns null when AA_API_KEY is not set", async () => {
  const logs = [];
  const scores = await fetchAAIntelligence({ key: "", log: (line) => logs.push(line) });
  assert.equal(scores, null);
  assert.ok(logs.some((l) => /not set/.test(l)), `expected "not set" in logs, got: ${logs.join(" | ")}`);
});

test("fetchAAIntelligence extracts intelligence_index from AA free response", async (t) => {
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));

  globalThis.fetch = async (_url, init) => {
    assert.equal(init.headers["x-api-key"], "test-key");
    return new Response(
      JSON.stringify({
        tier: "free",
        intelligence_index_version: 5,
        pagination: { page: 1, page_size: 200, total_pages: 1, has_more: false },
        data: [
          {
            id: "uuid-glm",
            name: "GLM-5.3 (Max)",
            slug: "glm-5-3",
            release_date: "2026-08-18",
            model_creator: { id: "1", name: "Z.ai" },
            evaluations: { artificial_analysis_intelligence_index: 65 },
          },
          {
            id: "uuid-nemotron",
            name: "Nemotron-3.5-Super-VL",
            slug: "nemotron-3-5-super-vl",
            release_date: "2026-08-01",
            model_creator: { id: "2", name: "NVIDIA" },
            evaluations: { artificial_analysis_intelligence_index: 42 },
          },
          {
            id: "uuid-unscored",
            name: "Unscored Model",
            slug: "unscored",
            release_date: "2026-01-01",
            model_creator: null,
            evaluations: { artificial_analysis_intelligence_index: null },
          },
        ],
      }),
      { status: 200 },
    );
  };

  const scores = await fetchAAIntelligence({ key: "test-key" });
  assert.notEqual(scores, null);
  assert.equal(scores.size, 2);
  assert.equal(scores.get("glm-5-3"), 65);
  assert.equal(scores.get("nemotron-3-5-super-vl"), 42);
  assert.ok(!scores.has("unscored"), "a model with no intelligence index is skipped");
});

test("fetchAAIntelligence skips models without an intelligence index", async (t) => {
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));

  globalThis.fetch = async (_url, init) => {
    return new Response(
      JSON.stringify({
        tier: "free",
        intelligence_index_version: 5,
        pagination: { page: 1, page_size: 200, total_pages: 1, has_more: false },
        data: [],
      }),
      { status: 200 },
    );
  };

  const scores = await fetchAAIntelligence({ key: "test-key" });
  assert.equal(scores.size, 0);
});

test("fetchAAIntelligence handles API errors gracefully", async (t) => {
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));

  const logs = [];
  globalThis.fetch = async (_url, init) => {
    return new Response("unauthorized", { status: 401 });
  };

  const scores = await fetchAAIntelligence({ key: "bad-key", log: (line) => logs.push(line) });
  assert.equal(scores, null);
});