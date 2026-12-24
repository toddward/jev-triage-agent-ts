/** Gmail through Google's MCP server: the client, its results and its errors. */

import { setTimeout as sleep } from "node:timers/promises";
import {
  Client, InsufficientScopeError, SdkHttpError, StreamableHTTPClientTransport, UnauthorizedError, type CallToolResult,
} from "@modelcontextprotocol/client";
import { NeedsSignIn, type Tokens } from "./google_auth.ts";
import { log } from "./log.ts";
import type { Email, MessageRef, SearchPage } from "./models.ts";

/** A Gmail MCP call failed for a reason other than sign-in. */
export class GmailError extends Error {
  override name = "GmailError";
}

export interface Gmail extends AsyncDisposable {
  searchThreads(query: string, pageToken: string | null): Promise<SearchPage>;
  getMessage(messageId: string): Promise<Email>;
  getThreadMessages(threadId: string): Promise<MessageRef[]>;
}

export type OpenGmail = (account: string) => Promise<Gmail>;

export function translateError(e: unknown, account: string): Error {
  if (e instanceof NeedsSignIn || e instanceof GmailError) return e;
  if (e instanceof UnauthorizedError || e instanceof InsufficientScopeError
      || (e instanceof SdkHttpError && e.status === 401)) {
    return new NeedsSignIn(account);
  }
  return new GmailError(String(e), { cause: e });
}

export function toolJson(result: CallToolResult): any {
  const text = result.content.find((block) => block.type === "text")?.text;
  if (result.isError) throw new GmailError(text ?? "tool call failed without a message");
  const data = result.structuredContent ?? (text === undefined ? {} : JSON.parse(text)); // Gmail sends {} for zero results
  if (typeof data !== "object" || data === null || Array.isArray(data)) throw new GmailError("tool result isn't an object");
  return data;
}

// Fields can be missing when empty (the schemas say "if applicable"), so only ids, dates and counts are required.
function required(data: any, key: string): any {
  if (data[key] === undefined || data[key] === null) throw new GmailError(`Gmail left out ${key}`);
  return data[key];
}

export function parseRef(m: any): MessageRef {
  const date = new Date(required(m, "date"));
  if (Number.isNaN(date.getTime())) throw new GmailError("Gmail sent a bad date");
  return {
    id: required(m, "id"),
    threadId: required(m, "threadId"),
    sender: m.sender ?? "",
    date,
    labelIds: m.labelIds ?? [],
    subject: m.subject ?? "",
    snippet: m.snippet ?? "",
    // it lands in an href: no javascript: links
    viewUrl: typeof m.viewUrl === "string" && m.viewUrl.startsWith("https://") ? m.viewUrl : "",
  };
}

export function parseSearch(data: any): SearchPage {
  const threads = (data.threads ?? []).map((t: any) => ({
    id: required(t, "id"), messageCount: required(t, "messageCount"), messages: parseThread(t),
  }));
  return { threads, nextPageToken: data.nextPageToken || null };
}

export function parseThread(data: any): MessageRef[] {
  return required(data, "messages").map(parseRef);
}

export function parseMessage(data: any): Email {
  const { id, threadId, sender, date, subject } = parseRef(data);
  return {
    id, threadId, sender, date, subject,
    to: data.toRecipients ?? [],
    body: data.plaintextBody ?? "",
    // attachments[].filename is inferred from the tool schema: see docs/notes/mcp-smoke.md
    attachmentNames: (data.attachments ?? []).map((a: any) => a.filename).filter(Boolean),
  };
}

export async function openGmail(
  url: string, account: string, tokens: Pick<Tokens, "accessToken" | "forceRefresh">,
): Promise<Gmail> {
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    authProvider: { token: () => tokens.accessToken(account), onUnauthorized: () => tokens.forceRefresh(account) },
  });
  const client = new Client({ name: "email-triage", version: "0.1.0" }, {
    // No output-schema check: its errors quote values, and GmailError text is stored and shown on the page.
    jsonSchemaValidator: { getValidator: () => (data) => ({ valid: true, data: data as any, errorMessage: undefined }) },
  });
  try {
    await tokens.accessToken(account); // a missing sign-in fails before any request
    await client.connect(transport);
  } catch (e) {
    throw translateError(e, account);
  }

  async function call<T>(parse: (data: any) => T, name: string, args: Record<string, unknown>): Promise<T> {
    try {
      return parse(toolJson(await client.callTool({ name, arguments: args })));
    } catch (e) {
      throw translateError(e, account);
    }
  }

  return {
    searchThreads: (query, pageToken) => call(parseSearch, "search_threads", {
      query, pageSize: 50, view: "THREAD_VIEW_MINIMAL", ...(pageToken && { pageToken }),
    }),
    getMessage: (messageId) => call(parseMessage, "get_message", { messageId, messageFormat: "PLAIN_TEXT" }),
    getThreadMessages: (threadId) => call(parseThread, "get_thread", { threadId, messageFormat: "MINIMAL" }),
    async [Symbol.asyncDispose]() {
      try {
        // a server that never answers must not hold up every later check
        await Promise.race([transport.terminateSession(), sleep(2000, undefined, { ref: false })]);
      } catch (e) {
        log("closing the Gmail MCP connection failed", e);
      } finally {
        await client.close();
      }
    },
  };
}
