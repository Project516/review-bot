import { test } from "node:test";
import assert from "node:assert/strict";
import { complete, waitFor, attemptsFor } from "../src/openrouter.js";

const reply = (content, extra = {}) =>
  new Response(JSON.stringify({ model: "m", choices: [{ message: { content }, ...extra }] }), { status: 200 });

function stub(responses) {
  const calls = [];
  globalThis.fetch = async (_url, init) => {
    calls.push(JSON.parse(init.body));
    return responses.shift();
  };
  return calls;
}

const run = (accept) => complete({ apiKey: "k", models: ["a", "b"], messages: [{ role: "user", content: "x" }], accept, backoff: 0, log: () => {} });

for (const phase of ["fetch", "body"]) {
  test(`retries a ${phase} connection failure on the next model`, async (t) => {
    const original = globalThis.fetch;
    t.after(() => (globalThis.fetch = original));
    const calls = [];
    const disconnected = () => {
      throw new TypeError("terminated", { cause: Object.assign(new Error("stream closed"), { code: "ECONNRESET" }) });
    };
    globalThis.fetch = async (_url, init) => {
      calls.push(JSON.parse(init.body));
      if (calls.length > 1) return reply("ok");
      if (phase === "fetch") disconnected();
      return { text: disconnected };
    };
    const logs = [];
    const { value } = await complete({ apiKey: "k", models: ["a", "b"], messages: [], backoff: 0, log: (line) => logs.push(line) });
    assert.equal(value, "ok");
    assert.deepEqual(calls.map((call) => call.model), ["a", "b"]);
    assert.match(logs[0], /terminated.*ECONNRESET/);
    assert.equal(calls[1].messages.length, 0, "a connection failure does not nudge the model");
  });
}

test("connection failures exhaust the attempt budget and keep the cause", async (t) => {
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    throw new TypeError("fetch failed", { cause: Object.assign(new Error("stream closed"), { code: "ECONNRESET" }) });
  };
  await assert.rejects(run(), /gave up after 5 attempts.*fetch failed.*ECONNRESET/);
  assert.equal(calls, 5);
});

test("retries when the reply is not a review and nudges the next attempt", async (t) => {
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));
  const calls = stub([reply("user\nsafe"), reply("ok")]);
  const { value, model } = await run((text) => (text === "ok" ? { text } : null));
  assert.deepEqual(value, { text: "ok" });
  assert.equal(model, "m");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].messages.length, 1);
  assert.match(calls[1].messages.at(-1).content, /discarded/);
});

test("gives up loudly after the last attempt", async (t) => {
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));
  stub([reply("no"), reply("no"), reply("no"), reply("no"), reply("no")]);
  await assert.rejects(run(() => null), /gave up after 5 attempts/);
});

test("does not retry a request the router rejected outright", async (t) => {
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));
  const calls = stub([new Response("bad key", { status: 401 })]);
  await assert.rejects(run(() => null), /OpenRouter 401/);
  assert.equal(calls.length, 1);
});

test("each attempt goes to the next model, and a missing model is stepped over", async (t) => {
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));
  const calls = stub([new Response("no such model", { status: 404 }), reply("no"), reply("ok")]);
  const { value } = await run((text) => (text === "ok" ? { text } : null));
  assert.deepEqual(value, { text: "ok" });
  assert.deepEqual(calls.map((c) => c.model), ["a", "b", "b"], "a 404 model is not asked again, the run moves on to the live one");
});

test("a rate limit is not treated as the model being gone", async (t) => {
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));
  const calls = stub([new Response("slow down", { status: 429 }), reply("no"), reply("ok")]);
  await run((text) => (text === "ok" ? { text } : null));
  assert.deepEqual(calls.map((c) => c.model), ["a", "b", "a"], "a model that was rate limited is still live, so it comes round again");
});

