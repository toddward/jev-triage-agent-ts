import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { clientCredentials, loadSettings, MissingCredentials } from "../src/config.ts";
import { tempDir } from "./helpers.ts";

function config(t: TestContext, text: string): string {
  const path = join(tempDir(t), "config.toml");
  writeFileSync(path, text);
  return path;
}

const MINIMAL = '[accounts]\nnames = ["personal"]\n';

test("defaults", (t) => {
  assert.deepEqual(loadSettings(config(t, MINIMAL), {}), {
    accounts: ["personal"], people: [], checkIntervalSeconds: 300, publicBaseUrl: "http://localhost:8000", dataDir: "/data",
    questionsPath: "/app/tuning/questions.toml", skipBelow: 0.3, proceedAt: 0.7, yesAt: 0.5, maxAttempts: 3,
    bodyCharLimit: 50_000, jevModel: "jev-1.16.0", jevBaseUrl: "https://api.us.typesafe.ai",
    gmailMcpUrl: "https://gmailmcp.googleapis.com/mcp/v1self",
  });
});

test("reads config values", (t) => {
  const s = loadSettings(config(t, `[accounts]
names = ["personal", "family"]
[check]
interval_seconds = 60
[gate]
skip_below = 0.2
proceed_at = 0.8
[recheck]
yes_at = 0.6
[web]
public_base_url = "http://example.test:9000/"
`), {});
  assert.deepEqual([s.accounts, s.checkIntervalSeconds, s.skipBelow, s.proceedAt, s.yesAt, s.publicBaseUrl],
    [["personal", "family"], 60, 0.2, 0.8, 0.6, "http://example.test:9000"]);
});

test("dashboard people", (t) => {
  const people = (line: string) => loadSettings(config(t, `${MINIMAL}[dashboard]\n${line}\n`), {}).people;
  assert.deepEqual(people('people = ["Alex", "Sam"]'), ["Alex", "Sam"]);
  for (const bad of ['people = "Alex"', 'people = [""]', "people = [1]"]) assert.throws(() => people(bad), /people/);
});

test("environment overrides the paths and the public address", (t) => {
  const env = { DATA_DIR: "/d", QUESTIONS_PATH: "/q.toml", PUBLIC_BASE_URL: "http://10.0.0.5:8001/" };
  const s = loadSettings(config(t, MINIMAL), env);
  assert.deepEqual([s.dataDir, s.questionsPath, s.publicBaseUrl], ["/d", "/q.toml", "http://10.0.0.5:8001"]);
});

test("a wrong type stops the start", (t) => {
  // an interval that isn't a number would make the check loop run without a pause
  assert.throws(() => loadSettings(config(t, `${MINIMAL}[check]\ninterval_seconds = "5m"\n`), {}), /interval_seconds/);
  assert.throws(() => loadSettings(config(t, "[accounts]\n"), {}), /names/);
});

test("client credentials are per account", () => {
  const env = { GOOGLE_CLIENT_ID_PERSONAL: "id", GOOGLE_CLIENT_SECRET_PERSONAL: "sec" };
  assert.deepEqual(clientCredentials("personal", env), { client_id: "id", client_secret: "sec" });
  assert.throws(() => clientCredentials("family", env), MissingCredentials);
});
