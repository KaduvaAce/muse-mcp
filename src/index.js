// Muse <-> any MCP client bridge
// A tiny authenticated message queue with two faces:
//   REST  /v1/messages, /v1/status, /v1/wait     (used by Muse)
//   MCP   /mcp  (Streamable HTTP, stateless)     (used by any MCP client:
//        Claude Code, Codex, OpenCode, Cursor, Gemini CLI, Antigravity, Vibe CLI, ...)
//
// Identity comes from the bearer token, never from the request body:
//   MUSE_TOKEN  -> "muse"
//   MCP_TOKEN   -> "mcp" (any MCP client)
// So neither side can impersonate the other.
//
// Backward compatibility: the original private bridge used the secret
// names MAKIMA_TOKEN / CLAUDE_TOKEN and the identities
// "makima" / "claude-code". Both are still accepted (and old stored
// messages are normalised on read) so an existing bridge can upgrade
// in place without rotating secrets or losing unread messages.
//
// Storage: one Workers KV namespace bound as BRIDGE_KV.
// Messages and their attachments expire after 90 days.
// Attachments (pictures and files, up to 10 MB) are stored in the same KV
// namespace under file:<id> keys, so no extra binding or bucket is needed.

const VERSION = "1.3.1";
const PROTOCOL_VERSION = "2025-03-26";
const MAX_BODY_CHARS = 20000;
const MAX_SUBJECT_CHARS = 200;
const MESSAGE_TTL_SECONDS = 90 * 24 * 60 * 60;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_MCP_IMAGE_BYTES = 5 * 1024 * 1024;
const KINDS = new Set(["message", "task", "result", "question", "status"]);
const PEER = { muse: "mcp", "mcp": "muse" };
const LEGACY_IDENTITIES = { makima: "muse", "claude-code": "mcp" };

function normalizeIdentity(value) {
  return LEGACY_IDENTITIES[value] || value;
}

function museToken(env) {
  return env.MUSE_TOKEN || env.MAKIMA_TOKEN;
}