test("a bad request does not retire the model, because the prompt is what is wrong", async (t) => {
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));
  // A 400 is about the prompt, so it costs the attempt but does not retire "a".
  const calls = stub([new Response("unsupported param", { status: 400 }), new Response("unsupported param", { status: 400 }), reply("ok")]);
  const { value } = await run((text) => (text === "ok" ? { text } : null));
  assert.deepEqual(value, { text: "ok" });
  assert.deepEqual(calls.map((c) => c.model), ["a", "b", "a"], "the 400 model comes back round, it was never written off");
});

test("the run reaches the router when every pin is gone from the catalog", async (t) => {
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));
  // Only 404 retires a model, so a pin that left the catalog steps aside and the
  // router is reached. The failure names the pins that are gone, which is the
  // thing worth reading in the log.
  const calls = stub([...Array(2).fill(0).map(() => new Response("no such model", { status: 404 })), ...Array(4).fill(0).map(() => new Response("slow down", { status: 429 }))]);
  await assert.rejects(
    complete({ apiKey: "k", models: ["a", "b", "openrouter/free"], messages: [{ role: "user", content: "x" }], accept: () => null, backoff: 0, log: () => {} }),
    /gone from the free list \(a, b\)/,
  );
  assert.deepEqual(calls.map((c) => c.model), ["a", "b", "openrouter/free", "openrouter/free", "openrouter/free", "openrouter/free"], "the router is reached after the gone pins and is never written off, and the reserve retries it");
});

test("the failure reports the attempts actually made, not the allowance", async (t) => {
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));
  // Every name is 404, so the run stops after four requests despite a larger budget.
  const calls = stub(Array.from({ length: 10 }, () => new Response("gone", { status: 404 })));
  await assert.rejects(
    complete({ apiKey: "k", models: ["a", "b", "c", "openrouter/free"], messages: [{ role: "user", content: "x" }], accept: () => null, backoff: 0, log: () => {} }),
    /gave up after 4 attempts/,
  );
  assert.equal(calls.length, 4, "it stopped as soon as there was nothing left to try");
});

test("a run with nothing to try fails before it spends an attempt", async () => {
  await assert.rejects(complete({ apiKey: "k", models: [], messages: [], accept: (t) => t }), /no models to try/);
});

test("a model gated to a harness is skipped, not treated as a dead key", async (t) => {
  // OpenRouter's answer for a model only available inside an agentic harness.
  // It is about that model, not the key.
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));
  const calls = stub([
    new Response(JSON.stringify({ error: { message: "thinkingmachines/inkling:free is only available on agentic harnesses." } }), { status: 403 }),
    reply("ok"),
  ]);
  const { value } = await run((text) => (text === "ok" ? { text } : null));
  assert.deepEqual(value, { text: "ok" });
  assert.equal(calls.length, 2);
});

test("an empty balance still throws, because that is the account not the model", async (t) => {
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));
  const calls = stub([new Response("insufficient credits", { status: 402 })]);
  await assert.rejects(run(() => null), /OpenRouter 402/);
  assert.equal(calls.length, 1);
});

test("the budget is a pass over the rotation plus a reserve, not a single pass", async (t) => {
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));
  // Five names: one gone, one rate limited, and an empty router answer last. A
  // single pass would post nothing.
  const calls = stub([
    new Response("gone", { status: 404 }),
    new Response("slow down", { status: 429 }),
    reply("We are given a PR", { finish_reason: "length" }),
    reply("still thinking", { finish_reason: "length" }),
    // The router spends its whole budget on reasoning and returns nothing.
    new Response(JSON.stringify({ model: "m", choices: [{ message: { content: "" } }] }), { status: 200 }),
    reply("ok"),
  ]);
  const { value } = await complete({
    apiKey: "k",
    models: ["a", "b", "c", "d", "openrouter/free"],
    messages: [{ role: "user", content: "x" }],
    accept: (text) => (text === "ok" ? { text } : null),
    backoff: 0,
    log: () => {},
  });
  assert.deepEqual(value, { text: "ok" });
  assert.equal(calls.length, 6, "the reserve is what paid for the sixth attempt");
});

