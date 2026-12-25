/** Starts a second copy of the app with made-up events: its own port and database, no mail accounts, no keys. */

import { join } from "node:path";
import { Db } from "../src/db.ts";
import { demoEvents } from "./events.ts";

const { env } = process;
const host = env.HOST || "127.0.0.1";
if (host === "0.0.0.0" || host === "::") {
  console.error("Set HOST to the address people will open, such as this machine's network address.");
  process.exit(1);
}
const here = import.meta.dirname;
env.HOST = host;
env.PORT ||= "8001";
env.PUBLIC_BASE_URL = `http://${host === "127.0.0.1" ? "localhost" : host}:${env.PORT}`;
env.CONFIG_PATH = join(here, "config.toml");
env.QUESTIONS_PATH = join(here, "../tuning/questions.toml");
env.DATA_DIR = join(here, "data");
delete env.TYPESAFE_API_KEY; // "Try a sample" must not let the network spend it

const db = new Db(join(env.DATA_DIR, "triage.db"));
for (const event of demoEvents(new Date())) db.saveEvent(event); // after the first start, all repeats
db.conn.close();

console.log(`Demo dashboard: ${env.PUBLIC_BASE_URL}/dashboard`);
await import("../src/main.ts");
