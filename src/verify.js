// A second, narrow pass over the comments a review is about to post. The first
// pass reads the whole diff and writes comments; this one reads each comment next
// to the code at its line and the declarations the repository holds for the
// names it mentions, and drops what that code contradicts or what rests on a fact
// nobody showed. A review that cannot be checked is never allowed to block a merge.
import { lineTexts } from "./diff.js";
import { definitionsOf, identifiers, readFileAt, textsOf, usesOf, windowOf } from "./lookup.js";
import { rotation } from "./models.js";
import { complete } from "./openrouter.js";
import { buildVerifyMessages, parseVerdicts } from "./prompt.js";

// excerptOf is the head-commit code around a comment's line, from the tree when
// it was read and from the patch otherwise.
function excerptOf(comment, dir, patches) {
  if (!Number.isFinite(comment.line)) return "";
  const text = dir ? readFileAt(dir, comment.path) : null;
  const texts = text == null ? lineTexts(patches.get(comment.path)) : textsOf(text);
  return windowOf(texts, [comment.line], 40);
}

// definitionsFor are the declarations and callers of the names one comment
// mentions, within room characters. Each comment gets its own, so a comment late in the list is
// not left without any.
function definitionsFor(comment, dir, ignore_paths, room) {
  if (!dir) return [];
  const out = [];
  const names = identifiers(comment.body);
  for (const block of [...definitionsOf(dir, names, { ignore_paths, lines: 25 }), ...usesOf(dir, names, { ignore_paths })]) {
    if (block.length > room) continue;
    out.push(block);
    room -= block.length;
  }
  return out;
}

// verify splits the comments into those that survive the audit and those it
// drops, each with the reason, and names the model. It throws when no model
// produced a usable audit, and the caller decides what an unchecked review may do.
export async function verify({ comments, files, pr, dir, cfg, apiKey, log, run = complete }) {
  const patches = new Map(files.map((f) => [f.filename, f.patch]));
  const room = Math.floor((cfg.max_verify_chars ?? 60000) / Math.max(1, comments.length));
  const findings = comments.map((c) => ({ ...c, excerpt: excerptOf(c, dir, patches), definitions: definitionsFor(c, dir, cfg.ignore_paths, room) }));
  const { value, model } = await run({
    apiKey,
    models: rotation(cfg),
    messages: buildVerifyMessages({ findings, pr }),
    accept: (text) => parseVerdicts(text, comments.length),
    maxTokens: cfg.max_output_tokens,
    // An unchecked review can still be posted, so the audit must not use up the
    // time the job has left.
    attempts: 5,
    log,
  });
  log(`verify: kept ${value.filter((v) => v.keep).length} of ${comments.length} comments, ${findings.reduce((n, f) => n + f.definitions.length, 0)} declarations shown`);
  return {
    kept: comments.filter((_, i) => value[i].keep),
    dropped: comments.flatMap((c, i) => (value[i].keep ? [] : [{ ...c, basis: value[i].basis, reason: value[i].reason }])),
    model,
  };
}