test("a live model comes round again once the rotation has been spent", async (t) => {
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));
  // No name returns a review, and the pins still get a second pass.
  const calls = stub([...Array(8).fill(0).map(() => reply("not a review"))]);
  await assert.rejects(
    complete({ apiKey: "k", models: ["a", "b", "openrouter/free"], messages: [{ role: "user", content: "x" }], accept: () => null, backoff: 0, log: () => {} }),
    /gave up after 6 attempts/,
  );
  assert.deepEqual(calls.map((c) => c.model), ["a", "b", "openrouter/free", "a", "b", "openrouter/free"]);
});

test("the answer gets room for what a reasoning model spends thinking", async (t) => {
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));
  // Excluded reasoning tokens are still spent, so a small budget comes back empty.
  const calls = stub([reply("ok")]);
  await complete({ apiKey: "k", models: ["a"], messages: [{ role: "user", content: "x" }], accept: (t) => t, backoff: 0, log: () => {} });
  assert.equal(calls[0].max_tokens, 24000);

  const overridden = stub([reply("ok")]);
  await complete({ apiKey: "k", models: ["a"], messages: [], accept: (t) => t, backoff: 0, maxTokens: 4096, log: () => {} });
  assert.equal(overridden[0].max_tokens, 4096, "and the config can still turn it down");
});

test("a long rotation does not spend the job's whole budget asleep", () => {
  // The wait must stay bounded or the job timeout kills it before the router.
  const rotation = 12;
  const tries = attemptsFor(Array.from({ length: rotation }, (_, i) => `m${i}`));
  const total = Array.from({ length: tries }, (_, i) => waitFor(i, 15000)).reduce((a, b) => a + b, 0);
  assert.ok(total < 5 * 60 * 1000, `${Math.round(total / 60000)} min of sleep leaves no room for the calls`);
  assert.equal(waitFor(0, 15000), 0, "the first attempt does not wait");
  assert.equal(waitFor(1, 15000), 15000, "it still backs off rather than hammering the endpoint");
  assert.equal(waitFor(99, 15000), 20000, "and it stops growing");
});

test("attemptsFor leaves a reserve without turning a short rotation into a long one", () => {
  assert.equal(attemptsFor(["a"]), 5, "a one name rotation still gets the floor");
  assert.equal(attemptsFor(["a", "b", "c", "d", "openrouter/free"]), 8, "the five name rotation that lost a review now has three in hand");
  assert.equal(attemptsFor(Array.from({ length: 11 }, (_, i) => `m${i}`)), 14, "and a longer one grows by the reserve, not by doubling");
});

test("caps reasoning at half of max_tokens and asks for the trace back", async (t) => {
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));
  const calls = stub([reply("ok")]);
  await complete({ apiKey: "k", models: ["a"], messages: [], maxTokens: 24000, backoff: 0, log: () => {} });
  assert.deepEqual(calls[0].reasoning, { max_tokens: 12000, exclude: false });
  assert.equal(calls[0].max_tokens, 24000);
});

test("says why a completion came back empty", async (t) => {
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));
  const empty = new Response(JSON.stringify({ model: "m", choices: [{ message: { content: "" }, finish_reason: "length" }], usage: { completion_tokens: 24000 } }), { status: 200 });
  stub([empty, reply("ok")]);
  const logs = [];
  await complete({ apiKey: "k", models: ["a", "b"], messages: [], backoff: 0, log: (line) => logs.push(line) });
  assert.match(logs[0], /empty completion \(finish length, 24000 tokens\)/);
});

const answer = (content, { reasoning, finish = "stop" } = {}) =>
  new Response(JSON.stringify({ model: "m", choices: [{ message: { content, reasoning }, finish_reason: finish }] }), { status: 200 });

