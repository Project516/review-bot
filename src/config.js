// Loads reviewbot.json and the REVIEWBOT_POLICY secret into one config.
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
