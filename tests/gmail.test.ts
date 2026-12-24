import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { GmailError, openGmail, parseMessage, parseRef, parseSearch, parseThread, toolJson } from "../src/gmail.ts";
import { NeedsSignIn } from "../src/google_auth.ts";
import { captureLog, fixture } from "./helpers.ts";

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] });

test("search fixture", () => {
  const { threads: [a, b], nextPageToken } = parseSearch(fixture("search_threads.json"));
  assert.equal(nextPageToken, "page-token-2");
  const m = a!.messages[0]!;
  assert.deepEqual([m.id, m.threadId, m.sender, m.date],
    ["msg-a1", "thread-a", "dana.rivera@example.com", new Date("2026-12-19T15:42:10Z")]);
  assert.ok(m.labelIds.includes("INBOX") && m.subject);
  assert.ok(a!.messages[1]!.labelIds.includes("SENT"));
  assert.deepEqual([b!.messageCount, b!.messages.length], [7, 5]);
});

test("an empty search", () => {
  assert.deepEqual(parseSearch({}), { threads: [], nextPageToken: null });
  assert.equal(parseSearch({ nextPageToken: "" }).nextPageToken, null); // "" would make the checker loop
});

test("only https links are kept", () => {
  const m = fixture("search_threads.json").threads[0].messages[0];
  assert.equal(parseRef(m).viewUrl, "https://mail.google.com/mail/u/0/#all/msg-a1");
  for (const viewUrl of ["javascript:alert(1)", null, undefined]) assert.equal(parseRef({ ...m, viewUrl }).viewUrl, "");
});

test("ids, dates and counts are required", () => {
  const [t] = fixture("search_threads.json").threads;
  for (const key of ["id", "threadId", "date"]) {
    assert.throws(() => parseRef({ ...t.messages[0], [key]: undefined }), new RegExp(`left out ${key}`));
  }
  for (const key of ["id", "messageCount", "messages"]) {
    assert.throws(() => parseSearch({ threads: [{ ...t, [key]: undefined }] }), new RegExp(`left out ${key}`));
  }
});

test("thread fixture", () => {
  const refs = parseThread(fixture("get_thread.json"));
  assert.deepEqual(refs.map((r) => r.id), [1, 2, 3, 4, 5, 6, 7].map((i) => `msg-b${i}`));
  assert.deepEqual(refs[2]!.labelIds, ["SENT"]);
});

test("message fixture", () => {
  const data = fixture("get_message.json");
  assert.deepEqual(parseMessage(data), {
    id: "msg-a1", threadId: "thread-a", sender: "dana.rivera@example.com", to: ["sam.lee@example.com"],
    date: new Date("2026-12-19T15:42:10Z"), subject: "Planning call next week", body: data.plaintextBody,
    attachmentNames: ["agenda.pdf", "venue-map.png"],
  });
  const { plaintextBody, attachments, ...bare } = data;
  assert.deepEqual([parseMessage(bare).body, parseMessage(bare).attachmentNames], ["", []]);
  assert.deepEqual(parseMessage({ ...bare, attachments: [{ mimeType: "image/png" }] }).attachmentNames, []);
});

test("tool results", () => {
  assert.deepEqual(toolJson(text('{"threads": []}')), { threads: [] });
  assert.deepEqual(toolJson({ content: [], structuredContent: {} }), {});
  assert.deepEqual(toolJson({ content: [], structuredContent: { a: 1 } }), { a: 1 });
  assert.deepEqual(toolJson({ content: [] }), {});
  assert.throws(() => toolJson(text("[]")), GmailError);
  assert.throws(() => toolJson({ ...text("nope"), isError: true }), { name: "GmailError", message: "nope" });
  assert.throws(() => toolJson({ content: [], isError: true }), GmailError);
});

type Reply = number | { result: unknown };