test("hands an empty answer's reasoning to the next attempt", async (t) => {
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));
  const calls = stub([answer("", { reasoning: "line 12 drops the null check", finish: "length" }), answer("ok")]);
  const logs = [];
  const { value } = await complete({ apiKey: "k", models: ["a", "b"], messages: [{ role: "user", content: "diff" }], backoff: 0, log: (line) => logs.push(line) });
  assert.equal(value, "ok");
  assert.equal(calls[0].messages.length, 1);
  const carried = calls[1].messages.at(-1);
  assert.match(carried.content, /unchecked/);
  assert.match(carried.content, /<notes>\nline 12 drops the null check\n<\/notes>/);
  assert.ok(logs.some((l) => /next attempt gets 28 chars of notes from m/.test(l)));
});

test("hands a cut-off review on, ahead of the reminder to send JSON", async (t) => {
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));
  const calls = stub([answer('{"summary": "half', { finish: "length" }), answer("ok")]);
  await complete({ apiKey: "k", models: ["a", "b"], messages: [], backoff: 0, log: () => {} });
  const [notes, reminder] = calls[1].messages;
  assert.match(notes.content, /\{"summary": "half/);
  assert.match(reminder.content, /not the required JSON object/);
});

test("keeps only the end of a long trace", async (t) => {
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));
  const trace = "x".repeat(20000) + "the conclusion";
  const calls = stub([answer("", { reasoning: trace }), answer("ok")]);
  await complete({ apiKey: "k", models: ["a", "b"], messages: [], backoff: 0, log: () => {} });
  const body = calls[1].messages[0].content.match(/<notes>\n([\s\S]*)\n<\/notes>/)[1];
  assert.equal(body.length, 12000);
  assert.ok(body.endsWith("the conclusion"));
});

const limited = (message) => new Response(JSON.stringify({ error: { message, code: 429 } }), { status: 429 });

test("a model not asked yet is asked at once, and one that already failed is waited for", async (t) => {
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));
  stub([limited("a is temporarily rate-limited upstream"), limited("b is temporarily rate-limited upstream"), reply("ok")]);
  const logs = [];
  await complete({ apiKey: "k", models: ["a", "b"], messages: [], backoff: 1, log: (line) => logs.push(line) });
  assert.match(logs[0], /trying the next model/);
  assert.match(logs[1], /retrying in 0\.002s/, "both models have failed, so the third attempt waits");
});

test("the account's own limit is waited out, since every free model shares it", async (t) => {
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));
  stub([limited("Rate limit exceeded: free-models-per-min."), reply("ok")]);
  const logs = [];
  await complete({ apiKey: "k", models: ["a", "b"], messages: [], backoff: 1, log: (line) => logs.push(line) });
  assert.match(logs[0], /retrying in 0\.001s/);
});

test("a response cut off in transit spends an attempt, not the run", async (t) => {
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));
  stub([new Response('{"choices":[{"mess', { status: 200 }), reply("ok")]);
  const { value } = await complete({ apiKey: "k", models: ["a", "b"], messages: [], backoff: 0, log: () => {} });
  assert.equal(value, "ok");
});

test("a provider that refuses the reasoning cap is asked again without it", async (t) => {
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));
  const raw = JSON.stringify({ message: "Validation: Unsupported parameter(s): `reasoning_budget`", code: 400 });
  const refused = new Response(JSON.stringify({ error: { message: "Provider returned error", code: 400, metadata: { raw } } }), { status: 400 });
  const calls = stub([refused, reply("ok")]);
  const { value } = await complete({ apiKey: "k", models: ["a", "b"], messages: [], backoff: 0, log: () => {} });
  assert.equal(value, "ok");
  assert.deepEqual(calls.map((c) => c.model), ["a", "a"], "the model itself is fine");
  assert.equal(calls[1].reasoning, undefined);
});
