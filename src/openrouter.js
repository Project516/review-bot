// Free models are rate limited to about 20 requests a minute, and the daily cap
// rises once the account has had 10 dollars of credit.
const URL = "https://openrouter.ai/api/v1/chat/completions";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Statuses about one model's answer, so the next model is worth trying. Others
// below 500 throw because they fail on every model. 401 and 402 are absent on
// purpose: a bad key or empty balance is the account, and retrying wastes budget.
const RETRYABLE = [400, 403, 404, 429];

// Ceiling on the wait between attempts, so a long rotation cannot sleep past
// the job timeout.
const MAX_BACKOFF = 20000;

// Must clear what a reasoning model spends thinking: excluded tokens are still
// spent, and a model that uses all of them returns an empty completion. rank()
// in models.js keeps out any pin whose output cap is under max_output_tokens.
const DEFAULT_MAX_TOKENS = 24000;

export const waitFor = (attempt, backoff, cap = MAX_BACKOFF) => Math.min(backoff * attempt, cap);

// Default budget is one pass plus a reserve for the router and last live pins
// to retry. Not a second full pass: calls are slow, and doubling a long
// rotation would pass the job timeout.
const RESERVE = 3;

export const attemptsFor = (models) => Math.max(5, models.length + RESERVE);

// OpenRouter's own limit covers every free model, so switching does not help. A
// limit at the model's provider is only about that model.
const ACCOUNT_LIMIT = /free-models-per-/i;

// Some providers refuse the cap on reasoning and name the parameter.
const NO_CAP = /unsupported parameter[^}]*reasoning/i;

const NUDGE = {
  role: "system",
  content:
    "Your last reply was discarded: it was not the required JSON object. Some of what you sent was working notes, or a moderation verdict, or it stopped before the object was finished. Send the single JSON object only, starting with { and ending with }, and keep the summary short.",
};

// A stopped attempt hands its notes to the next one. They are capped so a long
// trace cannot crowd out the diff, and labelled unchecked: verify.js still
// checks every comment before it is posted.
const MAX_NOTES = 12000;
const head = (s) => (s.length > MAX_NOTES ? s.slice(0, MAX_NOTES) : s);
const tail = (s) => (s.length > MAX_NOTES ? s.slice(-MAX_NOTES) : s);
const notesMessage = (notes) => ({
  role: "user",
  content: `An earlier attempt stopped before it sent a review. Its working notes follow, unchecked: keep only what the diff bears out, then send the review.\n\n<notes>\n${notes}\n</notes>`,
});

// Calls OpenRouter until accept() turns the reply into something usable.
// Attempt i goes to models[i], wrapping around, so a retry also moves off a
// model that is down, gone or thinking out loud. models is the rotation from
// models.js. A model that answers 404 is not asked again.
export async function complete({ apiKey, models, messages, accept = (t) => t, attempts, backoff = 15000, maxTokens = DEFAULT_MAX_TOKENS, log = console.log }) {
  if (!models?.length) throw new Error("no models to try");
  const tries = attempts ?? attemptsFor(models);
  const dead = new Set();
  let last = "no attempt made";
  let nudge = false;
  let notes = null;
  const asked = new Set();
  let accountLimited = false;
  // Requests actually made; the loop stops early once every name is dead.
  let used = 0;
  // Walks the rotation, skipping models already proven dead.
  let cursor = -1;
  const nextLive = () => {
    for (let hop = 0; hop < models.length; hop++) {
      cursor = (cursor + 1) % models.length;
      if (!dead.has(models[cursor])) return models[cursor];
    }
    return null;
  };

  for (let i = 0; i < tries; i++) {
    const model = nextLive();
    if (!model) break;
    if (i) {
      // A model not asked yet is asked at once: the wait is for one that has
      // already failed, or for the account's own limit to pass.
      const wait = asked.has(model) || accountLimited ? waitFor(i, backoff) : 0;
      log(`openrouter attempt ${i} failed (${last}), ${wait ? `retrying in ${wait / 1000}s` : "trying the next model"}`);
      if (wait) await sleep(wait);
    }
    asked.add(model);
    accountLimited = false;
    used++;
    let res, body;
    const request = {
      model,
      messages: [...messages, ...(notes ? [notesMessage(notes)] : []), ...(nudge ? [NUDGE] : [])],
      temperature: 0.2,
      max_tokens: maxTokens,
    };
    const send = async (extra) => {
      res = await fetch(URL, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ ...request, ...extra }),
      });
      body = await res.text();
    };
    try {
      // The trace stays out of the published content so a stopped attempt can
      // hand it on. Capped at half: uncapped, a model can spend all of
      // max_tokens thinking and return no answer.
      await send({ reasoning: { max_tokens: Math.floor(maxTokens / 2), exclude: false } });
      if (res.status === 400 && NO_CAP.test(body)) {
        log(`${model} does not take a reasoning cap, asking without one`);
        await send();
      }
    } catch (e) {
      // A disconnected response spends an attempt, not the whole run.
      last = `${model} connection failed: ${e.message}${e.cause ? ` (${e.cause.code ?? e.cause.message})` : ""}`;
      continue;
    }
    if (!res.ok) {
      // 400 and 404: a model that left the free list, or cannot take this
      // prompt. 429: a rate limit. 403: a model gated to agentic harnesses,
      // which is about that model, not the key. Auth and credit errors throw.
      if (!RETRYABLE.includes(res.status) && res.status < 500) throw new Error(`OpenRouter ${res.status}: ${body.slice(0, 500)}`);
      // Only 404 retires a model. A 400 is usually this prompt (an unsupported
      // param, or a diff too big for the window), so the next model rejects it
      // too and retiring this one would drop a good model.
      if (res.status === 404) dead.add(model);
      accountLimited = res.status === 429 && ACCOUNT_LIMIT.test(body);
      last = `${model} ${res.status}: ${body.slice(0, 300)}`;
      continue;
    }
    let data;
    try {
      data = JSON.parse(body);
    } catch {
      last = `${model} sent a response that is not JSON (${body.length} chars)`;
      continue;
    }
    const choice = data.choices?.[0];
    const text = choice?.message?.content;
    const picked = data.model ?? model;
    const thought = choice?.message?.reasoning;
    const keep = (n) => {
      notes = n;
      log(`next attempt gets ${n.length} chars of notes from ${picked}`);
    };
    if (typeof text !== "string" || !text.trim()) {
      last = `${picked} returned an empty completion (finish ${choice?.finish_reason ?? "none"}, ${data.usage?.completion_tokens ?? "?"} tokens)`;
      if (typeof thought === "string" && thought.trim()) keep(tail(thought.trim()));
      continue;
    }
    if (choice.finish_reason === "length") {
      last = `${picked} ran out of tokens before finishing`;
      keep(head(text.trim()));
      nudge = true;
      continue;
    }
    const value = accept(text);
    if (value != null) return { value, text, model: picked };
    last = `${picked} did not reply with a review (${text.length} chars)`;
    keep(tail(text.trim()));
    nudge = true;
  }
  const gone = [...dead];
  throw new Error(
    `OpenRouter gave up after ${used} attempt${used === 1 ? "" : "s"}${gone.length ? `, ${gone.length} model(s) gone from the free list (${gone.join(", ")})` : ""}: ${last}`,
  );
}
