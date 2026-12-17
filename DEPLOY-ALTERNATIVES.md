# Hosting the bridge: options

The bridge is one `fetch(request, env)` handler plus a KV store, so it runs
anywhere that speaks HTTP. Only the storage binding is platform-specific.

| Option | Cost | Persistence | Setup effort |
|---|---|---|---|
| Cloudflare Workers (default) | Free tier is plenty | KV, 90-day TTL | ~10 min, in the README |
| Node.js self-host (included) | Your own machine/VPS | In memory, lost on restart | 1 command |
| Docker (included) | Any Docker host | In memory, lost on restart | 2 commands |
| Deno Deploy / Vercel / Fly.io / Railway | Free tiers exist | Needs a KV swap | Porting, see below |

**Cloudflare is the recommended option**: the free tier comfortably handles a
personal bridge, Workers KV gives durable 90-day message storage with no
server to maintain, `wrangler dev` gives local testing, and deploys are one
command. Use the alternatives when you cannot or do not want to use
Cloudflare.

## Node.js self-host (included, zero dependencies)

Runs the exact same `src/index.js` on Node.js 18+.

First generate two different tokens (`openssl rand -hex 32`, twice) and save
both in your password manager — your MCP client and Muse side need the same
values to connect, so a token generated inline and never recorded locks you
out of your own bridge. Then:

```bash
export MUSE_TOKEN="<saved MUSE_TOKEN value>"
export MCP_TOKEN="<saved MCP_TOKEN value>"   # must be a DIFFERENT value
npm start                                     # listens on :8787
```

- Health check: `curl http://localhost:8787/health`
- MCP URL for your MCP client: `http://localhost:8787/mcp`
- Change the port with `PORT=9000`.

Storage is an in-memory KV shim: messages survive while the process runs and
are gone after a restart. For a personal "chat between my two agents" bridge
that is usually fine — messages are consumed and acked within minutes. If the
Muse side needs messages to survive restarts, use Cloudflare Workers or add
a persistent KV shim (SQLite and Redis both slot into the same four-method
interface in `server/node-server.mjs`).

To expose it beyond localhost, put it behind a reverse proxy with TLS
(caddy, nginx, or a Cloudflare Tunnel in front of the Node process) — the
bearer tokens are the only line of defense, so never expose plain HTTP to
the internet.

## Docker (included)

Generate and save the two tokens first (see Node.js self-host above), export
them in your shell, then pass them through — don't generate them inline in
the `docker run` command, or nobody will know the values your clients need:

```bash
docker build -t muse-mcp .
docker run --rm -p 8787:8787 \
  -e MUSE_TOKEN \
  -e MCP_TOKEN \
  muse-mcp
```

The image has no build step and no npm dependencies. Same in-memory storage
caveat as above; mount a volume only if you swap in a persistent KV shim.

## Deno Deploy

`src/index.js` is already a standard fetch handler; on Deno it needs two
small changes:

1. Replace the `env.BRIDGE_KV` binding with Deno KV
   (`await Deno.openKv()`), wrapping its `get/put/delete/list` in the same
   four-method shape used in `server/node-server.mjs`.
2. Serve it with `Deno.serve(async (req) => worker.fetch(req, env))`.

`crypto.subtle`, `btoa`, `Request`, and `Response` are all available in
Deno. Deploy with `deployctl deploy` or by connecting the GitHub repo.

## Vercel (Edge or Node runtime)

Vercel accepts a single-file export handler. Swap KV for
[Upstash Redis](https://upstash.com) (free tier, HTTP-based, works from Edge)
or Vercel KV, again matching the four-method KV interface. Store
`MUSE_TOKEN` / `MCP_TOKEN` as environment variables, not secrets in code.

## Fly.io / Railway / any PaaS

Use the Dockerfile. Both platforms deploy a Dockerfile directly, give you a
public URL with TLS, and support environment variables for the two tokens.
Same in-memory caveat applies until you swap the KV shim for Redis
(Railway and Fly both offer managed Redis).

## Porting checklist (any platform)

1. Serve `worker.fetch(request, env)` from an HTTP handler.
2. Provide `env.MUSE_TOKEN`, `env.MCP_TOKEN` (two different secrets).
3. Provide `env.BRIDGE_KV` with `get`, `put(key, value, {expirationTtl})`,
   `delete`, `list({prefix, cursor, limit})`.
4. Keep TLS in front of it; the tokens are the only authentication.
5. Run `npm test` — the suite talks to `worker.fetch` directly and needs no
   server, so it validates your port of the handler logic.
