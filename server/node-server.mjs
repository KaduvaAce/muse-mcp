#!/usr/bin/env node
// Self-hosted alternative to Cloudflare Workers: run the exact same bridge
// code (src/index.js) on plain Node.js, no Cloudflare account needed.
//
//   export MUSE_TOKEN=<hex token>   # openssl rand -hex 32
//   export MCP_TOKEN=<hex token>  # a DIFFERENT hex token
//   npm start                        # listens on PORT, default 8787
//
// Storage is a single in-memory KV shim, so messages are lost when the
// process restarts. That is fine for a personal bridge; see
// DEPLOY-ALTERNATIVES.md if you need persistence or another platform.
//
// Node.js >= 18 required (global fetch, Request, Response, crypto.subtle,
// btoa). No npm dependencies are needed at runtime.

import http from "node:http";
import { webcrypto } from "node:crypto";
import worker from "../src/index.js";

// Node 18 has no global crypto (it arrived in Node 19); the bridge code
// uses crypto.subtle / crypto.randomUUID, as on Cloudflare Workers.
if (!globalThis.crypto) globalThis.crypto = webcrypto;

const PORT = Number(process.env.PORT) || 8787;

// Legacy secret names from the original private bridge are accepted too.
const museToken = process.env.MUSE_TOKEN || process.env.MAKIMA_TOKEN;
const mcpToken = process.env.MCP_TOKEN || process.env.CLAUDE_TOKEN;

if (!museToken || !mcpToken || museToken === mcpToken) {
  console.error(
    "Set MUSE_TOKEN and MCP_TOKEN first, two DIFFERENT values, e.g.:\n" +
      "  export MUSE_TOKEN=$(openssl rand -hex 32)\n" +
      "  export MCP_TOKEN=$(openssl rand -hex 32)",
  );
  process.exit(1);
}

const env = {
  MUSE_TOKEN: museToken,
  MCP_TOKEN: mcpToken,
  BRIDGE_KV: memoryKv(),
};

// Minimal subset of the Workers KV API that src/index.js uses:
// get(key, type), put(key, value, {expirationTtl}), delete(key),
// list({prefix, cursor, limit}). TTLs are honored while the process lives.
function memoryKv() {
  const store = new Map();
  return {
    async get(key, type) {
      const record = store.get(key);
      if (!record) return null;
      if (record.expires && Date.now() > record.expires) {
        store.delete(key);
        return null;
      }
      const { value } = record;
      if (type === "arrayBuffer") {
        return value instanceof ArrayBuffer ? value : new TextEncoder().encode(value).buffer;
      }
      return value;
    },
    async put(key, value, options = {}) {
      store.set(key, {
        value,
        expires: options.expirationTtl ? Date.now() + options.expirationTtl * 1000 : null,
      });
    },
    async delete(key) {
      store.delete(key);
    },
    async list({ prefix = "", cursor, limit = 1000 }) {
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

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (Array.isArray(value)) value.forEach((v) => headers.append(name, v));
      else headers.set(name, value);
    }
    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    const body = hasBody ? await readBody(req) : undefined;
    const request = new Request(url, { method: req.method, headers, body });
    const response = await worker.fetch(request, env);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(response.body ? Buffer.from(await response.arrayBuffer()) : undefined);
  } catch (err) {
    res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, error: "internal error", detail: String(err?.message || err) }));
  }
});

server.listen(PORT, () => {
  console.log(`muse-mcp (Node self-host) listening on http://localhost:${PORT}`);
  console.log(`  health:  curl http://localhost:${PORT}/health`);
  console.log(`  MCP URL for your client:  http://localhost:${PORT}/mcp`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}
