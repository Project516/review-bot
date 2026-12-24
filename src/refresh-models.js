// Weekly refresh of the model pins: ranks the OpenRouter free models and opens
// an auto-merging PR that rewrites the models list in reviewbot.json. It never
// pushes to master. It names no repo, owner or author, and reads only public
// model ids from the catalog.
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { loadConfig } from "./config.js";
import { fetchCatalog, rank, RUNNERS_KEY, planPins, compare, renderReport, renderPins, settings, carryOverNotes, withNotes } from "./models.js";
import { fetchAAIntelligence, orModelIdToAaSlug } from "./aa.js";

const CONFIG_PATH = new URL("../reviewbot.json", import.meta.url);
const BRANCH = "models/weekly-pins";
// The squash merge commit takes the PR title, so both share it.
const TITLE = "chore: refresh model pins";

const log = (m) => console.log(`[models] ${m}`);
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();

function writePins(desired, ranked) {
  const text = readFileSync(CONFIG_PATH, "utf8");
  const body = renderPins(text, desired);
  const extras = ranked.slice(desired.length).map((r) => r.id);
  const updated = extras.length ? withRunnersUp(body, extras) : dropRunnersUp(body);
  if (updated === text) {
    log("pins already current, no edit needed");
    return false;
  }
  writeFileSync(CONFIG_PATH, updated);
  log(`pins written: ${desired.join(", ")}`);
  if (extras.length) log(`runners-up recorded: ${extras.length}`);
  return true;
}

// The ranked models that miss the pins are recorded in the config, so a review
// run has fallbacks beyond the router without fetching the catalog.
export { RUNNERS_KEY };

// An empty list drops the key so a stale list cannot outlive its ranking.
export function withRunnersUp(text, extras) {
  const config = JSON.parse(text);
  if (!extras.length) delete config[RUNNERS_KEY];
  else config[RUNNERS_KEY] = extras;
  return `${JSON.stringify(config, null, 2)}\n`;
}

export function dropRunnersUp(text) {
  if (!(RUNNERS_KEY in JSON.parse(text))) return text;
  return withRunnersUp(text, []);
}

// Branches fresh off master so last week's commit is never carried over.
// The author is a domain address: GitHub links a users.noreply.github.com
// address to the account behind it.
function resetToMaster() {
  git("config", "user.name", "review-bot");
  git("config", "user.email", "review-bot@project516.dev");
  git("checkout", "-B", BRANCH, "origin/master");
}

// The commit names no account or repo, and the author is the bot's own identity.
function commitAndPush({ current, desired, change }) {
  git("add", "reviewbot.json");

  const gone = change.gone.map((g) => ` \`${g.id}\``).join("");
  git(
    "commit",
    "-m",
    TITLE,
    "-m",
    `Ranked the free models by the intelligence score OpenRouter publishes and kept the top ${desired.length}.${gone ? ` Left the free list:${gone}` : ""}\n\nOpened by the weekly refresh.`,
  );
  git("push", "--force", "origin", `${BRANCH}:${BRANCH}`);
  log(`pushed ${BRANCH}: ${current.join(", ") || "none"} -> ${desired.join(", ")}`);
}

