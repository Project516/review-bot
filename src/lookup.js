// Reads the repository at the head commit so a review can check a claim against
// the code. The tree is downloaded once into a scratch directory.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { gutter, ignored, TEST_PATH, validLines } from "./diff.js";

const MAX_TREE_BYTES = 200e6;
const MAX_FILE_BYTES = 1e6;

export async function downloadTree(token, repo, sha, { maxBytes = MAX_TREE_BYTES } = {}) {
  const res = await fetch(`https://api.github.com/repos/${repo}/tarball/${sha}`, {
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "review-bot" },
  });
  if (!res.ok) throw new Error(`tarball ${res.status}`);
  const dir = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), "tree-"));
  const tar = spawn("tar", ["-xz", "--strip-components=1", "-C", dir], { stdio: ["pipe", "ignore", "ignore"] });
  const exited = new Promise((resolve, reject) => {
    tar.on("error", reject);
    tar.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`tar exited ${code}`))));
  });
  let bytes = 0;
  const cap = new Transform({
    transform(chunk, _enc, done) {
      bytes += chunk.length;
      done(bytes > maxBytes ? new Error("repository too large to read") : null, chunk);
    },
  });
  try {
    await Promise.all([pipeline(Readable.fromWeb(res.body), cap, tar.stdin), exited]);
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
  return dir;
}

// A symlink in a pull request could point at the runner's own files, so
// anything that resolves outside dir is refused.
export function readFileAt(dir, path) {
  try {
    const root = realpathSync(dir);
    const real = realpathSync(join(root, path));
    if (!real.startsWith(root + sep)) return null;
    const st = statSync(real);
    return st.isFile() && st.size <= MAX_FILE_BYTES ? readFileSync(real, "utf8") : null;
  } catch {
    return null;
  }
}

export const textsOf = (text) => new Map(text.split("\n").map((t, i) => [i + 1, t]));

// texts maps line number to text. A marker stands for any gap.
export function windowOf(texts, centers, before = 12, after = before, skip = new Set()) {
  const keep = new Set();
  // Past the safe range n++ stops counting, and a model can name any line.
  for (const c of centers.filter(Number.isSafeInteger)) for (let n = c - before; n <= c + after; n++) if (texts.has(n) && !skip.has(n)) keep.add(n);
  const out = [];
  let prev = 0;
  for (const n of [...keep].sort((a, b) => a - b)) {
    if (prev && n > prev + 1) out.push("   ...");
    out.push(gutter(n) + texts.get(n));
    prev = n;
  }
  return out.join("\n");
}

// Enough lines to hold the whole function around most changes, with the guards
// above it.
const AROUND = 60;

// Added files are already shown whole in the diff, so only modified files are
// listed. A file that cannot be read is null.
export function headContext(dir, files, { ignore_paths = [] } = {}) {
  const out = new Map();
  for (const f of files) {
    if (ignored(f.filename, ignore_paths) || f.status === "removed" || f.status === "added" || !f.patch) continue;
    const text = readFileAt(dir, f.filename);
    out.set(f.filename, text == null ? null : windowOf(textsOf(text), addedLines(f.patch), AROUND, AROUND, validLines(f.patch)));
  }
  return out;
}

function addedLines(patch) {
  const lines = [];
  let n = 0;
  for (const line of patch.split("\n")) {
    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)/);
    if (hunk) n = Number(hunk[1]);
    else if (line.startsWith("+")) lines.push(n++);
    else if (line.startsWith(" ")) n++;
  }
  return lines;
}

