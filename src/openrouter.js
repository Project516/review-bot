// Free models are rate limited to about 20 requests a minute, and the daily cap
// rises once the account has had 10 dollars of credit.
const URL = "https://openrouter.ai/api/v1/chat/completions";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Statuses that describe one model's answer rather than the account, so the next
// model in the rotation is worth trying. Anything outside this set and below 500
// throws, because it would fail identically on every model. 401 and 402 are
// deliberately absent: a bad key or an empty balance is the account, not the
// model, and retrying those just spends the run's budget to fail again.
const RETRYABLE = [400, 403, 404, 429];

// The wait between attempts tops out here. Growing it without a ceiling is fine
// for five attempts and ruinous for a longer rotation: the rotation is however
// many pins and runners-up the config holds, plus a reserve, and sleeping
// backoff * i across all of those eats the job timeout. The ceiling is what
// keeps the sleeping bounded as the free list grows.
const MAX_BACKOFF = 20000;

// max_tokens is the room one answer gets. It has to clear what a reasoning
// model spends thinking, because excluding the trace from the content does not
// stop the tokens being spent: a model that spends this whole budget on
// reasoning returns an empty completion and the run counts it as a failure.
// 24000 is above the 8000 that was truncating, and under the output cap the
// pins are ranked for.
const DEFAULT_MAX_TOKENS = 24000;

// waitFor is how long to sit before attempt n, so the cap is one function and
// can be tested without waiting out a real backoff.
export const waitFor = (attempt, backoff, cap = MAX_BACKOFF) => Math.min(backoff * attempt, cap);

// attempts is the budget when the caller names none: one pass over the rotation
// plus a reserve held back past the end of it.
//
// A single pass is what a rotation of five names gave, and it left nothing. A
// measured run spent all five and posted no review at all: one name had left the
// free list, one was rate limited, two ran out of tokens, and the router came
// back empty, which is the one answer that ends a run. The reserve is what the
// router and the last live pins retry out of, and it is spent before the run
// gives up rather than after the rotation runs out.
//
// It is a reserve and not a second pass over the whole rotation, because the
// calls are slow. That measured run took nearly seven minutes for five attempts,
// so doubling a long rotation would put the job past its own timeout before it
// finished, which loses the same review by a different route. RESERVE is enough
// to get past a churned-out tail and short enough to leave the calls room.
const RESERVE = 3;

export const attemptsFor = (models) => Math.max(5, models.length + RESERVE);

const NUDGE = {
  role: "system",
  content:
    "Your last reply was discarded: it was not the required JSON object. Some of what you sent was working notes, or a moderation verdict, or it stopped before the object was finished. Send the single JSON object only, starting with { and ending with }, and keep the summary short.",
};

// An attempt that stops before sending a review leaves notes: the reasoning of
// an empty answer, a review cut off by max_tokens, or prose that is not a
// review. The next attempt gets them, so it starts from that work instead of
// from nothing. They are capped so a long trace cannot crowd out the diff, and
// labelled unchecked: whatever they claim still has to hold up against the
// diff, and verify.js still checks every comment before it is posted.
const MAX_NOTES = 12000;
const head = (s) => (s.length > MAX_NOTES ? s.slice(0, MAX_NOTES) : s);
const tail = (s) => (s.length > MAX_NOTES ? s.slice(-MAX_NOTES) : s);
const notesMessage = (notes) => ({
  role: "user",
  content: `An earlier attempt stopped before it sent a review. Its working notes follow, unchecked: keep only what the diff bears out, then send the review.\n\n<notes>\n${notes}\n</notes>`,
});

