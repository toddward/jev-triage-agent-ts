/** Starts the page and the check loop. */

import { join } from "node:path";
import { serve } from "@hono/node-server";
import { loadSettings } from "./config.ts";
import { Db } from "./db.ts";
import { openGmail } from "./gmail.ts";
import { SignIn, Tokens } from "./google_auth.ts";
import { JevClient } from "./jev.ts";
import { log } from "./log.ts";
import { Checker, createLock, type Deps } from "./poller.ts";
import { loadQuestions } from "./questions.ts";
import { Rechecker } from "./recheck.ts";
import { createApp } from "./web.ts";

const { env } = process;
const settings = loadSettings(env.CONFIG_PATH || "/app/config.toml", env);
const tokens = new Tokens(settings);
const deps: Deps = {
  settings,
  db: new Db(join(settings.dataDir, "triage.db")),
  jev: new JevClient(settings),
  openGmail: (account) => openGmail(settings.gmailMcpUrl, account, tokens),
  loadQs: () => loadQuestions(settings.questionsPath),
  now: () => new Date(),
  lock: createLock(), // one lock: a check and a re-check never run at once
};
const stop = new AbortController();
const checker = new Checker(deps);
const rechecker = new Rechecker(deps, stop.signal);
const app = createApp({ ...deps, checker, rechecker, signin: new SignIn(settings, env), tokens });

const server = serve({ fetch: app.fetch, port: Number(env.PORT || 8000), hostname: env.HOST || "127.0.0.1" }, ({ address, port }) => {
  log(`listening on ${address}:${port}`);
  void checker.runForever(stop.signal); // only once the port is ours: a second copy must not check mail
});

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.once(signal, () => {
    stop.abort();
    // Open requests finish first; a check can stop anywhere. setImmediate lets a cancelled re-check save its scores.
    server.close(() => setImmediate(() => process.exit(0)));
  });
}
