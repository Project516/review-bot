// Facts a review can check instead of guessing: the repo around the diff, and
// CI state. Anything not gathered here the model must skip or mark as
// unverified. Nothing here may be specific to one repository or language.
import { ignored } from "./diff.js";

// Lists what else lives beside a file the PR adds, which has no earlier version
// to show. Only names are fetched: one cheap call per folder.
export async function siblingsOf(api, repo, ref, files, { ignore_paths = [], max_names = 60 } = {}) {
  const dirs = new Set();
  for (const f of files) {
    const path = f.filename;
    if (ignored(path, ignore_paths)) continue;
    const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    dirs.add(dir);
  }
  const out = new Map();
  for (const dir of dirs) {
    const list = await readDirAtRef(api, repo, ref, dir);
    out.set(dir, list ? [...list].sort().slice(0, max_names) : null);
  }
  return out;
}

async function readDirAtRef(api, repo, ref, dir) {
  const path = dir ? `${dir}/` : "";
  const url = `/repos/${repo}/contents/${encodePath(path)}?ref=${encodeURIComponent(ref)}`;
  try {
    const res = await api.get(url);
    return Array.isArray(res) ? res.map((e) => e.name) : null;
  } catch {
    return null;
  }
}

// Keeps the slashes: percent-encoding them turns one path into a name that does
// not exist.
const encodePath = (p) => p.split("/").map(encodeURIComponent).join("/");

// CI state at the head commit, so a claim about a broken build can be checked
// against the run.
export function checksBrief(checks) {
  const { runs, more } = checks ?? {};
  if (!runs?.length) return null;
  const lines = runs.map((r) => `- ${r.name}: ${r.conclusion ?? r.status}`);
  if (more) lines.push(`- and ${more} more`);
  return lines.join("\n");
}

// The title and description are already in the prompt, so they are not repeated.
export function prFacts({ files, baseRef }) {
  const lines = [];
  if (baseRef) lines.push(`base branch: ${baseRef}`);
  lines.push(`files changed: ${files.length}`);
  return lines.join("\n");
}

// Code around a change gets the larger share of the budget. Folder listings fill
// the rest, and checks and the description are set aside first.
const CODE_SHARE = 0.7;
const PER_FILE_CHARS = 12000;
// Room for the heading and fence around one file's code.
const HEADING_CHARS = 250;

// Gaps are named so a model that finds nothing wrong stops rather than inventing
// a problem.
//
// context maps a changed file to its code at head (see headContext), or null
// when unreadable; it is null as a whole when the repo could not be read.
//
// max_chars caps the block: a big PR would otherwise exceed every pinned model's
// context and fail with 400 on each. Anything the cap cuts is named in the gaps
// line, so a cut file never reads as a clean one.
// declarations and uses are blocks from lookup.js: what the diff relies on, and
// who calls what it changes.
export function renderFacts({ context, siblings, declarations = [], uses = [], checks, pr, max_chars = 15000 }) {
  const held = (checks ? checks.length : 0) + (pr ? pr.length : 0) + 400;
  const codeBudget = Math.max(0, Math.floor((max_chars - held) * CODE_SHARE));
  const readable = [...(context ?? [])].filter(([, text]) => text);
  const perFile = Math.max(400, Math.min(PER_FILE_CHARS, Math.floor(codeBudget / Math.max(1, readable.length)) - HEADING_CHARS));

  const parts = [];
  const cut = [];
  const partial = [];
  let spent = 0;
  for (const [path, text] of readable) {
    const block = `### code around the changes in ${path}, at the head commit\n\`\`\`\n${truncate(text, perFile)}\n\`\`\``;
    if (spent + block.length > codeBudget) {
      cut.push(path);
      continue;
    }
    if (text.length > perFile) partial.push(path);
    parts.push(block);
    spent += block.length;
  }
  let cutBlocks = 0;
  for (const block of [...declarations, ...uses]) {
    if (spent + block.length > max_chars - held) {
      cutBlocks++;
      continue;
    }
    parts.push(block);
    spent += block.length;
  }
  const cutDirs = [];
  for (const [dir, names] of siblings ?? []) {
    if (names == null) continue;
    if (!names.length) continue;
    const block = `### what else is in ${dir || "the repository root"} on the base branch\n${names.map((n) => `- ${n}`).join("\n")}`;
    if (spent + block.length > max_chars - held) {
      cutDirs.push(dir);
      continue;
    }
    parts.push(block);
    spent += block.length;
  }
  if (checks) parts.push(`### checks at the head commit\n${checks}`);
  if (pr) parts.push(`### about this pull request\n${pr}`);
  if (!parts.length) return "";

  const unreadable = [...(context?.keys() ?? [])].filter((p) => context.get(p) === null);
  const missingDir = [...(siblings?.keys() ?? [])].filter((d) => siblings.get(d) == null);
  const gaps = [
    cutBlocks ? `${cutBlocks} declarations or callers were left out for length` : null,
    "the rest of the repository is not shown: a function, class or setting that the diff uses and whose declaration is not shown here is unknown to you, so do not describe it",
    "a file this pull request adds is shown whole in the diff, so for those you get the names of what is beside them instead",
    context == null ? "the files around the changes could not be read at all" : null,
    unreadable.length ? `no surrounding code available for: ${unreadable.join(", ")}` : null,
    missingDir.length ? `could not list: ${missingDir.map((d) => d || "the root").join(", ")}` : null,
    partial.length ? `only part of the surrounding code is shown for: ${partial.join(", ")}` : null,
    cut.length ? `left out of this review to keep the prompt within what the model can hold: ${cut.join(", ")}` : null,
    cutDirs.length ? `folders left out for the same reason: ${cutDirs.map((d) => d || "the root").join(", ")}` : null,
    "nothing here is the result of running the code, so behaviour claims still need to be reasoned about",
  ].filter(Boolean);
  return `## Facts gathered for this review\n\n${parts.join("\n\n")}\n\nWhat was not available: ${gaps.join("; ")}.`;
}

const truncate = (s, n) => (s.length > n ? `${s.slice(0, n)}\n... (truncated)` : s);