// complete calls OpenRouter until accept() turns the reply into something
// usable, retrying on rate limits, upstream failures, truncated answers, and
// replies that are not a review at all. Attempt i goes to models[i], wrapping
// around, so a retry is also how we get off a model that is down, gone from
// the free list, or thinking out loud.
//
// models is the rotation from models.js: the pins in order, the ranked
// runners-up behind them, and the free router last. attempts defaults to one
// pass over the rotation plus a reserve, so a live model comes round again when
// the first pass did not produce a review. The client stops asking a model for
// more once it has answered 404, so a run never wastes an attempt on a model
// that has already left the free list.
export async function complete({ apiKey, models, messages, accept = (t) => t, attempts, backoff = 15000, maxTokens = DEFAULT_MAX_TOKENS, log = console.log }) {
  if (!models?.length) throw new Error("no models to try");
  const tries = attempts ?? attemptsFor(models);
  const dead = new Set();
  let last = "no attempt made";
  let nudge = false;
  let notes = null;
  // used counts the requests actually made, which is not tries: the loop stops
  // early once every name is dead, and the log should say what happened rather
  // than what was allowed.
  let used = 0;
  // The cursor walks the rotation and steps over anything this run has already
  // proven dead, so the attempts a departed model would have taken go to the
  // next live one. The wrap is the same as before: a live model comes round
  // again if the rotation runs out before a review does.
  let cursor = -1;
  const nextLive = () => {
    for (let hop = 0; hop < models.length; hop++) {
      cursor = (cursor + 1) % models.length;
      if (!dead.has(models[cursor])) return models[cursor];
    }
    return null;
  };

  for (let i = 0; i < tries; i++) {
    if (i) {
      const wait = waitFor(i, backoff);
      log(`openrouter attempt ${i} failed (${last}), retrying in ${wait / 1000}s`);
      await sleep(wait);
    }
    const model = nextLive();
    if (!model) break;
    used++;
    let res, body;
    try {
      res = await fetch(URL, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model,
          messages: [...messages, ...(notes ? [notesMessage(notes)] : []), ...(nudge ? [NUDGE] : [])],
          temperature: 0.2,
          max_tokens: maxTokens,
          // The trace comes back in its own field, never in the content we
          // publish, so a stopped attempt can hand it on. It is capped at half
          // the room: uncapped, a model can think through all of max_tokens on
          // a long diff and come back with no answer at all.
          reasoning: { max_tokens: Math.floor(maxTokens / 2), exclude: false },
        }),
      });
      body = await res.text();
    } catch (e) {
      // A disconnected response spends an attempt, not the whole run.
      last = `${model} connection failed: ${e.message}${e.cause ? ` (${e.cause.code ?? e.cause.message})` : ""}`;
      continue;
    }
    if (!res.ok) {
      // Every status below is something the next model can answer differently,
      // so none of them ends the run. 400 and 404 are what a model that left the
      // free list answers, or one that cannot take this prompt. 429 is a rate
      // limit and clears. 403 is what OpenRouter answers for a model gated to
      // agentic harnesses, naming the harness it wants, which is a fact about
      // that one model and nothing to do with the key. Auth and credit errors
      // still throw, since those fail the same way on every model.
      if (!RETRYABLE.includes(res.status) && res.status < 500) throw new Error(`OpenRouter ${res.status}: ${body.slice(0, 500)}`);
      // 404 means the id is not in the catalog at all, which is the one answer
      // that settles a model's fate for the rest of the run. A 400 is not: the
      // docs call it a bad request, so it is usually this prompt, not this
      // model (an unsupported param, or a diff too big for its window), and
      // retiring the model on that would drop a good one for a request the next
      // model will also reject. So 400 costs this attempt and nothing more.
      if (res.status === 404) dead.add(model);
      last = `${model} ${res.status}: ${body.slice(0, 300)}`;
      continue;
    }
    const data = JSON.parse(body);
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
  // Reaching here with every name dead is a real possibility when the free
  // list turns over, so it names the rotation that was tried and says how many
  // of them were gone, which is the thing worth reading in the log.
  const gone = [...dead];
  throw new Error(
    `OpenRouter gave up after ${used} attempt${used === 1 ? "" : "s"}${gone.length ? `, ${gone.length} model(s) gone from the free list (${gone.join(", ")})` : ""}: ${last}`,
  );
}
