// Loads reviewbot.json and the REVIEWBOT_POLICY secret into one config, and the
// job the Worker dispatched.
import { readFileSync } from "node:fs";

// Who the bot works for lives in the REVIEWBOT_POLICY secret, not in this public
// repo. Without it the lists are empty and nothing is reviewed.
const IDENTITY = { owner: "", allowed_repo_owners: [], allowed_authors: [] };

export function loadConfig(path = new URL("../reviewbot.json", import.meta.url), env = process.env) {
  const file = JSON.parse(readFileSync(path, "utf8"));
  const policy = env.REVIEWBOT_POLICY ? JSON.parse(env.REVIEWBOT_POLICY) : {};
  return { ...IDENTITY, ...file, ...policy };
}

export function requireEnv(name) {
  const v = process.env[name];
  if (!v) throw new Error(`missing env ${name}`);
  return v;
}

// readJob takes EVENT_JSON when set, for a run by hand, and otherwise the
// repository_dispatch payload from the file Actions writes to GITHUB_EVENT_PATH.
// By hand, with APP_ID, APP_PRIVATE_KEY and OPENROUTER_API_KEY in .env:
//   EVENT_JSON='{"event":"pull_request","action":"opened","repo":"you/x","pr":1,"installation":123,"author":"you","sender":"you","draft":false,"ref":"local"}' \
//   REVIEWBOT_POLICY='{"owner":"you","allowed_repo_owners":["you"],"allowed_authors":["you"]}' node --env-file=.env src/review.js
export function readJob() {
  if (process.env.EVENT_JSON) return JSON.parse(process.env.EVENT_JSON);
  return JSON.parse(readFileSync(requireEnv("GITHUB_EVENT_PATH"), "utf8")).client_payload;
}
