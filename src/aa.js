// Fills in the intelligence scores OpenRouter leaves null, from the Artificial
// Analysis API that publishes them. OpenRouter's score is a copy of this index,
// so the two rank on one scale.
const MODELS_URL = "https://artificialanalysis.ai/api/v2/language/models/free";

// "google/gemma-4-31b-it:free" is "gemma-4-31b" there: no vendor, no variant,
// no instruction-tuned suffix, and dashes for dots.
export const aaSlug = (id) => id.slice(id.lastIndexOf("/") + 1).split(":")[0].toLowerCase().replaceAll(".", "-").replace(/-it$/, "");

async function fetchScores(key, timeout) {
  const scores = new Map();
  for (let page = 1, pages = 1; page <= pages; page++) {
    const res = await fetch(`${MODELS_URL}?page=${page}`, { headers: { "x-api-key": key }, signal: AbortSignal.timeout(timeout) });
    if (!res.ok) throw new Error(`status ${res.status}`);
    const { data, pagination } = await res.json();
    if (!Array.isArray(data)) throw new Error("the response is not a list of models");
    pages = pagination?.total_pages ?? 1;
    for (const m of data) {
      const score = m.evaluations?.artificial_analysis_intelligence_index;
      if (typeof score === "number") scores.set(m.slug, score);
    }
  }
  return scores;
}

// Optional: with no key, or when the API fails, the catalog stays as OpenRouter
// sent it and the refresh goes on.
export async function fillScores(catalog, { key = process.env.AA_API_KEY, log = console.log, timeout = 30000 } = {}) {
  if (!key) return;
  let scores;
  try {
    scores = await fetchScores(key, timeout);
  } catch (e) {
    log(`Artificial Analysis scores unavailable, ranking on OpenRouter's alone: ${e.message}`);
    return;
  }
  const filled = [];
  for (const m of catalog) {
    if (!m.id?.endsWith(":free") || m.benchmarks?.artificial_analysis?.intelligence_index != null) continue;
    const score = scores.get(aaSlug(m.id));
    if (score === undefined) continue;
    m.benchmarks = { ...m.benchmarks, artificial_analysis: { ...m.benchmarks?.artificial_analysis, intelligence_index: score } };
    filled.push(m.id);
  }
  log(`Artificial Analysis: ${scores.size} scored models, filled ${filled.length} missing scores${filled.length ? `: ${filled.join(", ")}` : ""}`);
}