// A plain word is skipped: it is as likely to be a package, a folder or English
// as a declaration. A code name has an underscore or a capital past its first
// letter.
export function identifiers(text, max = 8) {
  const names = new Set();
  const code = (span) => {
    for (const [name] of span.matchAll(/[A-Za-z_][A-Za-z0-9_]{2,}/g)) if (/_|.[A-Z]/.test(name) && !/^__.*__$/.test(name)) names.add(name);
  };
  for (const [, span] of text.matchAll(/`([^`\n]+)`/g)) code(span);
  code(text);
  return [...names].slice(0, max);
}

const DECL = "(def|class|function|func|fn|struct|enum|trait|interface|type|const|let|var|val|fun|record|object|impl)";
const MODIFIERS = "((export|pub|public|private|protected|static|async|final|abstract|default|extern|unsafe|override)[[:space:]]+)*";
// The return type in front of a method in Java, C, C++, C# or Dart, which have
// no declaring keyword.
const TYPED = "([A-Za-z_][A-Za-z0-9_<>,.?:]*(\\[\\])*[[:space:]&*]+)+";
// Words that open a statement which reads like a declaration or a call.
const STATEMENT = /^\s*(return|await|new|throw|else|yield|case|assert|if|elif|while|for|switch|catch|in|not|and|or|delete|goto|raise|echo|print|using|import|from)\b/;

// Longer lines are data or minified code, and slow to match.
const MAX_LINE = 1000;

// A name declared in more places than this is too common to say which one is meant.
const MAX_DECLARED = 6;

const plainNames = (names) => [...new Set(names)].filter((n) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(n));

// One grep for every name, so the cost does not grow with the list. A tree too
// large to finish in time gives what was found so far.
function grep(dir, patterns, ignore_paths) {
  const found = spawnSync("grep", ["-rInE", "--exclude-dir=.git", "--exclude-dir=node_modules", ...patterns.flatMap((p) => ["-e", p]), "."], {
    cwd: dir,
    encoding: "utf8",
    timeout: 20000,
    // Byte matching takes about half the time of UTF-8 on a large tree.
    env: { ...process.env, LC_ALL: "C" },
    maxBuffer: 16e6,
  });
  // No grep, or no tree, is not the same as no hits.
  if (found.error?.code === "ENOENT") throw found.error;
  const hits = [];
  for (const line of (found.stdout ?? "").split("\n")) {
    const m = line.match(/^\.\/(.+?):(\d+):(.*)$/);
    if (m && m[3].length < MAX_LINE && !ignored(m[1], ignore_paths)) hits.push({ path: m[1], line: Number(m[2]), text: m[3] });
  }
  return hits;
}

const declarationPatterns = (alt) => [
  `^[[:space:]]*${MODIFIERS}${DECL}[[:space:]]+${alt}\\b`,
  `^[[:space:]]*${alt}[[:space:]]*(:[^=]*)?=[^=]`,
  `^[[:space:]]*${TYPED}${alt}[[:space:]]*\\(`,
  `^[[:space:]]*${alt}\\([^)]*\\)[[:space:]]*\\{`,
];
const toJs = (p) => new RegExp(p.replaceAll("[[:space:]&*]", "[\\s&*]").replaceAll("[[:space:]]", "\\s"));

// declares returns a test for "this line declares name".
function declares(name) {
  const patterns = declarationPatterns(name).map(toJs);
  return (text) => !STATEMENT.test(text) && patterns.some((p) => p.test(text));
}

const isShown = (shown, hit) => Boolean(shown.get(hit.path)?.has(hit.line));

// Shows the lines from each declaration on, where the signature and docs sit.
// shown maps a path to the lines the reader already has.
export function definitionsOf(dir, names, { hits = 2, lines = 10, ignore_paths = [], shown = new Map() } = {}) {
  const wanted = plainNames(names);
  if (!wanted.length) return [];
  const all = grep(dir, declarationPatterns(`(${wanted.join("|")})`), ignore_paths);
  const out = [];
  for (const name of wanted) {
    const isDeclaration = declares(name);
    const found = all.filter((h) => h.text.includes(name) && isDeclaration(h.text));
    if (found.length > MAX_DECLARED) continue;
    for (const hit of found.filter((h) => !isShown(shown, h)).slice(0, hits)) {
      const text = readFileAt(dir, hit.path);
      if (text != null) out.push(`### ${name}, declared in ${hit.path}\n${windowOf(textsOf(text), [hit.line], 0, lines)}`);
    }
  }
  return out;
}

