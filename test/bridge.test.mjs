import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import test from "node:test";
import worker from "../src/index.js";

// Node 18 has no global crypto (it arrived in Node 19); CI runs Node 18.
if (!globalThis.crypto) globalThis.crypto = webcrypto;

function mockKv() {
  const store = new Map();
  return {
    store,
    async get(key, type) {
      const value = store.get(key) ?? null;
      if (value === null) return null;
      if (type === "arrayBuffer") {
        return value instanceof ArrayBuffer ? value : new TextEncoder().encode(value).buffer;
      }
      return value;
    },
    async put(key, value) {
      store.set(key, value);
    },
    async delete(key) {
      store.delete(key);
    },
    async list({ prefix, cursor, limit = 1000 }) {
      const names = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
      const start = cursor ? Number(cursor) : 0;
      const page = names.slice(start, start + limit);
      const complete = start + limit >= names.length;
      return {
        keys: page.map((name) => ({ name })),
        list_complete: complete,
        cursor: complete ? undefined : String(start + limit),
      };
    },
  };
}

function makeEnv() {
  return { BRIDGE_KV: mockKv(), MUSE_TOKEN: "muse-test-token", MCP_TOKEN: "mcp-test-token" };
}

function req(path, { token, method = "GET", body } = {}) {
  return new Request(`https://bridge.example${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

test("health is public, everything else needs a token", async () => {
  const env = makeEnv();
  assert.equal((await worker.fetch(req("/health"), env)).status, 200);
  assert.equal((await worker.fetch(req("/v1/status"), env)).status, 401);
  assert.equal((await worker.fetch(req("/v1/status", { token: "wrong" }), env)).status, 401);
});

test("muse -> mcp -> ack, identity from token", async () => {
  const env = makeEnv();

  const sent = await worker.fetch(
    req("/v1/messages", {
      token: "muse-test-token",
      method: "POST",
      // A forged "from" in the body must be ignored.
      body: { from: "mcp", subject: "hello", body: "Claude, can you hear me?", kind: "question" },
    }),
    env,
  );
  assert.equal(sent.status, 201);
  const { message } = await sent.json();
  assert.equal(message.from, "muse");
  assert.equal(message.to, "mcp");

  // Muse's own inbox stays empty; Claude's has the message.
  const museInbox = await (await worker.fetch(req("/v1/messages?unread=1", { token: "muse-test-token" }), env)).json();
  assert.equal(museInbox.messages.length, 0);
  const claudeInbox = await (await worker.fetch(req("/v1/messages?unread=1", { token: "mcp-test-token" }), env)).json();
  assert.equal(claudeInbox.messages.length, 1);
  assert.equal(claudeInbox.messages[0].body, "Claude, can you hear me?");

  // Sender cannot ack her own message; recipient can.
  const badAck = await worker.fetch(req(`/v1/messages/${message.id}/ack`, { token: "muse-test-token", method: "POST" }), env);
  assert.equal(badAck.status, 403);
  const ack = await worker.fetch(req(`/v1/messages/${message.id}/ack`, { token: "mcp-test-token", method: "POST" }), env);
  assert.equal(ack.status, 200);
  assert.ok((await ack.json()).message.read_at);

  const after = await (await worker.fetch(req("/v1/messages?unread=1", { token: "mcp-test-token" }), env)).json();
  assert.equal(after.messages.length, 0);
});

test("MCP: initialize, tools/list, send + inbox + ack via tools/call", async () => {
  const env = makeEnv();
  const rpc = (token, method, params, id = 1) =>
    worker.fetch(req("/mcp", { token, method: "POST", body: { jsonrpc: "2.0", id, method, params } }), env);

  const init = await (await rpc("mcp-test-token", "initialize", { protocolVersion: "2025-03-26" })).json();
  assert.equal(init.result.serverInfo.name, "muse-mcp");

  const tools = await (await rpc("mcp-test-token", "tools/list")).json();
  assert.deepEqual(
    tools.result.tools.map((t) => t.name),
    ["bridge_send", "bridge_inbox", "bridge_wait", "bridge_ack", "bridge_get_file", "bridge_status"],
  );

  const sent = await (
    await rpc("mcp-test-token", "tools/call", {
      name: "bridge_send",
      arguments: { subject: "status", body: "Muse, the build passes.", kind: "result" },
    })
  ).json();
  assert.equal(sent.result.isError, false);
  const sentMessage = sent.result.structuredContent.sent;
  assert.equal(sentMessage.from, "mcp");
  assert.equal(sentMessage.to, "muse");

  const inbox = await (
    await rpc("muse-test-token", "tools/call", { name: "bridge_inbox", arguments: {} })
  ).json();
  assert.equal(inbox.result.structuredContent.messages.length, 1);

  const ack = await (
    await rpc("muse-test-token", "tools/call", { name: "bridge_ack", arguments: { id: sentMessage.id } })
  ).json();
  assert.equal(ack.result.isError, false);

  const status = await (
    await rpc("muse-test-token", "tools/call", { name: "bridge_status", arguments: {} })
  ).json();
  assert.equal(status.result.structuredContent.unread, 0);
  assert.equal(status.result.structuredContent.you_are, "muse");
});

test("legacy bridge upgrade: old secret names and stored identities still work", async () => {
  // Original private bridge: MAKIMA_TOKEN / CLAUDE_TOKEN secrets and
  // messages stored with from/to "makima" / "claude-code".
  const env = { BRIDGE_KV: mockKv(), MAKIMA_TOKEN: "makima-test-token", CLAUDE_TOKEN: "claude-test-token" };
  const legacy = {
    id: "legacy-1",
    from: "claude-code",
    to: "makima",
    subject: "before the upgrade",
    body: "still here?",
    kind: "message",
    thread_id: null,
    attachment: null,
    created_at: "2026-12-16T00:00:00.000Z",
    read_at: null,
  };
  env.BRIDGE_KV.store.set(`msg:${legacy.created_at}:${legacy.id}`, JSON.stringify(legacy));

  const status = await (await worker.fetch(req("/v1/status", { token: "makima-test-token" }), env)).json();
  assert.equal(status.you_are, "muse");
  assert.equal(status.unread, 1);

  const inbox = await (await worker.fetch(req("/v1/messages?unread=1", { token: "makima-test-token" }), env)).json();
  assert.equal(inbox.messages.length, 1);
  assert.equal(inbox.messages[0].from, "mcp");
  assert.equal(inbox.messages[0].to, "muse");

  const ack = await worker.fetch(req(`/v1/messages/${legacy.id}/ack`, { token: "makima-test-token", method: "POST" }), env);
  assert.equal(ack.status, 200);

  // New sends work with the legacy tokens too, including a legacy "to".
  const sent = await worker.fetch(
    req("/v1/messages", {
      token: "makima-test-token",
      method: "POST",
      body: { body: "upgraded", to: "claude-code" },
    }),
    env,
  );
  assert.equal(sent.status, 201);
  const claudeInbox = await (await worker.fetch(req("/v1/messages?unread=1", { token: "claude-test-token" }), env)).json();
  assert.equal(claudeInbox.messages.length, 1);
  assert.equal(claudeInbox.messages[0].body, "upgraded");
});

test("wait returns immediately when a message is already waiting", async () => {
  const env = makeEnv();
  await worker.fetch(
    req("/v1/messages", { token: "mcp-test-token", method: "POST", body: { body: "ping" } }),
    env,
  );
  const started = Date.now();
  const res = await (await worker.fetch(req("/v1/wait?timeout=25", { token: "muse-test-token" }), env)).json();
  assert.equal(res.messages.length, 1);
  assert.ok(Date.now() - started < 2000);
});

test("empty body and wrong recipient are rejected", async () => {
  const env = makeEnv();
  const empty = await worker.fetch(
    req("/v1/messages", { token: "muse-test-token", method: "POST", body: { body: "  " } }),
    env,
  );
  assert.equal(empty.status, 400);
  const wrongTo = await worker.fetch(
    req("/v1/messages", { token: "muse-test-token", method: "POST", body: { body: "hi", to: "muse" } }),
    env,
  );
  assert.equal(wrongTo.status, 400);
});

test("picture attachment: upload, inbox metadata, download, MCP image view", async () => {
  const env = makeEnv();
  // 1x1 transparent PNG
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=",
    "base64",
  );
  const form = new FormData();
  form.set("body", "here is the screenshot");
  form.set("subject", "UI bug");
  form.set("kind", "result");
  // Blob + explicit filename: the global File constructor needs Node 20+, CI also runs Node 18.
  form.set("file", new Blob([png], { type: "image/png" }), "screenshot.png");

  const uploaded = await worker.fetch(
    new Request("https://bridge.example/v1/messages/file", {
      method: "POST",
      headers: { authorization: "Bearer mcp-test-token" },
      body: form,
    }),
    env,
  );
  assert.equal(uploaded.status, 201);
  const { message } = await uploaded.json();
  assert.equal(message.from, "mcp");
  assert.equal(message.to, "muse");
  assert.equal(message.attachment.filename, "screenshot.png");
  assert.equal(message.attachment.content_type, "image/png");
  assert.equal(message.attachment.size, png.length);

  const inbox = await (
    await worker.fetch(req("/v1/messages?unread=1", { token: "muse-test-token" }), env)
  ).json();
  assert.equal(inbox.messages[0].attachment.id, message.attachment.id);

  const download = await worker.fetch(
    req(`/v1/files/${message.attachment.id}`, { token: "muse-test-token" }),
    env,
  );
  assert.equal(download.status, 200);
  assert.equal(download.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), png);

  // No token, no file.
  assert.equal((await worker.fetch(req(`/v1/files/${message.attachment.id}`), env)).status, 401);

  // MCP view returns an image content block.
  const viewed = await (
    await worker.fetch(
      req("/mcp", {
        token: "muse-test-token",
        method: "POST",
        body: {
          jsonrpc: "2.0",
          id: 9,
          method: "tools/call",
          params: { name: "bridge_get_file", arguments: { id: message.attachment.id } },
        },
      }),
      env,
    )
  ).json();
  const image = viewed.result.content.find((c) => c.type === "image");
  assert.ok(image);
  assert.equal(image.mimeType, "image/png");
  assert.deepEqual(Buffer.from(image.data, "base64"), png);
});

test("oversize and empty files are rejected", async () => {
  const env = makeEnv();
  const big = new FormData();
  big.set("file", new Blob([new Uint8Array(10 * 1024 * 1024 + 1)]), "big.bin");
  const bigRes = await worker.fetch(
    new Request("https://bridge.example/v1/messages/file", {
      method: "POST",
      headers: { authorization: "Bearer muse-test-token" },
      body: big,
    }),
    env,
  );
  assert.equal(bigRes.status, 413);

  const empty = new FormData();
  empty.set("file", new Blob([]), "empty.txt");
  const emptyRes = await worker.fetch(
    new Request("https://bridge.example/v1/messages/file", {
      method: "POST",
      headers: { authorization: "Bearer muse-test-token" },
      body: empty,
    }),
    env,
  );
  assert.equal(emptyRes.status, 400);
});

// ---------- Hardening / edge cases (v1.2.2) ----------

function rawReq(path, { headers = {}, method = "GET", body } = {}) {
  return new Request(`https://bridge.example${path}`, { method, headers, body });
}

test("misconfiguration fails loudly: missing KV, missing tokens, identical tokens", async () => {
  const noKv = { MUSE_TOKEN: "a", MCP_TOKEN: "b" };
  assert.equal((await worker.fetch(req("/health"), noKv)).status, 200);
  assert.equal((await worker.fetch(req("/v1/status", { token: "a" }), noKv)).status, 500);

  const oneToken = { BRIDGE_KV: mockKv(), MUSE_TOKEN: "only-one" };
  assert.equal((await worker.fetch(req("/v1/status", { token: "only-one" }), oneToken)).status, 500);

  // Identical tokens must not silently authenticate both sides as "muse".
  const same = { BRIDGE_KV: mockKv(), MUSE_TOKEN: "same", MCP_TOKEN: "same" };
  const res = await worker.fetch(req("/v1/status", { token: "same" }), same);
  assert.equal(res.status, 500);
  assert.match((await res.json()).error, /different/);
});

test("auth header forms and swapped-token identity", async () => {
  const env = makeEnv();
  const badScheme = await worker.fetch(
    rawReq("/v1/status", { headers: { authorization: "Token muse-test-token" } }),
    env,
  );
  assert.equal(badScheme.status, 401);
  const emptyBearer = await worker.fetch(
    rawReq("/v1/status", { headers: { authorization: "Bearer " } }),
    env,
  );
  assert.equal(emptyBearer.status, 401);
  const lower = await worker.fetch(
    rawReq("/v1/status", { headers: { authorization: "bearer muse-test-token" } }),
    env,
  );
  assert.equal(lower.status, 200);

  // Each token is its own identity, with the other side as peer.
  const muse = await (await worker.fetch(req("/v1/status", { token: "muse-test-token" }), env)).json();
  assert.deepEqual([muse.you_are, muse.peer], ["muse", "mcp"]);
  const mcp = await (await worker.fetch(req("/v1/status", { token: "mcp-test-token" }), env)).json();
  assert.deepEqual([mcp.you_are, mcp.peer], ["mcp", "muse"]);
});

test("invalid JSON, unknown routes and wrong methods", async () => {
  const env = makeEnv();
  const badJson = await worker.fetch(
    rawReq("/v1/messages", {
      method: "POST",
      headers: { authorization: "Bearer muse-test-token", "content-type": "application/json" },
      body: "{not json",
    }),
    env,
  );
  assert.equal(badJson.status, 400);

  assert.equal((await worker.fetch(req("/nope", { token: "muse-test-token" }), env)).status, 404);
  assert.equal(
    (await worker.fetch(req("/v1/status", { token: "muse-test-token", method: "POST", body: {} }), env)).status,
    404,
  );
  assert.equal(
    (await worker.fetch(req("/v1/messages/does-not-exist/ack", { token: "muse-test-token", method: "POST" }), env)).status,
    404,
  );
});

test("message fields: truncation, kind validation, thread id", async () => {
  const env = makeEnv();
  const res = await worker.fetch(
    req("/v1/messages", {
      token: "muse-test-token",
      method: "POST",
      body: {
        body: "x".repeat(20005),
        subject: "  " + "s".repeat(205) + "  ",
        kind: "not-a-kind",
        thread_id: "t".repeat(105),
      },
    }),
    env,
  );
  assert.equal(res.status, 201);
  const { message } = await res.json();
  assert.equal(message.body.length, 20000);
  assert.equal(message.subject.length, 200);
  assert.equal(message.kind, "message");
  assert.equal(message.thread_id.length, 100);

  const ok = await worker.fetch(
    req("/v1/messages", { token: "muse-test-token", method: "POST", body: { body: "hi", kind: "task" } }),
    env,
  );
  assert.equal((await ok.json()).message.kind, "task");
});

test("inbox ordering, limit, since filter and status counts", async () => {
  const env = makeEnv();
  for (const body of ["one", "two", "three"]) {
    await worker.fetch(req("/v1/messages", { token: "muse-test-token", method: "POST", body: { body } }), env);
  }
  const all = await (await worker.fetch(req("/v1/messages", { token: "mcp-test-token" }), env)).json();
  assert.deepEqual(all.messages.map((m) => m.body), ["one", "two", "three"]);

  const limited = await (await worker.fetch(req("/v1/messages?limit=2", { token: "mcp-test-token" }), env)).json();
  assert.deepEqual(limited.messages.map((m) => m.body), ["two", "three"]);

  const future = await (
    await worker.fetch(req("/v1/messages?since=2999-01-01T00:00:00.000Z", { token: "mcp-test-token" }), env)
  ).json();
  assert.equal(future.messages.length, 0);

  const status = await (await worker.fetch(req("/v1/status", { token: "mcp-test-token" }), env)).json();
  assert.equal(status.unread, 3);
  assert.equal(status.inbox_total, 3);
  assert.ok(status.latest_received_at);
});

test("ack is idempotent and keeps the first read_at", async () => {
  const env = makeEnv();
  const sent = await (
    await worker.fetch(req("/v1/messages", { token: "muse-test-token", method: "POST", body: { body: "ack me" } }), env)
  ).json();
  const first = await (
    await worker.fetch(req(`/v1/messages/${sent.message.id}/ack`, { token: "mcp-test-token", method: "POST" }), env)
  ).json();
  const secondRes = await worker.fetch(
    req(`/v1/messages/${sent.message.id}/ack`, { token: "mcp-test-token", method: "POST" }),
    env,
  );
  assert.equal(secondRes.status, 200);
  assert.equal((await secondRes.json()).message.read_at, first.message.read_at);
});

test("wait with timeout 0 returns empty; wait wakes when a message arrives", async () => {
  const env = makeEnv();
  const started = Date.now();
  const empty = await (await worker.fetch(req("/v1/wait?timeout=0", { token: "muse-test-token" }), env)).json();
  assert.equal(empty.messages.length, 0);
  assert.ok(Date.now() - started < 2000);

  const waiting = worker.fetch(req("/v1/wait?timeout=10", { token: "muse-test-token" }), env);
  await new Promise((r) => setTimeout(r, 100));
  await worker.fetch(req("/v1/messages", { token: "mcp-test-token", method: "POST", body: { body: "wake up" } }), env);
  const arrived = await (await waiting).json();
  assert.equal(arrived.messages.length, 1);
  assert.equal(arrived.messages[0].body, "wake up");
});

test("MCP protocol edges: ping, notifications, unknown method/tool, bad JSON, GET", async () => {
  const env = makeEnv();
  const rpc = (method, params, id = 1) =>
    worker.fetch(req("/mcp", { token: "mcp-test-token", method: "POST", body: { jsonrpc: "2.0", id, method, params } }), env);

  assert.deepEqual((await (await rpc("ping")).json()).result, {});

  const notification = await rpc("notifications/initialized", {}, undefined);
  assert.equal(notification.status, 202);

  const unknownMethod = await (await rpc("no/such-method")).json();
  assert.equal(unknownMethod.error.code, -32601);

  const unknownTool = await (await rpc("tools/call", { name: "nope", arguments: {} })).json();
  assert.equal(unknownTool.result.isError, true);
  assert.match(unknownTool.result.content[0].text, /unknown tool/);

  const unknownFile = await (
    await rpc("tools/call", { name: "bridge_get_file", arguments: { id: "missing" } })
  ).json();
  assert.equal(unknownFile.result.isError, true);

  const badJson = await worker.fetch(
    rawReq("/mcp", {
      method: "POST",
      headers: { authorization: "Bearer mcp-test-token", "content-type": "application/json" },
      body: "{broken",
    }),
    env,
  );
  assert.equal((await badJson.json()).error.code, -32700);

  const get = await worker.fetch(req("/mcp", { token: "mcp-test-token" }), env);
  assert.equal(get.status, 405);
});

test("file edges: missing file field, unknown/expired file, traversal name, non-image MCP fetch", async () => {
  const env = makeEnv();

  const noFile = new FormData();
  noFile.set("body", "no attachment here");
  const noFileRes = await worker.fetch(
    new Request("https://bridge.example/v1/messages/file", {
      method: "POST",
      headers: { authorization: "Bearer mcp-test-token" },
      body: noFile,
    }),
    env,
  );
  assert.equal(noFileRes.status, 400);

  const notMultipart = await worker.fetch(
    req("/v1/messages/file", { token: "mcp-test-token", method: "POST", body: { body: "hi" } }),
    env,
  );
  assert.equal(notMultipart.status, 400);

  assert.equal((await worker.fetch(req("/v1/files/nope", { token: "muse-test-token" }), env)).status, 404);

  const form = new FormData();
  form.set("body", "notes attached");
  form.set("file", new Blob(["secret notes"], { type: "text/plain" }), "../../evil.txt");
  const uploaded = await (
    await worker.fetch(
      new Request("https://bridge.example/v1/messages/file", {
        method: "POST",
        headers: { authorization: "Bearer mcp-test-token" },
        body: form,
      }),
      env,
    )
  ).json();
  // Path traversal in the filename is stripped to the base name.
  assert.equal(uploaded.message.attachment.filename, "evil.txt");

  // Non-image attachments come back from bridge_get_file as download instructions.
  const viewed = await (
    await worker.fetch(
      req("/mcp", {
        token: "muse-test-token",
        method: "POST",
        body: {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "bridge_get_file", arguments: { id: uploaded.message.attachment.id } },
        },
      }),
      env,
    )
  ).json();
  assert.equal(viewed.result.isError, false);
  assert.match(viewed.result.content[0].text, /download it over REST/);

  // Sender can download their own attachment too.
  const own = await worker.fetch(req(`/v1/files/${uploaded.message.attachment.id}`, { token: "mcp-test-token" }), env);
  assert.equal(own.status, 200);
  assert.equal(await own.text(), "secret notes");

  // If the file bytes expire before the message does, download is 410.
  env.BRIDGE_KV.store.delete(`file:${uploaded.message.attachment.id}`);
  assert.equal(
    (await worker.fetch(req(`/v1/files/${uploaded.message.attachment.id}`, { token: "muse-test-token" }), env)).status,
    410,
  );
});