async function main() {
  const dryRun = process.argv.includes("--dry-run") || process.env.DRY_RUN === "1";
  // Reset before loading the config so the pins are planned from the tree the
  // commit uses. A dry run leaves git alone.
  if (!dryRun) resetToMaster();
  const cfg = loadConfig();
  const current = Array.isArray(cfg.models) ? cfg.models : [];
  const { pin } = settings(cfg);
  const currentRunners = Array.isArray(cfg[RUNNERS_KEY]) ? cfg[RUNNERS_KEY] : [];

  const catalog = await fetchCatalog({ log });

  // If AA_API_KEY is set, fetch AA intelligence scores and enrich catalog models
  // so that models lacking an OpenRouter score can still be ranked.
  if (process.env.AA_API_KEY) {
    try {
      const aaScores = await fetchAAIntelligence({ key: process.env.AA_API_KEY, log });
      if (aaScores) {
        applyAAIntelligence(catalog, aaScores);
      }
    } catch (e) {
      log(`AA intelligence fetch failed, continuing with OpenRouter scores only: ${e.message}`);
    }
  }

  const { ranked, rejected, free } = rank(catalog, cfg);
  const change = compare(current, ranked, rejected, cfg);
  const desired = planPins(ranked, cfg);
  const desiredRunners = ranked.slice(pin).map((r) => r.id);
  // A reshuffle of the runners-up alone is still a change.
  const runnersChanged = desiredRunners.join() !== currentRunners.join();

  log(`free models: ${free}, rankable: ${ranked.length}, pinning ${pin}`);
  for (const r of ranked) log(`  ${String(r.held ? "held" : r.intelligence).padStart(5)}  ${r.id}  ctx ${r.context}`);
  for (const g of change.gone) log(`  GONE: ${g.id} (${g.reason})`);
  for (const o of change.outranked) log(`  out of the pins this week: ${o.id} (${o.reason})`);

  const body = renderReport({ ranked, rejected, change, cfg, free });
  if (!change.changed && !runnersChanged) {
    log("this week's ranking matches the pins and the runners-up, nothing to open");
    if (!dryRun) saveReport(body);
    return;
  }
  if (!desired.length) {
    log("nothing on the free list qualifies this week, leaving the pins alone");
    saveReport(body);
    return;
  }

  if (dryRun) {
    console.log(`\n--- would pin ---\n${desired.join("\n")}\n`);
    console.log(body);
    return;
  }

  writePins(desired, ranked);
  saveReport(body);
  commitAndPush({ current, desired, change });
  const url = await openPullRequest(body);
  if (url) log(`PR: ${url}`);
}

// Writes the ranking to the workflow summary even in a week with no PR.
function saveReport(body) {
  const step = process.env.GITHUB_STEP_SUMMARY;
  if (!step) return;
  try {
    writeFileSync(step, body, { flag: "a" });
    log("ranking written to the step summary");
  } catch (e) {
    log(`step summary unavailable: ${e.message}`);
  }
}

// The PATCH replaces the whole body, so carryOverNotes keeps a human's part.
async function openPullRequest(body) {
  const [owner, repo] = (process.env.GITHUB_REPOSITORY ?? "/").split("/");
  if (!process.env.GITHUB_TOKEN) throw new Error("GITHUB_TOKEN is needed to open the refresh PR");

  // Update last week's open PR instead of stacking a second.
  const existing = await api("GET", `/repos/${owner}/${repo}/pulls?state=open&head=${owner}:${BRANCH}`);
  if (existing.length) {
    const previous = (await api("GET", `/repos/${owner}/${repo}/pulls/${existing[0].number}`))?.body ?? "";
    const carried = carryOverNotes(previous);
    await api("PATCH", `/repos/${owner}/${repo}/pulls/${existing[0].number}`, { title: TITLE, body: withNotes(body, carried) });
    log(`updated open PR #${existing[0].number}${carried ? " (kept your notes)" : ""}`);
    await armAutoMerge(existing[0].node_id);
    return existing[0].html_url;
  }
  const pr = await api("POST", `/repos/${owner}/${repo}/pulls`, { title: TITLE, body, head: BRANCH, base: "master" });
  log(`opened PR #${pr.number}`);
  await armAutoMerge(pr.node_id);
  return pr.html_url;
}

async function armAutoMerge(pullRequestId) {
  await api("POST", "/graphql", {
    query: "mutation($id: ID!) { enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: SQUASH }) { clientMutationId } }",
    variables: { id: pullRequestId },
  });
  log("auto-merge armed");
}

async function api(method, path, body) {
  const res = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
      "user-agent": "review-bot-model-refresh",
      "x-github-api-version": "2022-11-28",
    },
    body: body ? JSON.stringify(body) : undefined,
    // A stalled request would hang the job until the workflow timeout.
    signal: AbortSignal.timeout(30000),
  });
  const data = await res.json();
  if (!res.ok || data.errors?.length) throw new Error(`GitHub ${method} ${path} -> ${res.status}: ${JSON.stringify(data).slice(0, 400)}`);
  return data;
}

// Entry point only, so tests can import the helpers without running the job.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((e) => {
    console.error(`[models] ${e?.stack ?? e}`);
    process.exit(1);
  });
}
