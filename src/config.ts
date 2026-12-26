import { readFileSync } from "node:fs";
import { parse } from "smol-toml";

/** No Google client ID or secret in the environment for this account. */
export class MissingCredentials extends Error {
  override name = "MissingCredentials";
}

export type Env = Record<string, string | undefined>;

const DEFAULTS = {
  checkIntervalSeconds: 300,
  publicBaseUrl: "http://localhost:8000",
  dataDir: "/data",
  questionsPath: "/app/tuning/questions.toml",
  skipBelow: 0.3,
  proceedAt: 0.7,
  yesAt: 0.5,
  maxAttempts: 3,
  bodyCharLimit: 50_000,
  jevModel: "jev-1.16.0",
  jevBaseUrl: "https://api.us.typesafe.ai",
  gmailMcpUrl: "https://gmailmcp.googleapis.com/mcp/v1self",
};

export type Settings = typeof DEFAULTS & { accounts: string[]; people: string[] };

// Settings field <- (config.toml table, key)
const CONFIG_KEYS = [
  ["checkIntervalSeconds", "check", "interval_seconds"],
  ["skipBelow", "gate", "skip_below"],
  ["proceedAt", "gate", "proceed_at"],
  ["yesAt", "recheck", "yes_at"],
  ["publicBaseUrl", "web", "public_base_url"],
] as const;

export function loadSettings(path: string, env: Env): Settings {
  const cfg = parse(readFileSync(path, "utf8")) as Record<string, Record<string, unknown> | undefined>;
  const accounts = cfg.accounts?.names;
  if (!Array.isArray(accounts) || !accounts.every((a) => typeof a === "string")) {
    throw new Error(`${path}: [accounts] names must be a list of strings`);
  }
  const people = cfg.dashboard?.people ?? [];
  if (!Array.isArray(people) || !people.every((p) => typeof p === "string" && p !== "")) {
    throw new Error(`${path}: [dashboard] people must be a list of names`);
  }
  const values: Record<string, unknown> = {};
  for (const [field, table, key] of CONFIG_KEYS) {
    const value = cfg[table]?.[key];
    if (value === undefined) continue;
    if (typeof value !== typeof DEFAULTS[field]) {
      throw new Error(`${path}: [${table}] ${key} must be a ${typeof DEFAULTS[field]}`);
    }
    values[field] = value;
  }
  const settings: Settings = { ...DEFAULTS, ...values, accounts, people };
  settings.publicBaseUrl = (env.PUBLIC_BASE_URL || settings.publicBaseUrl).replace(/\/+$/, "");
  settings.dataDir = env.DATA_DIR || settings.dataDir;
  settings.questionsPath = env.QUESTIONS_PATH || settings.questionsPath;
  return settings;
}

export function clientCredentials(account: string, env: Env): { client_id: string; client_secret: string } {
  const client_id = env[`GOOGLE_CLIENT_ID_${account.toUpperCase()}`];
  const client_secret = env[`GOOGLE_CLIENT_SECRET_${account.toUpperCase()}`];
  if (!client_id || !client_secret) throw new MissingCredentials(account);
  return { client_id, client_secret };
}