// Shows where each name is called, so a claim about what callers do can be read
// off them. One call per file, tests last.
export function usesOf(dir, names, { hits = 3, around = 3, ignore_paths = [], shown = new Map() } = {}) {
  const wanted = plainNames(names);
  if (!wanted.length) return [];
  const all = grep(dir, [`(^|[^A-Za-z0-9_])(${wanted.join("|")})[[:space:]]*\\(`], ignore_paths);
  const out = [];
  for (const name of wanted) {
    const call = new RegExp(`(^|[^A-Za-z0-9_])${name}\\s*\\(`);
    const isDeclaration = declares(name);
    const perFile = new Map();
    for (const h of all) if (!perFile.has(h.path) && call.test(h.text) && !isDeclaration(h.text) && !isShown(shown, h)) perFile.set(h.path, h);
    const found = [...perFile.values()].sort((a, b) => TEST_PATH.test(a.path) - TEST_PATH.test(b.path));
    for (const hit of found.slice(0, hits)) {
      const text = readFileAt(dir, hit.path);
      if (text != null) out.push(`### ${name}, called in ${hit.path}\n${windowOf(textsOf(text), [hit.line], around)}`);
    }
  }
  return out;
}

const CALLED = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
const TYPE_NAME = /\b([A-Z][A-Za-z0-9_]*[a-z][A-Za-z0-9_]*)\b/g;
const DECLARED = [
  new RegExp(`\\b${DECL}\\s+([A-Za-z_][A-Za-z0-9_]*)`),
  toJs(`^[[:space:]]*${TYPED}([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*\\(`),
  /^\s*([A-Za-z_][A-Za-z0-9_]*)\([^)]*\)\s*\{/,
];

// namesIn reads a set of patches for the names worth looking up: used are the
// functions and types the added lines mention, changed are the functions the
// patch declares or edits. Git puts the enclosing function in the hunk header.
export function namesIn(patches, max = 80) {
  const used = new Set();
  const changed = new Set();
  for (const patch of patches) {
    for (const line of patch?.split("\n") ?? []) {
      const header = line.match(/^@@ [^@]* @@ ?(.*)$/);
      const text = header ? header[1] : /^[+-]/.test(line) ? line.slice(1) : null;
      if (text == null || text.length > MAX_LINE) continue;
      if (!STATEMENT.test(text)) {
        const name = DECLARED.map((p) => text.match(p)?.at(-1)).find(Boolean);
        if (name) changed.add(name);
      }
      if (!line.startsWith("+")) continue;
      for (const [, name] of text.matchAll(CALLED)) if (name.length > 2 && !STATEMENT.test(name)) used.add(name);
      for (const [, name] of text.matchAll(TYPE_NAME)) used.add(name);
    }
  }
  return { used: [...used].slice(0, max), changed: [...changed].slice(0, max) };
}

// filesNamedIn returns the code a person points at by path, with or without a
// line, so their evidence can be read instead of doubted.
export function filesNamedIn(dir, text, { max = 4, around = 60, max_chars = 8000 } = {}) {
  const out = new Map();
  for (const [, path, line] of text.matchAll(/(?<![A-Za-z0-9_@.\/-])([A-Za-z0-9_@.\/-]+\.[A-Za-z0-9]+)(?::(\d+))?/g)) {
    if (out.size >= max) break;
    const key = line ? `${path}:${line}` : path;
    if (out.has(key)) continue;
    const content = readFileAt(dir, path);
    if (content == null) continue;
    const texts = textsOf(content);
    const code = Number(line) <= texts.size ? windowOf(texts, [Number(line)], around) : windowOf(texts, [1], 0, texts.size);
    out.set(key, code.length > max_chars ? `${code.slice(0, max_chars)}\n... (truncated)` : code);
  }
  return out;
}