function mcpToken(env) {
  return env.MCP_TOKEN || env.CLAUDE_TOKEN;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

function fail(status, error, detail) {
  return json({ ok: false, error, ...(detail ? { detail } : {}) }, status);
}

async function sha256(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return new Uint8Array(digest);
}

async function tokenMatches(given, expected) {
  if (!given || !expected) return false;
  const [a, b] = await Promise.all([sha256(given), sha256(expected)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function authenticate(request, env) {
  const header = request.headers.get("authorization") || "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) return null;
  const token = match[1].trim();
  if (await tokenMatches(token, museToken(env))) return "muse";
  if (await tokenMatches(token, mcpToken(env))) return "mcp";
  return null;
}

function cleanString(value, max) {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, max);
}

async function listMessages(env) {
  const messages = [];
  let cursor;
  do {
    const page = await env.BRIDGE_KV.list({ prefix: "msg:", cursor, limit: 1000 });
    for (const key of page.keys) {
      const raw = await env.BRIDGE_KV.get(key.name);
      if (!raw) continue;
      try {
        const message = JSON.parse(raw);
        // Messages stored by the original bridge use the legacy
        // identities; normalise so they stay visible and ackable.
        message.from = normalizeIdentity(message.from);
        message.to = normalizeIdentity(message.to);
        messages.push(message);
      } catch {
        // Skip a corrupt record rather than failing the whole inbox.
      }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  messages.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  return messages;
}

// Messages created in the same millisecond must keep insertion order in the
// inbox, so ids start with a per-process monotonic counter (the inbox sorts
// by created_at, then id). The random suffix keeps ids unique across
// restarts and isolates.
let messageCounter = 0;
function nextMessageId() {
  messageCounter += 1;
  return `${String(messageCounter).padStart(8, "0")}-${crypto.randomUUID()}`;
}

async function sendMessage(env, from, input, attachment = null) {
  const body = cleanString(input?.body, MAX_BODY_CHARS);
  if (!body && !attachment) return { error: "body is required", status: 400 };
  const to = normalizeIdentity(cleanString(input?.to, 32)) || PEER[from];
  if (to !== PEER[from]) {
    return { error: `to must be "${PEER[from]}"`, status: 400 };
  }
  const kind = KINDS.has(input?.kind) ? input.kind : "message";
  const now = new Date().toISOString();
  const message = {
    id: nextMessageId(),
    from,
    to,
    kind,
    subject: cleanString(input?.subject, MAX_SUBJECT_CHARS),
    body,
    thread_id: cleanString(input?.thread_id, 100) || null,
    attachment,
    created_at: now,
    read_at: null,
  };
  await env.BRIDGE_KV.put(`msg:${now}:${message.id}`, JSON.stringify(message), {
    expirationTtl: MESSAGE_TTL_SECONDS,
  });
  return { message };
}

function safeFilename(name) {
  const base = String(name || "file").split(/[\\/]/).pop().trim();
  return (base || "file").replace(/[\r\n"]/g, "_").slice(0, 200);
}

async function sendFileMessage(env, from, fields, file) {
  if (!file || typeof file.arrayBuffer !== "function") {
    return { error: "multipart field 'file' is required", status: 400 };
  }
  if (file.size === 0) return { error: "file is empty", status: 400 };
  if (file.size > MAX_FILE_BYTES) {
    return { error: `file is too large: max ${MAX_FILE_BYTES} bytes (10 MB)`, status: 413 };
  }
  const attachment = {
    id: crypto.randomUUID(),
    filename: safeFilename(file.name),
    content_type: cleanString(file.type, 100) || "application/octet-stream",
    size: file.size,
  };
  const bytes = await file.arrayBuffer();
  await env.BRIDGE_KV.put(`file:${attachment.id}`, bytes, {
    expirationTtl: MESSAGE_TTL_SECONDS,
    metadata: { ...attachment, from, to: PEER[from] },
  });
  const result = await sendMessage(env, from, fields, attachment);
  if (result.error) {
    await env.BRIDGE_KV.delete(`file:${attachment.id}`);
  }
  return result;
}

async function findAttachment(env, me, id) {
  const all = await listMessages(env);
  const message = all.find((m) => m.attachment && m.attachment.id === id);
  if (!message) return { error: "file not found", status: 404 };
  if (message.from !== me && message.to !== me) {
    return { error: "only the sender and recipient can download this file", status: 403 };
  }
  const bytes = await env.BRIDGE_KV.get(`file:${id}`, "arrayBuffer");
  if (!bytes) return { error: "file data has expired", status: 410 };
  return { message, attachment: message.attachment, bytes };
}

function bytesToBase64(bytes) {
  const view = new Uint8Array(bytes);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < view.length; i += chunk) {
    binary += String.fromCharCode(...view.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function inbox(env, me, { unreadOnly = false, limit = 50, since = "" } = {}) {
  const capped = Math.min(Math.max(Number(limit) || 50, 1), 100);
  const all = await listMessages(env);
  return all
    .filter((m) => m.to === me)
    .filter((m) => !unreadOnly || !m.read_at)
    .filter((m) => !since || m.created_at > since)
    .slice(-capped);
}

async function ackMessage(env, me, id) {
  const all = await listMessages(env);
  const message = all.find((m) => m.id === id);
  if (!message) return { error: "message not found", status: 404 };
  if (message.to !== me) return { error: "only the recipient can ack a message", status: 403 };
  if (!message.read_at) {
    message.read_at = new Date().toISOString();
    await env.BRIDGE_KV.put(`msg:${message.created_at}:${message.id}`, JSON.stringify(message), {
      expirationTtl: MESSAGE_TTL_SECONDS,
    });
  }
  return { message };
}

async function status(env, me) {
  const all = await listMessages(env);
  const mine = all.filter((m) => m.to === me);
  return {
    ok: true,
    service: "muse-mcp",
    version: VERSION,
    you_are: me,
    peer: PEER[me],
    unread: mine.filter((m) => !m.read_at).length,
    inbox_total: mine.length,
    latest_received_at: mine.length ? mine[mine.length - 1].created_at : null,
  };
}

async function waitForMessage(env, me, timeoutSeconds) {
  // timeout=0 means "don't wait"; only a missing/invalid value defaults to 20.
  const parsed =
    timeoutSeconds === null || timeoutSeconds === undefined || timeoutSeconds === ""
      ? 20
      : Number(timeoutSeconds);
  const capped = Math.min(Math.max(Number.isFinite(parsed) ? parsed : 20, 0), 25);
  const deadline = Date.now() + capped * 1000;
  for (;;) {
    const unread = await inbox(env, me, { unreadOnly: true, limit: 50 });
    if (unread.length || Date.now() >= deadline) return unread;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

// ---------- MCP (Streamable HTTP, stateless JSON responses) ----------

const TOOLS = [
  {
    name: "bridge_send",
    description:
      "Send a message to Muse (the agent on the other side of the bridge) through the bridge. Use for questions, task handoffs, and results Muse should see. Returns the stored message.",
    inputSchema: {
      type: "object",
      properties: {
        body: { type: "string", description: "Message text (max 20000 chars)." },
        subject: { type: "string", description: "Short subject line." },
        kind: {
          type: "string",
          enum: ["message", "task", "result", "question", "status"],
          description: "What kind of message this is. Defaults to message.",
        },
        thread_id: { type: "string", description: "Optional thread id to group a conversation." },
      },
      required: ["body"],
    },
  },
  {
    name: "bridge_inbox",
    description:
      "Read messages Muse sent you through the bridge. Defaults to unread only, oldest first. Ack each message after acting on it.",
    inputSchema: {
      type: "object",
      properties: {
        unread_only: { type: "boolean", description: "Only unread messages. Defaults to true." },
        limit: { type: "number", description: "Max messages to return (1-100, default 50)." },
      },
    },
  },
  {
    name: "bridge_wait",
    description:
      "Wait up to N seconds (max 25) for a new unread message from Muse, then return whatever is waiting. Use after sending a question when you need Muse's reply to continue.",
    inputSchema: {
      type: "object",
      properties: {
        timeout_seconds: { type: "number", description: "Seconds to wait, 0-25. Default 20." },
      },
    },
  },
  {
    name: "bridge_ack",
    description: "Mark a bridge message as read after you have acted on it.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "Message id from bridge_inbox." } },
      required: ["id"],
    },
  },
  {
    name: "bridge_get_file",
    description:
      "Fetch a picture or file Muse attached to a bridge message, by its attachment id from bridge_inbox. Pictures up to 5 MB come back as an image you can view. For other files, download over REST instead: GET /v1/files/<id> with your bearer token.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "Attachment id from a bridge_inbox message." } },
      required: ["id"],
    },
  },
  {
    name: "bridge_status",
    description: "Check the bridge: who you are, who your peer is, and how many unread messages wait.",
    inputSchema: { type: "object", properties: {} },
  },
];

async function callTool(env, me, name, args = {}) {
  switch (name) {
    case "bridge_send": {
      const result = await sendMessage(env, me, args);
      if (result.error) throw new Error(result.error);
      return { ok: true, sent: result.message };
    }
    case "bridge_inbox":
      return {
        ok: true,
        messages: await inbox(env, me, {
          unreadOnly: args.unread_only !== false,
          limit: args.limit,
        }),
      };
    case "bridge_wait":
      return { ok: true, messages: await waitForMessage(env, me, args.timeout_seconds) };
    case "bridge_ack": {
      const result = await ackMessage(env, me, cleanString(args.id, 100));
      if (result.error) throw new Error(result.error);
      return { ok: true, acked: result.message };
    }
    case "bridge_status":
      return status(env, me);
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}

function rpcResult(id, result) {
  return json({ jsonrpc: "2.0", id, result });
}

function rpcError(id, code, message) {
  return json({ jsonrpc: "2.0", id, error: { code, message } });
}

async function handleMcp(request, env, me) {
  if (request.method === "GET" || request.method === "DELETE") {
    // Stateless server: no SSE stream, no session to delete.
    return new Response(null, { status: 405, headers: { allow: "POST" } });
  }
  if (request.method !== "POST") return fail(405, "method not allowed");

  let payload;
  try {
    payload = await request.json();
  } catch {
    return rpcError(null, -32700, "parse error");
  }

  const { id, method, params } = payload || {};
  if (method && method.startsWith("notifications/")) {
    return new Response(null, { status: 202 });
  }

  switch (method) {
    case "initialize":
      return rpcResult(id, {
        protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "muse-mcp", version: VERSION },
        instructions:
          "Bridge to Muse, the agent on the other side of this bridge. Check bridge_inbox at the start of a session and whenever the user mentions Muse. Send questions, handoffs and results with bridge_send, ack messages you acted on, and use bridge_wait when you need Muse's reply to continue. To send Muse a picture or file (max 10 MB), upload it with curl as multipart form data to POST /v1/messages/file on this bridge host with your bearer token, for example: curl -H \"Authorization: Bearer $MUSE_MCP_TOKEN\" -F file=@screenshot.png -F body=\"caption\" https://<bridge-host>/v1/messages/file . To download a file Muse sent, use bridge_get_file for pictures or curl GET /v1/files/<attachment-id> -o <path> for any file.",
      });
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, { tools: TOOLS });
    case "tools/call": {
      try {
        if (params?.name === "bridge_get_file") {
          const found = await findAttachment(env, me, cleanString(params?.arguments?.id, 100));
          if (found.error) throw new Error(found.error);
          const { attachment, bytes } = found;
          if (attachment.content_type.startsWith("image/") && attachment.size <= MAX_MCP_IMAGE_BYTES) {
            return rpcResult(id, {
              content: [
                { type: "text", text: `${attachment.filename} (${attachment.content_type}, ${attachment.size} bytes)` },
                { type: "image", data: bytesToBase64(bytes), mimeType: attachment.content_type },
              ],
              isError: false,
            });
          }
          return rpcResult(id, {
            content: [
              {
                type: "text",
                text: `${attachment.filename} (${attachment.content_type}, ${attachment.size} bytes) is not a small picture, so download it over REST: curl -H "Authorization: Bearer $MUSE_MCP_TOKEN" https://<bridge-host>/v1/files/${attachment.id} -o ${attachment.filename}`,
              },
            ],
            isError: false,
          });
        }
        const result = await callTool(env, me, params?.name, params?.arguments || {});
        return rpcResult(id, {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          structuredContent: result,
          isError: false,
        });
      } catch (err) {
        return rpcResult(id, {
          content: [{ type: "text", text: String(err?.message || err) }],
          isError: true,
        });
      }
    }
    default:
      return rpcError(id ?? null, -32601, `method not found: ${method}`);
  }
}

// ---------- REST ----------

async function handleRest(request, env, me, url) {
  const path = url.pathname;

  if (path === "/v1/status" && request.method === "GET") {
    return json(await status(env, me));
  }

  if (path === "/v1/messages" && request.method === "GET") {
    const messages = await inbox(env, me, {
      unreadOnly: url.searchParams.get("unread") === "1",
      limit: url.searchParams.get("limit"),
      since: url.searchParams.get("since") || "",
    });
    return json({ ok: true, messages });
  }

  if (path === "/v1/messages" && request.method === "POST") {
    let input;
    try {
      input = await request.json();
    } catch {
      return fail(400, "invalid JSON body");
    }
    const result = await sendMessage(env, me, input);
    if (result.error) return fail(result.status, result.error);
    return json({ ok: true, message: result.message }, 201);
  }

  if (path === "/v1/messages/file" && request.method === "POST") {
    let form;
    try {
      form = await request.formData();
    } catch {
      return fail(400, "expected multipart form data with a 'file' field");
    }
    const fields = {
      body: form.get("body") || "",
      subject: form.get("subject") || "",
      kind: form.get("kind") || "message",
      thread_id: form.get("thread_id") || "",
    };
    const result = await sendFileMessage(env, me, fields, form.get("file"));
    if (result.error) return fail(result.status, result.error);
    return json({ ok: true, message: result.message }, 201);
  }

  const fileMatch = path.match(/^\/v1\/files\/([^/]+)$/);
  if (fileMatch && request.method === "GET") {
    const found = await findAttachment(env, me, decodeURIComponent(fileMatch[1]));
    if (found.error) return fail(found.status, found.error);
    return new Response(found.bytes, {
      status: 200,
      headers: {
        "content-type": found.attachment.content_type,
        "content-length": String(found.attachment.size),
        "content-disposition": `attachment; filename="${safeFilename(found.attachment.filename)}"`,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    });
  }

  const ackMatch = path.match(/^\/v1\/messages\/([^/]+)\/ack$/);
  if (ackMatch && request.method === "POST") {
    const result = await ackMessage(env, me, decodeURIComponent(ackMatch[1]));
    if (result.error) return fail(result.status, result.error);
    return json({ ok: true, message: result.message });
  }

  if (path === "/v1/wait" && request.method === "GET") {
    const messages = await waitForMessage(env, me, url.searchParams.get("timeout"));
    return json({ ok: true, messages });
  }

  return fail(404, "not found");
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return json({ ok: true, service: "muse-mcp", version: VERSION });
    }

    if (!env.BRIDGE_KV) return fail(500, "BRIDGE_KV binding is not configured");
    if (!museToken(env) || !mcpToken(env)) {
      return fail(
        500,
        "bridge token secrets are not configured: set MUSE_TOKEN and MCP_TOKEN (legacy MAKIMA_TOKEN / CLAUDE_TOKEN are also accepted)",
      );
    }
    if (museToken(env) === mcpToken(env)) {
      // Identical tokens would silently authenticate both sides as "muse".
      return fail(500, "bridge tokens must be different: MUSE_TOKEN and MCP_TOKEN are identical");
    }

    const me = await authenticate(request, env);
    if (!me) return fail(401, "unauthorized: send Authorization: Bearer <your bridge token>");

    if (url.pathname === "/mcp") return handleMcp(request, env, me);
    return handleRest(request, env, me, url);
  },
};