/** A small MCP server: replies to each tools/call with the next of `replies`; a number is an HTTP status. */
async function mcpServer(
  t: TestContext, replies: Reply[], accepts = (_token: string | undefined) => true,
  onDelete: (res: ServerResponse) => void = (res) => { res.writeHead(200).end(); },
) {
  const calls: unknown[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (!accepts(req.headers.authorization)) return void res.writeHead(401).end();
    if (req.method === "DELETE") return onDelete(res);
    if (req.method !== "POST") return void res.writeHead(405).end();
    const { id, method, params } = JSON.parse(body);
    if (id === undefined) return void res.writeHead(202).end();
    let reply: Reply;
    if (method === "initialize") {
      reply = { result: {
        protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" },
      } };
    } else if (method === "tools/call") {
      calls.push([params.name, params.arguments]);
      reply = replies.shift()!;
    } else {
      reply = 400;
    }
    if (typeof reply === "number") return void res.writeHead(reply).end();
    res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s1" }).end(JSON.stringify({ jsonrpc: "2.0", id, ...reply }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, calls };
}

const tokens = { accessToken: async () => "token", forceRefresh: async () => {} };

test("calls the three tools and translates their errors", async (t) => {
  const message = fixture("get_message.json");
  const { url, calls } = await mcpServer(t, [
    { result: { content: [], structuredContent: fixture("search_threads.json") } },
    { result: text(JSON.stringify(fixture("get_thread.json"))) },
    { result: text(JSON.stringify(message)) },
    { result: text("not json") },
    { result: { ...text("quota exceeded"), isError: true } },
    { result: text(JSON.stringify({ ...message, date: "yesterday" })) },
    500,
    { result: { content: [], structuredContent: {} } },
  ]);
  await using g = await openGmail(url, "personal", tokens);
  assert.equal((await g.searchThreads("in:inbox", null)).threads.length, 2);
  assert.equal((await g.getThreadMessages("thread-b")).length, 7);
  assert.equal((await g.getMessage("msg-a1")).id, "msg-a1");
  await assert.rejects(g.searchThreads("in:inbox", "page-token-2"), { name: "GmailError", message: /SyntaxError/ });
  await assert.rejects(g.searchThreads("in:inbox", null), { name: "GmailError", message: "quota exceeded" });
  await assert.rejects(g.getMessage("msg-a1"), { name: "GmailError", message: "Gmail sent a bad date" });
  await assert.rejects(g.getMessage("msg-a1"), GmailError);
  assert.deepEqual((await g.searchThreads("in:inbox", null)).threads, []); // still open after a server error

  const search = { query: "in:inbox", pageSize: 50, view: "THREAD_VIEW_MINIMAL" };
  assert.deepEqual(calls.slice(0, 4), [
    ["search_threads", search],
    ["get_thread", { threadId: "thread-b", messageFormat: "MINIMAL" }],
    ["get_message", { messageId: "msg-a1", messageFormat: "PLAIN_TEXT" }],
    ["search_threads", { ...search, pageToken: "page-token-2" }],
  ]);
});

test("a rejected token is refreshed once and the call repeated", async (t) => {
  let token = "stale";
  let refreshes = 0;
  const { url } = await mcpServer(t, [{ result: { content: [], structuredContent: {} } }], (sent) => sent === "Bearer good");
  await using g = await openGmail(url, "personal", {
    accessToken: async () => token,
    forceRefresh: async () => { refreshes += 1; token = "good"; },
  });
  assert.deepEqual((await g.searchThreads("in:inbox", null)).threads, []);
  assert.equal(refreshes, 1);
});

test("needs a sign-in without a usable token", async (t) => {
  captureLog(t);
  let accepted = true;
  const { url } = await mcpServer(t, [], () => accepted);
  const lost = new NeedsSignIn("personal");
  const noToken = { ...tokens, accessToken: async () => { throw lost; } };
  await assert.rejects(openGmail(url, "personal", noToken), (e) => e === lost);

  let refused = false;
  await using g = await openGmail(url, "personal", { ...tokens, forceRefresh: async () => { if (refused) throw lost; } });
  accepted = false;
  await assert.rejects(g.getMessage("m1"), NeedsSignIn); // still rejected after the refresh
  refused = true;
  await assert.rejects(g.getMessage("m1"), (e) => e === lost); // the refresh itself is refused
  await assert.rejects(openGmail(url, "personal", tokens), NeedsSignIn);
});

test("closing survives a server that fails or never answers", async (t) => {
  captureLog(t);
  for (const onDelete of [(res: ServerResponse) => void res.writeHead(500).end(), () => {}]) {
    const { url } = await mcpServer(t, [], undefined, onDelete);
    await (await openGmail(url, "personal", tokens))[Symbol.asyncDispose]();
  }
});

test("an unreachable server is a GmailError", async () => {
  await assert.rejects(openGmail("http://127.0.0.1:1/mcp", "personal", tokens), GmailError);
});
