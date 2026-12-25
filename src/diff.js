// Helpers over the /pulls/:n/files response: skipped files, commentable
// new-side lines, and the diff rendered inside a character budget.

export function ignored(path, patterns = []) {
  const base = path.slice(path.lastIndexOf("/") + 1);
  return patterns.some((pat) => {
    if (pat.endsWith("/")) return path.startsWith(pat) || path.includes(`/${pat}`);
    if (pat.startsWith("*")) return path.endsWith(pat.slice(1));
    return path === pat || base === pat;
  });
}

// Yields each line with its new-file line number, or null for lines that have
// none (hunk headers, removed lines, "no newline" markers).
export function* newSide(patch) {
  let n = 0;
  for (const line of patch?.split("\n") ?? []) {
    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      n = Number(hunk[1]);
      yield [line, null];
    } else if (line.startsWith("+") || line.startsWith(" ") || line === "") {
      yield [line, n++];
    } else {
      yield [line, null];
    }
  }
}

// RIGHT-side lines a review comment may attach to: added and context lines.
export function validLines(patch) {
  const lines = new Set();
  for (const [, n] of newSide(patch)) if (n !== null) lines.add(n);
  return lines;
}

export function lineTexts(patch) {
  const out = new Map();
  for (const [line, n] of newSide(patch)) if (n !== null) out.set(n, line.slice(1));
  return out;
}

export const gutter = (n) => String(n ?? "").padStart(6) + "  ";

// The model reads line numbers off the page instead of counting from the hunk
// header.
function numbered(patch) {
  return [...newSide(patch)].map(([line, n]) => gutter(n) + line).join("\n");
}

const TRUNCATED = "\n... (truncated)";
const MIN_SHOWN = 1500;

const squash = (s) => s.replace(/\s+/g, " ").trim();

// A comment whose line does not hold its quoted text moves to the only line that
// does, or loses its line, so it never lands on the wrong code. A comment with
// no quote is left alone.
export function anchorByQuote(comments, patches) {
  return comments.map((c) => {
    const quote = squash(c.quote?.split("\n")[0] ?? "");
    if (quote.length < 4 || !patches.has(c.path)) return c;
    const texts = lineTexts(patches.get(c.path));
    if (texts.has(c.line) && squash(texts.get(c.line)).includes(quote)) return c;
    const hits = [...texts].filter(([, t]) => squash(t).includes(quote));
    return { ...c, line: hits.length === 1 ? hits[0][0] : Number.NaN };
  });
}

// The bot gates auto-merge, so a review with nothing to fix approves whatever
// the model called it. Only a review that could not be done properly stays a
// comment, with a note saying why. A request for changes needs a comment that
// survived the audit.
//
//   kept       the comments left after the audit
//   unchecked  the audit could not run
//   unseen     files whose diff the model never got
//   open       earlier points of the bot that nobody has settled, or null when
//              the threads could not be read
//   complete   false when the model said it could not see enough to decide
export function settleVerdict({ verdict, kept, unchecked = false, unseen = [], open = 0, complete = true }) {
  if (!complete) return { verdict: "comment", note: "Not approved: the reviewer could not see enough of the change to decide." };
  if (unchecked) return { verdict: "comment", note: "Not approved: the check on these comments could not run, so they are unverified." };
  if (unseen.length) {
    const n = unseen.length === 1 ? "1 file" : `${unseen.length} files`;
    // Folded, because a big PR can leave hundreds of files unread.
    const list = unseen.map((p) => `- \`${p}\``).join("\n");
    return { verdict: "comment", note: `Not approved: the diff of ${n} was too large to read.\n\n<details>\n<summary>Files not read</summary>\n\n${list}\n\n</details>` };
  }
  if (open === null) return { verdict: "comment", note: "Not approved: the threads could not be read, so earlier points are unchecked." };
  if (open) {
    const note = `Not approved: ${open} earlier point${open === 1 ? " is" : "s are"} still open in the threads.`;
    // Settling those threads approves this head. own: so must settling the
    // threads this review starts, when its findings would have blocked it.
    return { verdict: "comment", note, held: true, own: verdict === "request_changes" && kept.length > 0 };
  }
  return { verdict: verdict === "request_changes" && kept.length ? "request_changes" : "approve", note: "" };
}

// A request for changes needs an inline comment: replies settle threads, and a
// request with no thread under it could never be cleared.
export function splitComments(comments, valid, verdict) {
  const inline = [];
  const stray = [];
  for (const c of comments) {
    if (valid.get(c.path)?.has(c.line)) inline.push({ path: c.path, line: c.line, side: "RIGHT", body: c.body });
    else stray.push(c);
  }
  return { inline, stray, verdict: verdict === "request_changes" && !inline.length ? "comment" : verdict };
}

export const TEST_PATH = /(^|\/)(tests?|__tests__|spec|specs)(\/|$)|[._-](test|spec)\.[^/]*$|(^|\/)test_[^/]*$/i;

// Source files are drawn before test files so a tight budget goes to the code
// under review. A file that does not fit is cut, not dropped, when a useful part
// fits. The file named in first goes before any other.
export function renderDiff(files, { ignore_paths = [], max_diff_chars = 60000, first } = {}) {
  // One file is held to a share only when the whole diff does not fit.
  const fits = files.reduce((n, f) => n + (f.patch && !ignored(f.filename, ignore_paths) ? numbered(f.patch).length + f.filename.length + 100 : 0), 0) <= max_diff_chars;
  const perFile = fits ? max_diff_chars : Math.floor(max_diff_chars / 3);
  const omitted = [];
  const cut = [];
  let text = "";
  let budget = max_diff_chars;

  const rank = (f) => (f.filename === first ? -1 : TEST_PATH.test(f.filename) ? 1 : 0);
  for (const f of [...files].sort((a, b) => rank(a) - rank(b))) {
    if (ignored(f.filename, ignore_paths)) {
      omitted.push({ path: f.filename, reason: "ignored path" });
      continue;
    }
    if (!f.patch) {
      omitted.push({ path: f.filename, reason: `${f.status}, no text diff` });
      continue;
    }
    const header = `### ${f.filename} (${f.status}, +${f.additions} -${f.deletions})\n`;
    const frame = (patch) => `${header}\`\`\`diff\n${patch}\n\`\`\`\n\n`;
    const room = Math.min(perFile, budget - frame("").length - TRUNCATED.length);
    let patch = numbered(f.patch);
    if (patch.length > Math.min(perFile, budget - frame("").length)) {
      if (room < MIN_SHOWN) {
        omitted.push({ path: f.filename, reason: "diff budget exhausted" });
        continue;
      }
      patch = patch.slice(0, room) + TRUNCATED;
      cut.push(f.filename);
    }
    const block = frame(patch);
    text += block;
    budget -= block.length;
  }
  return { text, omitted, cut };
}
