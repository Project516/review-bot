import { test } from "node:test";
import assert from "node:assert/strict";
import { reviewBody } from "../src/review.js";

const footer = "---\n<sub>review-bot</sub>\n<!-- review-bot head=sha -->";

test("an approval is posted open", () => {
  assert.equal(reviewBody({ summary: "Fine.", verdict: "approve", footer }), `Fine.\n\n${footer}`);
});

test("a review that does not approve is folded, footer outside", () => {
  const body = reviewBody({ summary: "Sum.", note: "Not approved: big.", stray: [{ path: "a.js", line: 3, body: "x" }], verdict: "comment", footer });
  assert.equal(body, `<details>\n<summary>Review: not approved</summary>\n\nSum.\n\nNot approved: big.\n\n**Other notes**\n- \`a.js\`:3: x\n\n</details>\n\n${footer}`);
});

test("a request for changes is folded too", () => {
  assert.match(reviewBody({ summary: "Sum.", verdict: "request_changes", footer }), /^<details>\n<summary>Review: changes requested<\/summary>/);
});
