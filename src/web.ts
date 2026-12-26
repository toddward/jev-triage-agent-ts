/** The page and its endpoints. */

import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { boardPage, boardQuery } from "./board.ts";
import { MissingCredentials, type Settings } from "./config.ts";
import type { Db } from "./db.ts";
import { toEvent } from "./events.ts";
import * as gate from "./gate.ts";
import { SignInError, type SignIn, type Tokens } from "./google_auth.ts";
import { buildInput, JevError, type JevClient } from "./jev.ts";
import { log } from "./log.ts";
import { ACTIONS, CATEGORIES, iso, NONE_FITS, type Mark } from "./models.ts";
import type { Checker } from "./poller.ts";
import { QuestionsError, type QuestionSet } from "./questions.ts";
import { truthFor, view, type Rechecker } from "./recheck.ts";
import { indexPage, recheckPage } from "./views.ts";

export type Parts = {
  settings: Settings;
  db: Db;
  checker: Pick<Checker, "checkAll">;
  rechecker: Pick<Rechecker, "run" | "running">;
  signin: Pick<SignIn, "start" | "finish">;
  tokens: Pick<Tokens, "hasToken">;
  jev: Pick<JevClient, "classify">;
  loadQs: () => QuestionSet;
  now: () => Date;
};

const keep = (c: Context) => new URL(c.req.url).search;
const back = (c: Context) => c.redirect(`/${keep(c)}`, 303);

/** The form's text fields; an uploaded file counts as missing. */
async function textFields(c: Context): Promise<Record<string, string | undefined>> {
  const fields: Record<string, string> = {};
  for (const [name, value] of Object.entries(await c.req.parseBody())) if (typeof value === "string") fields[name] = value;
  return fields;
}

