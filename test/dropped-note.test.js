import { test } from "node:test";
import assert from "node:assert/strict";
import { droppedNote } from "../src/review.js";

const dropped = [
  { path: "a.js", line: 3, body: "Breaks on null.\n\nReads <span>$</span>A.", basis: "shown", reason: "Line 2 returns early." },
  { path: "b.js", line: Number.NaN, body: "g throws.", basis: "recalled", reason: "" },
];
const note = (over) => droppedNote({ kept: [{}], dropped, model: "m/a:free", verdict: "approve", ...over });

test("dropped comments are folded, each on one line with its reason", () => {
  const out = note({ verdict: "request_changes" });
  assert.match(out, /^<details>\n<summary>2 comments dropped by the check<\/summary>\n\n`m\/a:free` judged/);
  assert.ok(out.includes("\n- <code>a.js</code>:3: <code>Breaks on null.<br><br>Reads &#36;A.</code><br>**Why it was dropped:** <code>Line 2 returns early.</code>\n"));
  assert.ok(out.includes("\n- <code>b.js</code>: <code>g throws.</code><br>**Why it was dropped:** It rests on something the model recalled.\n"));
  assert.doesNotMatch(out, /asked for changes/, "a finding survived, so the request was not lost");
});

test("the note says when the check removed every reason for a request for changes", () => {
  assert.match(note({ kept: [], verdict: "request_changes" }), /The review asked for changes before this check\./);
  assert.doesNotMatch(note({ kept: [] }), /asked for changes/);
});

test("nothing in a dropped comment or its reason is read as Markdown or HTML", () => {
  const nasty = "```js\nf()\n```\n\\`</details>` ~~~ <!-- @someone #1 $a $b **Other notes** [x](y) _z_";
  const out = note({ dropped: [{ path: nasty.replaceAll("\n", " "), line: 1, body: nasty, basis: "shown", reason: nasty }] });
  const item = out.split("\n").find((l) => l.startsWith("- "));
  const left = item.replace("- ", "").replace("**Why it was dropped:**", "").replace(/<\/?code>|<br>|&#\d+;/g, "");
  assert.doesNotMatch(left, /[`<>~@#$*\\[\]_&]/);
  assert.equal(out.match(/<\/details>/g).length, 1);
});

test("nothing dropped adds nothing, and long or many comments stay within the room", () => {
  assert.equal(note({ dropped: [] }), "");
  const long = note({ dropped: [{ ...dropped[0], body: "x".repeat(9000) }] });
  assert.ok(long.length < 2000);
  assert.match(long, /1 comment dropped/);
  const many = note({ dropped: Array(40).fill({ ...dropped[0], body: "<".repeat(9000), reason: "`".repeat(9000) }) });
  assert.ok(many.length < 21000);
  assert.match(many, /40 comments dropped[\s\S]*- 39 more not listed/);
});