test("corrupt KV records are skipped; new secret names take precedence over legacy", async () => {
  const env = makeEnv();
  env.BRIDGE_KV.store.set("msg:2026-01-01T00:00:00.000Z:corrupt", "this is not json");
  await worker.fetch(req("/v1/messages", { token: "muse-test-token", method: "POST", body: { body: "real" } }), env);
  const inbox = await (await worker.fetch(req("/v1/messages", { token: "mcp-test-token" }), env)).json();
  assert.deepEqual(inbox.messages.map((m) => m.body), ["real"]);

  // Mixed setup: new MUSE_TOKEN + legacy CLAUDE_TOKEN both work.
  const mixed = { BRIDGE_KV: mockKv(), MUSE_TOKEN: "new-muse", CLAUDE_TOKEN: "old-claude" };
  assert.equal((await worker.fetch(req("/v1/status", { token: "new-muse" }), mixed)).status, 200);
  assert.equal((await worker.fetch(req("/v1/status", { token: "old-claude" }), mixed)).status, 200);

  // When both names are set, the new one wins and the legacy value is rejected.
  const both = { BRIDGE_KV: mockKv(), MUSE_TOKEN: "new-muse", MAKIMA_TOKEN: "old-makima", MCP_TOKEN: "new-mcp" };
  assert.equal((await worker.fetch(req("/v1/status", { token: "new-muse" }), both)).status, 200);
  assert.equal((await worker.fetch(req("/v1/status", { token: "old-makima" }), both)).status, 401);
});

test("rapid-fire messages keep insertion order even within one millisecond", async () => {
  const env = makeEnv();
  const bodies = Array.from({ length: 12 }, (_, i) => `msg-${i}`);
  for (const body of bodies) {
    await worker.fetch(req("/v1/messages", { token: "muse-test-token", method: "POST", body: { body } }), env);
  }
  const inbox = await (await worker.fetch(req("/v1/messages?limit=50", { token: "mcp-test-token" }), env)).json();
  assert.deepEqual(inbox.messages.map((m) => m.body), bodies);
});
