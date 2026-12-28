// Ranks the free OpenRouter models and picks the reviewer's pins. The weekly job
// re-runs the ranking and opens a PR; nothing here edits the pins itself.
const CATALOG_URL = "https://openrouter.ai/api/v1/models";

// Free, and always last, never a pin: it can hand a review to a model small
// enough to concede a point it should hold.
export const ROUTER = "openrouter/free";

// The weekly refresh records the ranked models that missed the pins here.
export const RUNNERS_KEY = "model_runners_up";
const NO_SCORE = "no published intelligence score";

// A pin must be free, take and return text, have a published intelligence score,
// and fit a whole PR diff. Unscored newcomers are left out: the unbenchmarked
// tail holds the content-safety classifiers and the 2B models.
// fallback ends the rotation. It is never a pin.
const DEFAULTS = {
  pin: 5,
  // Holds max_diff_chars and max_facts_chars at about three characters a token,
  // plus the answer.
  min_context: 200000,
  min_completion_tokens: 16384,
  excluded_ids: [],
  fallback: ROUTER,
};

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const text = (v) => (typeof v === "string" ? v : "");

export const settings = (cfg = {}) => ({ ...DEFAULTS, ...(cfg.model_selection ?? {}) });

export async function fetchCatalog({ url = CATALOG_URL, log = console.log, timeout = 30000 } = {}) {
  const res = await fetch(url, {
    headers: { accept: "application/json" },
    // A stalled read would hang the job until the workflow timeout.
    signal: AbortSignal.timeout(timeout),
  });
  if (!res.ok) throw new Error(`OpenRouter catalog ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const models = parseCatalog(await res.text());
  log(`catalog: ${models.length} models`);
  return models;
}

export function parseCatalog(body) {
  const data = typeof body === "string" ? JSON.parse(body) : body;
  if (!Array.isArray(data?.data)) throw new Error("OpenRouter catalog is not a list of models");
  return data.data;
}

const isFree = (m) => text(m.id).endsWith(":free") && Number(m?.pricing?.prompt) === 0 && Number(m?.pricing?.completion) === 0;
const speaksText = (m) => (m?.architecture?.input_modalities ?? []).includes("text") && (m?.architecture?.output_modalities ?? []).includes("text");
// OpenRouter still sends the retired coding and agentic indexes, always null.
const intelligence = (m) => num(m?.benchmarks?.artificial_analysis?.intelligence_index);
const engineering = (m) => num(m?.benchmarks?.artificial_analysis?.engineering_index);
// A missing cap counts as zero, not unlimited.
const outputCap = (m) => num(m?.top_provider?.max_completion_tokens) ?? 0;

function expired(m, now) {
  if (m?.expiration_date == null) return false;
  const t = typeof m.expiration_date === "number" ? m.expiration_date * 1000 : Date.parse(m.expiration_date);
  return Number.isFinite(t) && t <= now;
}

export function rank(models, cfg = {}, now = Date.now()) {
  const { min_context, min_completion_tokens, excluded_ids } = settings(cfg);
  // Every review asks for max_output_tokens, so a smaller cap cannot answer it.
  const minOutput = Math.max(min_completion_tokens, num(cfg.max_output_tokens) ?? 0);
  // OpenRouter has dropped the score for most free models at once, so a model
  // already in the rotation is not evicted for losing it.
  const previous = [...new Set([cfg.models, cfg[RUNNERS_KEY]].flatMap((v) => (Array.isArray(v) ? v : [])))];
  const scored = [];
  const held = [];
  const fresh = [];
  const rejected = [];
  let free = 0;

  for (const m of models) {
    if (!isFree(m)) {
      // Only a :free id that stopped being free is worth naming. A paid model's
      // id never ended in :free, so no pin referred to it.
      const id = text(m.id);
      if (!id.endsWith(":free")) continue;
      rejected.push({ id, reason: "no longer free" });
      continue;
    }
    free++;
    const id = text(m.id);
    const score = intelligence(m);
    const unscored = score == null && !previous.includes(id);
    const reason =
      // Some models answer every non-agentic request with 403, gated to a
      // harness the error body names. The catalog does not mark them, so a
      // maintainer lists the id.
      excluded_ids.includes(id) ? "excluded" :
      expired(m, now) ? "expired" :
      !speaksText(m) ? "not a text model" :
      (num(m.context_length) ?? 0) < min_context ? `context under ${min_context}` :
      outputCap(m) < minOutput ? `output cap under ${minOutput}` :
      unscored ? NO_SCORE :
      null;
    if (reason) {
      // A new free model with no published score still ranks, just after the
      // scored ones. It cannot sort by intelligence, so it waits its turn.
      if (reason === NO_SCORE && score == null && !previous.includes(id)) {
        fresh.push({ id, intelligence: null, engineering: engineering(m), context: num(m.context_length) });
        continue;
      }
      rejected.push({ id, reason });
      continue;
    }
    (score == null ? held : scored).push({
      id,
      intelligence: score,
      engineering: engineering(m),
      context: num(m.context_length),
      ...(score == null && { held: true }),
    });
  }

  // Intelligence, then engineering, then context, then id for a stable order.
  scored.sort(
    (a, b) => b.intelligence - a.intelligence || (b.engineering ?? -1) - (a.engineering ?? -1) || b.context - a.context || a.id.localeCompare(b.id),
  );
  // A held model has no score to sort by, so the rotation keeps its order and
  // newcomers go after it.
  const byId = new Map([...scored, ...held].map((r) => [r.id, r]));
  const kept = previous.map((id) => byId.get(id)).filter(Boolean);
  const ranked = held.length ? [...kept, ...scored.filter((r) => !previous.includes(r.id)), ...fresh] : [...scored, ...fresh];
  return { ranked, rejected: rejected.sort((a, b) => a.id.localeCompare(b.id)), free };
}

export const planPins = (ranked, cfg = {}) => ranked.slice(0, settings(cfg).pin).map((r) => r.id);

// Returns the config text with the models replaced, or unchanged when current.
// Parses instead of matching a pattern so a look-alike key is not rewritten.
// Pure: the caller does the writing.
export function renderPins(text, models) {
  const config = JSON.parse(text);
  // An array or null would stringify without a models key and drop the pins.
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("reviewbot.json is not a JSON object");
  if (JSON.stringify(config.models) === JSON.stringify(models)) return text;
  config.models = models;
  // Matches the checked-in format so a reorder diffs only the models array.
  return `${JSON.stringify(config, null, 2)}\n`;
}

// Whitespace counts as empty: " " is a name no router answers to.
const trimmed = (v) => (typeof v === "string" ? v.trim() : "");

// The order a run tries: pins, then the runners-up the weekly refresh recorded,
// then the fallback. Runners-up come from the config so a review makes no
// catalog call. Accepts plain names and ranked rows.
// The configured fallback is tried last whatever it is called, and a pin with
// the same name never pulls it forward. An unusable value falls back to ROUTER.
export function rotate(current = [], ranked = [], cfg = {}) {
  const fallback = trimmed(settings(cfg).fallback) || ROUTER;
  const seen = new Set();
  const out = [];
  // The whole ranked list: the pins are its first entries.
  for (const id of [...current, ...ranked.map((r) => (typeof r === "string" ? r : r.id))]) {
    const id_ = text(id);
    if (!id_ || id_ === fallback || seen.has(id_)) continue;
    seen.add(id_);
    out.push(id_);
  }
  out.push(fallback);
  return out;
}

// The rotation every model call uses: the pins, then the recorded runners-up.
export const rotation = (cfg) => rotate(cfg.models, cfg[RUNNERS_KEY] ?? [], cfg);

// A pin that left the free list is reported apart from one that ranked lower.
// A pin still free but failing a threshold is outranked, not gone: filing it
// under "no longer free" would tell a human to delete a working model.
export function compare(current = [], ranked = [], rejected = [], cfg = {}) {
  const desired = planPins(ranked, cfg);
  const known = new Set(ranked.map((r) => r.id));
  const gone = [];
  const missing = [];
  const outranked = [];
  for (const id of current) {
    if (known.has(id)) continue;
    // Gone means no longer free or absent from the catalog.
    const why = rejected.find((r) => r.id === id);
    if (why) {
      // Free but unqualified is a demotion: no attempt was wasted on it.
      if (why.reason === "no longer free") gone.push({ id, reason: why.reason });
      else outranked.push({ id, reason: why.reason });
    } else missing.push({ id, reason: "no longer in the catalog" });
  }
  return {
    changed: desired.length !== current.length || desired.some((id, i) => id !== current[i]),
    gone: [...gone, ...missing],
    outranked,
  };
}

// The bot never writes under this heading.
export const NOTES_HEADING = "## Your notes on last week";

const BOT_SECTIONS = ["## What this is", "## Before you merge", "## This week", "## Pinned", "## Next in line", "## No longer free", "## Left out", "## Was pinned", "## Kept without a score"];

// Returns the human-written part of the previous PR body, or null. The weekly
// job replaces the whole body, so this keeps a person's notes.
export function carryOverNotes(previous) {
  if (!previous?.trim()) return null;
  const start = previous.indexOf(NOTES_HEADING);
  const kept = start === -1 ? "" : previous.slice(start).trim();
  // No bot sections means a person replaced the body. Keep it whole.
  const isOurs = BOT_SECTIONS.some((h) => previous.includes(h));
  if (!isOurs) return previous.trim();
  return kept || null;
}

export function withNotes(body, notes) {
  if (!notes) return body;
  return `${body}\n${NOTES_HEADING}\n\n${notes.replace(NOTES_HEADING, "").trim()}\n`;
}

export function renderReport({ ranked, rejected, change, cfg = {}, free, generated = new Date().toISOString() }) {
  const { pin, fallback } = settings(cfg);
  const rest = ranked.slice(pin);
  const paid = rejected.filter((r) => r.reason === "no longer free").length;
  const lines = [];
  const list = (items) => items.map((i) => `- \`${i.id}\``).join("\n");

  lines.push("## What this is");
  lines.push(`Weekly refresh of the \`models\` list in \`reviewbot.json\`. The reviewer tries these in order, then falls back to \`${fallback}\`. This PR merges automatically once the tests pass. To change the order, edit the list by hand.`);
  lines.push("## This week");
  lines.push(`Fetched ${generated.slice(0, 10)}: ${free} free models, ${ranked.length} big enough to review a PR, ${Math.min(pin, ranked.length)} pinned.${paid ? ` ${paid} more now cost money.` : ""} Ranked by the [Artificial Analysis](https://artificialanalysis.ai/) Intelligence Index.`);
  lines.push("## Pinned");
  lines.push(ranked.length ? list(ranked.slice(0, pin)) : "Nothing on the free list qualifies this week. The reviewer falls back to the free router until the next run.");
  if (rest.length) {
    lines.push("## Next in line");
    lines.push(list(rest));
  }
  const held = ranked.filter((r) => r.held);
  if (held.length) {
    lines.push("## Kept without a score");
    lines.push(`These have no published intelligence score, but they were already in the rotation and still qualify otherwise. They keep their places, so the order stays as it was until their scores return. Reorder the list by hand to change it.\n\n${list(held)}`);
  }
  if (change.gone.length) {
    lines.push("## No longer free");
    lines.push(list(change.gone));
  }
  if (change.outranked.length) {
    lines.push("## Out of the pins this week");
    lines.push(list(change.outranked));
  }
  return lines.join("\n\n") + "\n";
}
