/** Google sign-in (OAuth web flow) and access tokens from the stored token files. Tokens are never logged. */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { clientCredentials, type Env, type Settings } from "./config.ts";

export const GMAIL_READONLY = "https://www.googleapis.com/auth/gmail.readonly";
const AUTH_URI = "https://accounts.google.com/o/oauth2/auth";
const TOKEN_URI = "https://oauth2.googleapis.com/token";
const REFRESH_EARLY_MS = 225_000;

/** The account has no usable token file, or Google refused to refresh its token. */
export class NeedsSignIn extends Error {
  override name = "NeedsSignIn";
}

/** The OAuth callback could not be completed. */
export class SignInError extends Error {
  override name = "SignInError";
}

/** The token file. Same format as Python's google-auth, so sign-ins made there keep working. */
type Credentials = {
  token: string;
  refresh_token: string;
  client_id: string;
  client_secret: string;
  expiry: string;
};

export function tokenPath(settings: Settings, account: string): string {
  return join(settings.dataDir, "tokens", `${account}.json`);
}

/** Write with mode 0600 via a new unique temp file and rename, so a crash or a concurrent write never
 * leaves a half-written token file. */
export function writePrivate(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

async function requestToken(params: Record<string, string>): Promise<{ status: number; data: any }> {
  const response = await fetch(TOKEN_URI, {
    method: "POST", body: new URLSearchParams(params), signal: AbortSignal.timeout(120_000),
  });
  return { status: response.status, data: (await response.json().catch(() => null)) ?? {} };
}

const expiryOf = (data: any) => new Date(Date.now() + (data.expires_in ?? 0) * 1000).toISOString();

export class SignIn {
  #settings: Settings;
  #env: Env;
  // shortcut: a Connect click that never comes back leaves its verifier here until restart; fine for one user.
  #verifiers = new Map<string, string>();

  constructor(settings: Settings, env: Env) {
    this.#settings = settings;
    this.#env = env;
  }

  get #redirectUri(): string {
    return `${this.#settings.publicBaseUrl}/oauth/callback`;
  }

  start(account: string): string {
    const { client_id } = clientCredentials(account, this.#env);
    const state = `${account}:${randomBytes(16).toString("base64url")}`;
    const verifier = randomBytes(32).toString("base64url");
    this.#verifiers.set(state, verifier);
    return `${AUTH_URI}?${new URLSearchParams({
      response_type: "code",
      client_id,
      redirect_uri: this.#redirectUri,
      scope: GMAIL_READONLY,
      state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      access_type: "offline", // with consent: a web client gets no refresh token without them
      prompt: "consent",
    })}`;
  }

  /** Exchanges the callback's code, writes the token file and returns the account. */
  async finish(callbackUrl: string): Promise<string> {
    const query = new URL(callbackUrl).searchParams;
    const state = query.get("state") ?? "";
    const verifier = this.#verifiers.get(state);
    this.#verifiers.delete(state);
    if (!verifier) throw new SignInError("unknown or expired sign-in state");
    const code = query.get("code");
    if (query.has("error") || !code) throw new SignInError(`Google sign-in failed: ${query.get("error") ?? "no code"}`);

    const account = state.split(":", 1)[0]!;
    const client = clientCredentials(account, this.#env);
    const { data } = await requestToken({
      ...client, grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: this.#redirectUri,
    });
    if (!data.access_token) throw new SignInError(`Google sign-in failed: ${data.error ?? "no access token"}`);
    writePrivate(tokenPath(this.#settings, account), JSON.stringify({
      token: data.access_token, refresh_token: data.refresh_token, ...client, token_uri: TOKEN_URI,
      scopes: [GMAIL_READONLY], expiry: expiryOf(data),
    }));
    return account;
  }
}

export class Tokens {
  #settings: Settings;

  constructor(settings: Settings) {
    this.#settings = settings;
  }

  hasToken(account: string): boolean {
    return existsSync(tokenPath(this.#settings, account));
  }

  async accessToken(account: string): Promise<string> {
    const creds = this.#load(account);
    // a missing or bad expiry is NaN, which also refreshes
    const fresh = creds.token && Date.parse(creds.expiry) - Date.now() > REFRESH_EARLY_MS;
    return fresh ? creds.token : this.#refresh(account, creds);
  }

  /** Google may reject a token that still looks valid here (revoked, clock skew). */
  async forceRefresh(account: string): Promise<void> {
    await this.#refresh(account, this.#load(account));
  }

  #load(account: string): Credentials {
    let creds: Credentials | null;
    try {
      creds = JSON.parse(readFileSync(tokenPath(this.#settings, account), "utf8"));
    } catch (e) {
      if (e instanceof SyntaxError || (e as NodeJS.ErrnoException).code === "ENOENT") throw new NeedsSignIn(account);
      throw e;
    }
    if (!creds?.refresh_token || !creds.client_id || !creds.client_secret) throw new NeedsSignIn(account);
    return creds;
  }

  async #refresh(account: string, creds: Credentials): Promise<string> {
    const { refresh_token, client_id, client_secret } = creds;
    const { status, data } = await requestToken({
      grant_type: "refresh_token", refresh_token, client_id, client_secret,
    });
    if (!data.access_token) {
      const temporary = status >= 500 || status === 408 || status === 429
        || ["internal_failure", "server_error", "temporarily_unavailable"].includes(data.error);
      // a temporary token-server error: the next check retries
      if (temporary) throw new Error(`Google token refresh failed: ${data.error ?? `HTTP ${status}`}`);
      throw new NeedsSignIn(account);
    }
    writePrivate(tokenPath(this.#settings, account), JSON.stringify({
      ...creds, token: data.access_token, refresh_token: data.refresh_token ?? refresh_token, expiry: expiryOf(data),
    }));
    return data.access_token;
  }
}
