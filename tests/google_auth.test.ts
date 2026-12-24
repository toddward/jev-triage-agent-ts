import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { dirname } from "node:path";
import { test, type TestContext } from "node:test";
import type { Settings } from "../src/config.ts";
import { GMAIL_READONLY, NeedsSignIn, SignIn, SignInError, tokenPath, Tokens, writePrivate } from "../src/google_auth.ts";
import { HOUR, settings, tempDir } from "./helpers.ts";

const ENV = { GOOGLE_CLIENT_ID_PERSONAL: "cid", GOOGLE_CLIENT_SECRET_PERSONAL: "sec" };
const CALLBACK = "http://localhost:8000/oauth/callback";

const temp = (t: TestContext) => settings({ dataDir: tempDir(t) });
const needsSignIn = (e: unknown) => e instanceof NeedsSignIn && e.message === "personal";
const read = (path: string) => JSON.parse(fs.readFileSync(path, "utf8"));
const mode = (path: string) => fs.statSync(path).mode & 0o777;

/** The token file for 'personal', as Python's google-auth writes it, expiring `hours` from now. */
function writeToken(s: Settings, hours = 1): string {
  const path = tokenPath(s, "personal");
  fs.mkdirSync(dirname(path), { recursive: true });
  const expiry = new Date(Date.now() + hours * HOUR).toISOString().replace("Z", "123Z");
  fs.writeFileSync(path, JSON.stringify({
    token: "old", refresh_token: "r", token_uri: "https://oauth2.googleapis.com/token", client_id: "cid",
    client_secret: "sec", scopes: [GMAIL_READONLY], universe_domain: "googleapis.com", account: "", expiry,
  }));
  return path;
}

/** Answers Google's token endpoint with this, and records what was sent. */
function google(t: TestContext, body: unknown, status = 200): Record<string, string>[] {
  const sent: Record<string, string>[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://oauth2.googleapis.com/token");
    sent.push(Object.fromEntries(init.body as URLSearchParams));
    return typeof body === "string" ? new Response(body, { status }) : Response.json(body, { status });
  });
  return sent;
}

test("start asks for offline read-only access", (t) => {
  const url = new URL(new SignIn(temp(t), ENV).start("personal"));
  const { state, code_challenge, ...rest } = Object.fromEntries(url.searchParams);
  assert.equal(url.origin + url.pathname, "https://accounts.google.com/o/oauth2/auth");
  assert.deepEqual(rest, {
    response_type: "code", client_id: "cid", redirect_uri: CALLBACK, scope: GMAIL_READONLY,
    code_challenge_method: "S256", access_type: "offline", prompt: "consent",
  });
  assert.match(state!, /^personal:.{22}$/);
  assert.equal(code_challenge!.length, 43);
});

test("finish exchanges the code and writes the token file", async (t) => {
  const s = temp(t);
  const sent = google(t, { access_token: "new", refresh_token: "r2", expires_in: 3600 });
  const signin = new SignIn(s, ENV);
  const query = new URL(signin.start("personal")).searchParams;
  const callback = `${CALLBACK}?code=x&state=${query.get("state")}`;
  assert.equal(await signin.finish(callback), "personal");

  const { code_verifier, ...rest } = sent[0]!;
  assert.deepEqual(rest, {
    client_id: "cid", client_secret: "sec", grant_type: "authorization_code", code: "x", redirect_uri: CALLBACK,
  });
  assert.equal(createHash("sha256").update(code_verifier!).digest("base64url"), query.get("code_challenge"));
  const path = tokenPath(s, "personal");
  assert.equal(mode(path), 0o600);
  assert.equal(read(path).refresh_token, "r2");
  assert.equal(await new Tokens(s).accessToken("personal"), "new");
  await assert.rejects(signin.finish(callback), SignInError); // a state works once
});

test("finish rejects an unknown state, denied consent and a refused code", async (t) => {
  const s = temp(t);
  google(t, { error: "invalid_grant" }, 400);
  const signin = new SignIn(s, ENV);
  const state = () => new URL(signin.start("personal")).searchParams.get("state");
  await assert.rejects(signin.finish(`${CALLBACK}?code=x&state=personal:nope`), SignInError);
  await assert.rejects(signin.finish(`${CALLBACK}?error=access_denied&state=${state()}`), /access_denied/);
  await assert.rejects(signin.finish(`${CALLBACK}?code=x&state=${state()}`), /invalid_grant/);
  assert.equal(new Tokens(s).hasToken("personal"), false);
});

test("a missing, corrupt or incomplete token file needs a sign-in", async (t) => {
  const s = temp(t);
  await assert.rejects(new Tokens(s).accessToken("personal"), needsSignIn);
  const path = writeToken(s);
  for (const text of ["{not json", "{}", "null"]) {
    fs.writeFileSync(path, text);
    await assert.rejects(new Tokens(s).accessToken("personal"), needsSignIn);
  }
});

test("a valid token is used without a refresh", async (t) => {
  const s = temp(t);
  const sent = google(t, {});
  writeToken(s);
  assert.equal(new Tokens(s).hasToken("personal"), true);
  assert.equal(await new Tokens(s).accessToken("personal"), "old");
  assert.equal(sent.length, 0);
});

test("an expired token is refreshed and saved", async (t) => {
  const s = temp(t);
  const sent = google(t, { access_token: "new", expires_in: 3600 });
  const path = writeToken(s, -1);
  fs.chmodSync(path, 0o644);
  assert.equal(await new Tokens(s).accessToken("personal"), "new");
  assert.equal(await new Tokens(s).accessToken("personal"), "new");
  assert.deepEqual(sent, [{ grant_type: "refresh_token", refresh_token: "r", client_id: "cid", client_secret: "sec" }]);
  assert.deepEqual([read(path).token, read(path).refresh_token, mode(path)], ["new", "r", 0o600]);
});

test("forceRefresh refreshes a token that still looks valid", async (t) => {
  const s = temp(t);
  google(t, { access_token: "new", expires_in: 3600 });
  writeToken(s);
  await new Tokens(s).forceRefresh("personal");
  assert.equal(await new Tokens(s).accessToken("personal"), "new");
});

test("a refused refresh needs a sign-in", async (t) => {
  const s = temp(t);
  google(t, { error: "invalid_grant" }, 400);
  writeToken(s, -1);
  await assert.rejects(new Tokens(s).accessToken("personal"), needsSignIn);
  await assert.rejects(new Tokens(s).forceRefresh("personal"), needsSignIn);
});

test("a temporary refresh error is not a sign-in problem", async (t) => {
  const s = temp(t);
  writeToken(s, -1);
  for (const [body, status] of [["<html>", 503], [{ error: "server_error" }, 400], [{}, 429]] as const) {
    google(t, body, status);
    await assert.rejects(new Tokens(s).accessToken("personal"), (e) => !(e instanceof NeedsSignIn));
    t.mock.restoreAll();
  }
});

test("a failed write leaves no temp file and keeps the old one", (t) => {
  const path = `${tempDir(t)}/tokens/personal.json`;
  fs.mkdirSync(path, { recursive: true }); // renaming a file onto a directory fails
  assert.throws(() => writePrivate(path, "{}"));
  assert.deepEqual(fs.readdirSync(dirname(path)), ["personal.json"]);
});