export function createApp({ settings, db, checker, rechecker, signin, tokens, jev, loadQs, now }: Parts): Hono {
  const inBackground = (work: Promise<unknown>) => void work.catch((e) => log("background task failed", e));

  function questions(): QuestionSet {
    try {
      return loadQs();
    } catch (e) {
      if (e instanceof QuestionsError) throw new HTTPException(400, { message: `questions.toml: ${e.message}` });
      throw e;
    }
  }

  const app = new Hono();
  const hostname = new URL(settings.publicBaseUrl).hostname;

  // The page has no login, so other sites must not reach it through the browser (DNS rebinding, cross-site POST).
  app.use(async (c, next) => {
    if (new URL(c.req.url).hostname !== hostname) return c.text("Invalid host header", 400);
    const origin = c.req.header("origin");
    if (c.req.method === "POST" && origin !== undefined && origin !== settings.publicBaseUrl) return c.body(null, 403);
    await next();
  });

  app.get("/", (c) => {
    const mailbox = c.req.query("mailbox") || null;
    const category = c.req.query("category") || null;
    const verdict = c.req.query("verdict") || null;
    const [latest, previous] = db.latestRechecks(2);
    return c.html(indexPage({
      rows: db.listRows(mailbox, category).map((row) => ({
        row,
        verdict: row.answers && gate.verdict(row.answers, settings.skipBelow, settings.proceedAt),
        confidence: row.answers && gate.confidence(row.answers),
      })).filter((r) => verdict === null || r.verdict === verdict),
      accounts: settings.accounts.map((name) => {
        const state = db.accountState(name);
        return { name, state, connect: state.needsSignin || !tokens.hasToken(name) };
      }),
      latest, previous, recheckRunning: rechecker.running, keep: keep(c), yesAt: settings.yesAt,
      mailboxes: [...settings.accounts, "test"], mailbox, category, verdict,
    }));
  });

  app.post("/poll", (c) => {
    inBackground(checker.checkAll());
    return back(c);
  });

  app.post("/test", async (c) => {
    const { sender, subject, body } = await textFields(c);
    if (!sender || !subject || !body) return c.text("sender, subject and body are required", 422);
    const qs = questions();
    const when = now();
    const id = db.saveTestMessage(sender, subject, when);
    const { text, wasCut } = buildInput(
      { id, threadId: id, sender, to: [], date: when, subject, body, attachmentNames: [] }, settings.bodyCharLimit);
    try {
      const result = await jev.classify(text, qs);
      const event = toEvent(db.messageItem(id, "test"), result.answers, settings);
      db.recordTriage(id, result, qs.version, body.length, wasCut, event);
    } catch (e) {
      if (!(e instanceof JevError)) throw e;
      db.recordFailure(id, String(e));
    }
    return back(c);
  });

  app.post("/marks/:id", async (c) => {
    const id = c.req.param("id");
    if (!db.messageExists(id)) return c.notFound();
    const { kind, worth, category = "", action = "", note = "" } = await textFields(c);
    let mark: Mark;
    if (kind === "right") {
      mark = { kind, worth: null, category: null, action: null, note };
    } else if (kind === "wrong" && (worth === "yes" || worth === "no")
        && [...CATEGORIES, NONE_FITS].includes(category) && ACTIONS.includes(action)) {
      mark = { kind, worth: worth === "yes", category, action, note };
    } else {
      return c.text("invalid mark", 400);
    }
    db.addMark(id, mark, now());
    return back(c);
  });

  app.post("/recheck", (c) => {
    if (!rechecker.running) {
      questions();
      inBackground(rechecker.run()); // sets `running` before it returns, so a double click starts one run
    }
    return back(c);
  });

  app.get("/recheck/:id{[0-9]+}", (c) => {
    const run = db.getRecheck(Number(c.req.param("id")));
    if (!run) return c.notFound();
    return c.html(recheckPage(run, db.recheckDisagreements(run.id).map((d) => ({
      d, answers: view(d.new, settings.yesAt), truth: truthFor(d.mark, d.original, settings.yesAt),
    }))));
  });

  const board = (c: Context, cleared: Record<string, string> = {}) =>
    c.redirect(`/dashboard${boardQuery({ source: c.req.query("source") ?? null, as: c.req.query("as") ?? null, ...cleared })}`, 303);

  app.get("/dashboard", (c) => {
    const { people } = settings;
    const source = c.req.query("source") || null;
    const as = people.find((name) => name === c.req.query("as")) ?? people[0] ?? null;
    const open = db.openEvents();
    // the chosen source stays listed after its last card is cleared
    const sources = [...new Set([...open.map((card) => card.source), ...(source ? [source] : [])])].sort();
    const last = db.getEvent(Number(c.req.query("cleared")));
    const cleared = last?.clearedAt && iso(last.clearedAt) === c.req.query("at") ? last : null;
    return c.html(boardPage({
      cards: open.filter((card) => source === null || card.source === source), sources, source, people, as, cleared,
    }));
  });

  app.post("/dashboard/:id{[0-9]+}/clear", async (c) => {
    const id = Number(c.req.param("id"));
    if (!db.getEvent(id)) return c.notFound();
    const { state, by } = await textFields(c);
    if (state !== "done" && state !== "dismissed") return c.text("invalid state", 400);
    const { people } = settings;
    if (people.length && !people.includes(by ?? "")) return c.text("unknown name", 400);
    const when = now();
    return db.clearEvent(id, state, people.length ? by! : null, when)
      ? board(c, { cleared: String(id), at: iso(when) }) : board(c); // someone cleared it first
  });

  app.post("/dashboard/:id{[0-9]+}/undo", async (c) => {
    const id = Number(c.req.param("id"));
    if (!db.getEvent(id)) return c.notFound();
    db.undoClear(id, (await textFields(c)).at ?? "");
    return board(c);
  });

  app.get("/signin/:account", (c) => {
    const account = c.req.param("account");
    if (!settings.accounts.includes(account)) return c.notFound();
    try {
      return c.redirect(signin.start(account), 307);
    } catch (e) {
      if (!(e instanceof MissingCredentials)) throw e;
      const name = account.toUpperCase();
      return c.text(`Set GOOGLE_CLIENT_ID_${name} and GOOGLE_CLIENT_SECRET_${name}`, 400);
    }
  });

  app.get("/oauth/callback", async (c) => {
    try {
      db.clearAccountSignin(await signin.finish(c.req.url));
    } catch (e) {
      if (e instanceof SignInError) return c.text(e.message, 400);
      throw e;
    }
    return c.redirect("/", 303);
  });

  return app;
}
