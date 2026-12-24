// Artificial Analysis v2 API helper for fetching intelligence scores from the free models endpoint.
// Uses x-api-key header for authentication. Returns a Map of normalized slug to intelligence_index.
const AA_BASE = "https://artificialanalysis.ai/api/v2/language/models/free";

export const orModelIdToAaSlug = (id) => {
  const afterSlash = id.slice(id.lastIndexOf("/") + 1);
  const name = afterSlash.split(":")[0];
  return name.toLowerCase().replace(/\./g, "-");
};

export async function fetchAAIntelligence({ key = process.env.AA_API_KEY, log = console.log, timeout = 30000 } = {}) {
  if (!key) {
    log("AA_API_KEY not set - skipping AA intelligence fetch");
    return null;
  }

  const res = await fetch(AA_BASE, {
    headers: { "x-api-key": key },
    signal: AbortSignal.timeout(timeout),
  });

  if (!res.ok) {
    const txt = (await res.text()).slice(0, 500);
    log(`AA API error ${res.status}: ${txt}`);
    return null;
  }

  const data = await res.json();
  // Response shape: { tier: "free", pagination, data: [ { id, name, slug, evaluations } ] }
  const scores = new Map();
  for (const model of data.data) {
    const aaSlug = (model.slug || "").toLowerCase().replace(/\./g, "-");
    const intelligence_index = model.evaluations?.artificial_analysis_intelligence_index;
    if (aaSlug && intelligence_index != null) {
      scores.set(aaSlug, intelligence_index);
      log(`AA intelligence ${aaSlug}: ${intelligence_index}`);
    } else if (aaSlug) {
      log(`Model ${model.id} has no intelligence index in AA API response`);
    }
  }

  log(`AA intelligence fetch complete: ${scores.size} scored models`);
  return scores;
}

// Fills in each catalog model's missing intelligence_index with the AA score for
// its normalized slug. The rank function reads the score from
// m.benchmarks.artificial_analysis.intelligence_index, so the injection makes
// an unscored newcomer rankable without changing any rank logic.
export function applyAAIntelligence(catalog, aaScores) {
  if (!aaScores) return 0;
  let filled = 0;
  for (const m of catalog) {
    if (m?.benchmarks?.artificial_analysis?.intelligence_index != null) continue;
    const aaSlug = orModelIdToAaSlug(m.id ?? "");
    if (!aaScores.has(aaSlug)) continue;
    m.benchmarks = m.benchmarks || {};
    m.benchmarks.artificial_analysis = m.benchmarks.artificial_analysis || {};
    m.benchmarks.artificial_analysis.intelligence_index = aaScores.get(aaSlug);
    filled++;
  }
  return filled;
}