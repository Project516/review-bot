// Repo rules a machine can check. Run by `pnpm test` and the Test workflow.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const files = execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" }).split("\n").filter(Boolean)
  .filter((f) => lstatSync(join(root, f), { throwIfNoEntry: false })?.isFile());
const read = (f) => readFileSync(join(root, f), "utf8");
const problems = [];
const fail = (where, msg) => problems.push(`${where}: ${msg}`);

const TEXT = /\.(js|json|md|ya?ml|sh|toml)$/;
// The dash stripper and its fixtures hold dashes on purpose.
const DASH_OK = new Set(["src/style.js", "test/style.test.js"]);
const DASH = /[\u2013\u2014]/;
const EMOJI = /\p{Emoji_Presentation}|\uFE0F/u;
const HISTORY = /used to be|was changed to|before this change/i;
const CODE = /\.(js|ya?ml|sh)$/;

for (const f of files.filter((f) => TEXT.test(f))) {
  read(f).split("\n").forEach((line, i) => {
    const at = `${f}:${i + 1}`;
    if (!DASH_OK.has(f) && DASH.test(line)) fail(at, "em or en dash");
    if (EMOJI.test(line)) fail(at, "emoji");
    if (CODE.test(f) && f !== "scripts/lint.js" && HISTORY.test(line)) fail(at, "history phrase; describe the current behavior");
  });
}

for (const f of files.filter((f) => f.endsWith(".md"))) {
  for (const [, target] of read(f).replace(/```[\s\S]*?```/g, "").matchAll(/\]\(([^)\s]+)\)/g)) {
    if (/^([a-z]+:|#)/i.test(target)) continue;
    const path = target.split("#")[0];
    if (!existsSync(join(root, dirname(f), path))) fail(f, `broken link ${target}`);
  }
}

for (const f of files.filter((f) => /^src\/[^/]+\.js$/.test(f))) {
  if (!read(f).startsWith("//")) fail(f, "open with a comment saying what the file is for");
}

const pkg = JSON.parse(read("package.json"));
if (Object.keys(pkg.dependencies ?? {}).length) fail("package.json", "no runtime dependencies");

// The public Actions log must never name a reviewed repo.
for (const f of files.filter((f) => f.startsWith(".github/workflows/"))) {
  if (read(f).includes("client_payload.repo")) fail(f, "use client_payload.ref, not client_payload.repo");
}

// Branch protection waits on these job ids; renaming one blocks every PR.
const REQUIRED_JOBS = { ".github/workflows/test.yml": ["test"] };
for (const [f, jobs] of Object.entries(REQUIRED_JOBS)) {
  const text = existsSync(join(root, f)) ? read(f) : "";
  for (const job of jobs) {
    if (!new RegExp(`^jobs:[\\s\\S]*^  ${job}:`, "m").test(text)) fail(f, `required job "${job}" is missing`);
  }
}

if (problems.length) {
  console.error(problems.join("\n"));
  process.exit(1);
}
