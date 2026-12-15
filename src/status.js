// The review-bot commit status on the head a review runs on: pending while it
// runs, success once the review is posted or not needed, failure when the run
// dies. Run as a script, this is the review workflow's failure step, which for
// a reply job leaves a note in the thread instead.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig, requireEnv, readJob } from "./config.js";
import { decide } from "./policy.js";
import { client, installationToken } from "./github.js";
import { redactor } from "./log.js";
import { failedReplyBody } from "./reply.js";

export const CONTEXT = "review-bot";
// pull_requests lets the failure step find the head when none was recorded.
const PERMISSIONS = { statuses: "write", pull_requests: "read" };

// The failure step runs in another process, so the head a run marked pending
// is left in a file for it.
const shaFile = () => (process.env.RUNNER_TEMP ? join(process.env.RUNNER_TEMP, "review-bot-sha") : null);

const runUrl = () => {
  const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: id } = process.env;
  return server && repo && id ? `${server}/${repo}/actions/runs/${id}` : undefined;
};

// statuses returns set(sha, state, description). It never throws: an install
// that has not granted Commit statuses still gets its review, so the status
// gets its own token, fetched on first use.
export function statuses({ getApi, repo, log }) {
  let api;
  return async (sha, state, description) => {
    try {
      // A failed token request is dropped, so the next call asks again.
      api ??= getApi().catch((e) => {
        api = null;
        throw e;
      });
      // Recorded first: a run whose pending post failed still names its head.
      if (state === "pending") recordSha(sha);
      await (await api).post(`/repos/${repo}/statuses/${sha}`, { state, context: CONTEXT, description: description.slice(0, 140), target_url: runUrl() });
      log(`status ${state}: ${description}`);
    } catch (e) {
      log(`status ${state} not set: ${e.message}`);
    }
  };
}

function recordSha(sha) {
  const file = shaFile();
  if (file) writeFileSync(file, sha);
}

function recordedSha() {
  const file = shaFile();
  try {
    return file ? readFileSync(file, "utf8").trim() || null : null;
  } catch {
    return null;
  }
}

// markFailed turns a pending or missing status red. A run that already set
// success, then crashed in follow-up work, keeps its success: the review is up.
// A status that cannot be read is marked red, since a pending one never clears.
export async function markFailed({ api, repo, sha, set, log }) {
  let current;
  try {
    const combined = await api.get(`/repos/${repo}/commits/${sha}/status`);
    current = combined.statuses?.find((s) => s.context === CONTEXT);
  } catch (e) {
    log(`status unreadable, marking failed anyway: ${e.message}`);
  }
  if (current && current.state !== "pending") return false;
  await set(sha, "failure", "Review failed, see the run");
  return true;
}

// statusApi is the client statuses() is given, on a token of its own.
export const statusApi = (appId, privateKey, installation) => async () => client(await installationToken(appId, privateKey, installation, PERMISSIONS));

let scrub = String;

async function main() {
  const job = readJob();
  const r = redactor(job);
  scrub = r.scrub;
  const decision = decide(job, loadConfig());
  if (!decision.review) return;
  if (decision.reply) {
    // Reply jobs on different threads share a head, so one status would let
    // a later success hide a failure. The note goes on the thread itself.
    const api = client(await installationToken(requireEnv("APP_ID"), requireEnv("APP_PRIVATE_KEY"), job.installation, { pull_requests: "write" }));
    await api.post(`/repos/${job.repo}/pulls/${job.pr}/comments/${job.thread}/replies`, { body: failedReplyBody(runUrl()) });
    r.log("reply run failed, note left on the thread");
    return;
  }

  const api = await statusApi(requireEnv("APP_ID"), requireEnv("APP_PRIVATE_KEY"), job.installation)();
  const set = statuses({ getApi: async () => api, repo: job.repo, log: r.log });
  // Nothing recorded means the run died before it marked a head, so the PR's
  // current head is the best guess.
  const sha = recordedSha() ?? (await api.get(`/repos/${job.repo}/pulls/${job.pr}`).catch((e) => {
    throw new Error(`no head to mark failed: ${e.message}`);
  })).head.sha;
  if (!(await markFailed({ api, repo: job.repo, sha, set, log: r.log }))) r.log("status already final, leaving it");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((e) => {
    console.error(scrub(e?.stack ?? e));
    process.exit(1);
  });
}
