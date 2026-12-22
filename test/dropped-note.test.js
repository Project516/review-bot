import { test } from "node:test";
import assert from "node:assert/strict";
import { droppedNote } from "../src/review.js";

const dropped = [
  { path: "a.js", line: 3, body: "Breaks on null.\n\n```js\nf(null)\n```", basis: "shown", reason: "Line 2 returns early on null." },
  { path: "b.js", line: Number.NaN, body: "`g` throws.", basis: "recalled", reason: "" },
];

test("dropped comments are folded, each with its reason inside its own list item", () => {
  const note = droppedNote({ kept: [{}], dropped, model: "m/a:free", verdict: "request_changes" });
  assert.match(note, /^<details>\n<summary>2 comments dropped by the check<\/summary>\n\n`m\/a:free` judged/);
  assert.match(note, /- `a\.js`:3: Breaks on null\.\n\n  ```js\n  f\(null\)\n  ```\n\n  \*\*Why it was dropped:\*\* Line 2 returns early on null\.\n/);
  assert.match(note, /- `b\.js`: `g` throws\.\n\n  \*\*Why it was dropped:\*\* It rests on something the model recalled\./);
  assert.doesNotMatch(note, /asked for changes/, "a finding survived, so the request was not lost");
});

test("the note says when the check removed every reason for a request for changes", () => {
  assert.match(droppedNote({ kept: [], dropped, model: "m", verdict: "request_changes" }), /The review asked for changes before this check\./);
  assert.doesNotMatch(droppedNote({ kept: [], dropped, model: "m", verdict: "approve" }), /asked for changes/);
});

test("HTML in a dropped comment or its reason cannot close the fold or hide what follows", () => {
  const body = "Defect </details> in `<b>` and <span>$</span>A.\n\n<!--\nhidden\n\n```html\n<i>\n```";
  const note = droppedNote({ kept: [{}], dropped: [{ path: "a.js", line: 1, body, basis: "shown", reason: "No <!-- here." }], model: "m", verdict: "approve" });
  assert.equal(note.match(/<\/details>/g).length, 1);
  assert.doesNotMatch(note, /<!--/);
  assert.match(note, /`<b>` and <span>\$<\/span>A/, "code and the dollar wrapper stay as they are");
  assert.match(note, /```html\n  <i>\n  ```/);
});

test("a code block the cut leaves open is closed before the reason", () => {
  const body = `Breaks.\n\n\`\`\`js\n${"if (a < b) f();\n".repeat(200)}\`\`\``;
  const note = droppedNote({ kept: [{}], dropped: [{ path: "a.js", line: 1, body, basis: "shown", reason: "r" }], model: "m", verdict: "approve" });
  assert.match(note, /\.\.\.\n  ```\n\n  \*\*Why it was dropped:\*\* r/);
  assert.doesNotMatch(note, /&lt;/, "the cut block is still code");
});

test("nothing dropped adds nothing, and a long comment is cut", () => {
  assert.equal(droppedNote({ kept: [{}], dropped: [], model: "m", verdict: "approve" }), "");
  const long = droppedNote({ kept: [], dropped: [{ ...dropped[0], body: "x".repeat(9000) }], model: "m", verdict: "approve" });
  assert.ok(long.length < 2000);
  assert.match(long, /1 comment dropped/);
});
