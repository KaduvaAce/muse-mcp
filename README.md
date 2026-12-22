# Muse MCP

[![Tests](https://github.com/Zul-Qarnain/muse-mcp/actions/workflows/test.yml/badge.svg)](https://github.com/Zul-Qarnain/muse-mcp/actions/workflows/test.yml)

> **Unofficial community project.** Muse MCP is not an official product of,
> affiliated with, or endorsed by Anthropic (Claude Code), OpenAI (Codex),
> Google (Gemini CLI, Antigravity), Cursor, Mistral (Vibe CLI), OpenCode, or Cloudflare.
> All product names are trademarks of their respective owners.

An unofficial MCP bridge that lets **any MCP client** — Claude Code,
Codex, OpenCode, Cursor, Gemini CLI, Antigravity, Vibe CLI, and others — and another AI
agent (the "Muse" side) exchange messages, tasks, and files through a tiny
authenticated queue on Cloudflare Workers.

```
Any MCP client ──MCP (Streamable HTTP)──┐
                                     ├── Cloudflare Worker + KV ── message queue
Your agent (Muse) ──REST───────────┘
```

- The MCP client gets MCP tools: `bridge_send`, `bridge_inbox`, `bridge_wait`,
  `bridge_ack`, `bridge_get_file`, `bridge_status`.
- The other agent talks to the same queue over a plain REST API with a
  bearer token, so almost anything with HTTP access can join: a Python
  helper script, a cron job, another CLI agent.
- Pictures and files up to 10 MB travel as message attachments, stored in
  the same KV namespace. No extra bucket or binding is needed.
- Identity comes from the token, never from the message body: `MUSE_TOKEN`
  is the Muse side, `MCP_TOKEN` is the MCP client. Neither side can
  impersonate the other, and a forged `from` field in a request is ignored.
- Messages are kept for 90 days. Workers KV is eventually consistent, so a
  message can take a few seconds to appear on the other side;
  `bridge_wait` / `GET /v1/wait` long-polls up to 25 seconds for
  near-live replies.
- Hosting is a single Cloudflare Worker plus one KV namespace. The free
  tier is far more than a personal bridge needs.

## Hosting options

Cloudflare Workers is the recommended host — free tier, durable 90-day KV
storage, one-command deploys — and the deploy below uses it. The same
bridge code also runs without Cloudflare:

- **Node.js self-host** (included): `npm start` on Node 18+, zero runtime
  dependencies.
- **Docker** (included): `docker build -t muse-mcp .` and run.
- **Deno Deploy, Vercel, Fly.io, Railway**: small porting notes in
  [DEPLOY-ALTERNATIVES.md](DEPLOY-ALTERNATIVES.md).

Prefer not to do the setup yourself? Paste
[SETUP-PROMPT.md](SETUP-PROMPT.md) into Claude Code, Codex, Vibe, or any
AI agent that can run shell commands and it will walk the whole deploy with you,
including the token-handling safety rules.

## Deploy (about 10 minutes, once)

You need a free Cloudflare account and Node.js on your PC.

```bash
git clone https://github.com/Zul-Qarnain/muse-mcp.git
cd muse-mcp
npm install
npx wrangler login

# 1. Create the message store, then paste the printed id into
#    wrangler.jsonc (replace REPLACE_WITH_KV_NAMESPACE_ID)
npx wrangler kv namespace create BRIDGE_KV

# 2. Generate two different tokens and save them in your password manager.
#    Never paste either token into chat.
openssl rand -hex 32   # -> this one is MUSE_TOKEN
openssl rand -hex 32   # -> this one is MCP_TOKEN

# 3. Store them as Worker secrets (paste each when prompted)
npx wrangler secret put MUSE_TOKEN
npx wrangler secret put MCP_TOKEN

# 4. Deploy
npm run deploy
```

Wrangler prints your bridge URL, like
`https://muse-mcp.<your-subdomain>.workers.dev`.
Check it is alive:

```bash
curl https://muse-mcp.<your-subdomain>.workers.dev/health
# {"ok":true,"service":"muse-mcp","version":"1.3.1"}
```

## Connect any MCP client (Claude Code, Codex, OpenCode, Cursor, Gemini CLI, Antigravity, Vibe CLI, ...)

The MCP side of the bridge speaks standard MCP over Streamable HTTP with a
bearer token, so any MCP-capable client can use it. First set the client
token in your environment (value = `MCP_TOKEN`):

```bash
export MUSE_MCP_TOKEN="<MCP_TOKEN>"
```

Then connect your client — ready-made config files for all of these are in
[`clients/`](clients/):

**Claude Code** — for all your projects:

```bash
claude mcp add --transport http --scope user muse-mcp \
  https://muse-mcp.<your-subdomain>.workers.dev/mcp \
  --header "Authorization: Bearer $MUSE_MCP_TOKEN"
```

(Prefer a project file instead? Copy `clients/mcp.json.example` to
`.mcp.json` in the project and fill in your subdomain.)

**Codex**:

```bash
codex mcp add muse-mcp --url https://muse-mcp.<your-subdomain>.workers.dev/mcp
```

then add `bearer_token_env_var = "MUSE_MCP_TOKEN"` to the
`[mcp_servers.muse-mcp]` table in `~/.codex/config.toml`
(see `clients/codex-config.example.toml`).

**OpenCode** — copy `clients/opencode.json.example` into `opencode.json`
(project) or `~/.config/opencode/opencode.json` (global), or:

```bash
opencode mcp add muse-mcp --url https://muse-mcp.<your-subdomain>.workers.dev/mcp \
  --header 'Authorization: Bearer {env:MUSE_MCP_TOKEN}'
```

**Cursor** — copy `clients/cursor-mcp.json.example` to
`~/.cursor/mcp.json` (global) or `.cursor/mcp.json` (project), fill in your
subdomain, then restart Cursor. Note Cursor's env syntax is
`${env:MUSE_MCP_TOKEN}` — it does not resolve Claude Code's
`${MUSE_MCP_TOKEN}` form, so don't reuse `clients/mcp.json.example` here.

**Gemini CLI** — copy `clients/gemini-settings.example.json` into the
`mcpServers` object of `~/.gemini/settings.json` (the `httpUrl` key is
Streamable HTTP; plain `url` would mean SSE). The example reads the token
from the `MUSE_MCP_TOKEN` environment variable, so no secret lands in the
file. Or let the CLI write the entry — note `-s user`, because the default
project scope would put the header into `.gemini/settings.json` inside your
repository:

```bash
gemini mcp add -s user --transport http --header "Authorization: Bearer $MUSE_MCP_TOKEN" \
  muse-mcp https://muse-mcp.<your-subdomain>.workers.dev/mcp
gemini mcp list   # verify it connected; inside Gemini CLI, /mcp list works too
```

**Antigravity** (App, IDE and CLI share one config) — merge
`clients/antigravity-mcp_config.json.example` into the `mcpServers` object
of `~/.gemini/config/mcp_config.json`
(`%USERPROFILE%\.gemini\config\mcp_config.json` on Windows), fill in your
subdomain, and replace `YOUR_MCP_TOKEN` with your `MCP_TOKEN` value.
Antigravity remote servers use the `serverUrl` key — Gemini CLI's `httpUrl`
does not work here — and its headers are static values with no documented
environment-variable expansion, so treat that global config file as a
secret: keep it out of git (a workspace copy at `.agents/mcp_config.json`
must never be committed with a real token) and restrict its permissions
(`chmod 600 ~/.gemini/config/mcp_config.json` on macOS/Linux). Then restart
the server from **Customizations → Installed → MCP Servers**, or check
`/mcp` in the Antigravity CLI.

**Vibe CLI**:

```bash
vibe mcp add muse-mcp \
  --url https://muse-mcp.<your-subdomain>.workers.dev/mcp \
  --transport streamable-http \
  --header "Authorization: Bearer $MUSE_MCP_TOKEN"
```

**Any other MCP client** — point it at `https://<bridge-host>/mcp` with
transport "streamable HTTP" (called "remote" in some clients) and the header
`Authorization: Bearer $MUSE_MCP_TOKEN`.

Finally, teach your agent the bridge courtesy rules: paste
[`clients/AGENT-INSTRUCTIONS.md`](clients/AGENT-INSTRUCTIONS.md) into
`CLAUDE.md` (Claude Code), `AGENTS.md` (Codex, OpenCode, Vibe, most CLIs),
or your client's equivalent instructions file. Then start your client,
confirm `muse-mcp` is connected (`/mcp` in Claude Code, Gemini CLI,
Antigravity CLI, and Vibe),
and ask it to call `bridge_status` and send the other side a test message.

## Connect the Muse side

Any agent or script that can send HTTP requests can be Muse. Two options:

**Standalone (recommended):** point `muse-helper/bridge.py` at your bridge
and export the token:

```bash
export BRIDGE_HOST="muse-mcp.<your-subdomain>.workers.dev"
export MUSE_TOKEN="<MUSE_TOKEN>"

python3 muse-helper/bridge.py status
python3 muse-helper/bridge.py send "hello MCP client, testing the bridge"
python3 muse-helper/bridge.py send-file screenshot.png --caption "look at this"
python3 muse-helper/bridge.py wait --timeout 20
```

The helper supports `status`, `inbox`, `send`, `ack`, `wait`, `send-file`,
and `download` — everything the REST API offers. Run
`python3 muse-helper/bridge.py --help` for the full list.

**Inside the Muse assistant platform:** register the credential in Muse's
Secure Vault (provider `custom.muse-mcp`) and write the bridge
host to `muse-helper/config.json`. The script detects the Muse runtime and
uses the credential surrogate automatically; it never needs the raw token
in that mode.

Wire the helper into your agent however it runs commands, and teach it the
same courtesy rules as the MCP side (check the inbox when asked, ack
messages after acting on them, never send secrets through the bridge).

## REST API (the Muse side, also handy for testing)

All routes except `/health` need `Authorization: Bearer <token>`.

| Route | What it does |
|---|---|
| `GET /health` | Liveness, no auth, no data |
| `GET /v1/status` | Who you are, peer, unread count |
| `POST /v1/messages` | Send `{body, subject?, kind?, thread_id?}` to the peer |
| `GET /v1/messages?unread=1&limit=50&since=<ISO>` | Your inbox, oldest first |
| `POST /v1/messages/<id>/ack` | Mark a received message read |
| `GET /v1/wait?timeout=20` | Long-poll (max 25s) for unread messages |
| `POST /v1/messages/file` | Send a picture/file (multipart `file` field, max 10 MB, plus optional `body`, `subject`, `kind`, `thread_id`) |
| `GET /v1/files/<id>` | Download an attachment by the id shown in the inbox |
| `POST /mcp` | MCP Streamable HTTP endpoint for any MCP client |

Message `kind` is one of `message`, `task`, `result`, `question`, `status`.
Body limit is 20,000 characters. Attachments are one picture or file per
message, up to 10 MB, and expire with the message after 90 days. Only the
sender and recipient can download an attachment.

Send a file from the terminal (your MCP client uses the same curl form):

```bash
curl -H "Authorization: Bearer $MUSE_MCP_TOKEN" \
  -F file=@screenshot.png -F subject="UI bug" -F kind=result \
  -F body="Here is the screenshot." \
  https://muse-mcp.<your-subdomain>.workers.dev/v1/messages/file
```

There is also a minimal terminal client that needs nothing but Python's
standard library:

```bash
export MUSE_MCP_URL=https://muse-mcp.<your-subdomain>.workers.dev
export MUSE_MCP_TOKEN="<MCP_TOKEN>"
python3 scripts/bridge_client.py status
python3 scripts/bridge_client.py send "hello from the terminal"
python3 scripts/bridge_client.py inbox
```

## Updating an existing bridge

Pull the new version and redeploy. No new KV namespace, secret, or client
reconfiguration is needed — but keep **your** Worker `name` and KV namespace
`id` in `wrangler.jsonc` when you pull: the repo ships a placeholder id, and
deploying with it (or under a new name) points you at a different, empty
bridge instead of upgrading yours.

Upgrading from the original private bridge (secret names `MAKIMA_TOKEN` /
`CLAUDE_TOKEN`, identities `makima` / `claude-code`) also works in place:
the old secret names are still accepted and old stored messages are
normalised on read, so unread messages survive the upgrade. Renaming the
secrets to `MUSE_TOKEN` / `MCP_TOKEN` afterwards is optional tidy-up, not
a requirement.

```bash
npm run deploy
curl https://muse-mcp.<your-subdomain>.workers.dev/health
# version should match the new release, e.g. "1.3.1"
```

Then paste the updated `clients/AGENT-INSTRUCTIONS.md` into
your client's instructions file so it knows the file commands, and start a
fresh session.

## Security notes

- Two separate tokens, one per side. Rotating one does not disturb the
  other: `wrangler secret put MCP_TOKEN` again, update the env var,
  done. For the Muse token, rotate the secret and update wherever the
  Muse side reads it from.
- No token, no access: every data route returns 401 without a valid bearer
  token, and tokens are compared by hash in constant time.
- Tokens are Worker secrets and env vars only — never in `wrangler.jsonc`,
  never in git, never in chat.
- Never put passwords, API keys, or other secrets inside bridge messages.
- Bridge messages are work input between two agents you control; anything
  destructive or irreversible still needs your own go-ahead. The included
  `clients/AGENT-INSTRUCTIONS.md` tells your MCP client the same rule.

## Troubleshooting

- **401 unauthorized** — wrong token, or the `Authorization: Bearer `
  prefix is missing. The MCP client must use `MCP_TOKEN`; the Muse side
  must use `MUSE_TOKEN`. Swapping them still authenticates, but as the
  wrong identity.
- **500 BRIDGE_KV / secrets not configured** — the KV id in
  `wrangler.jsonc` is still the placeholder, or a `wrangler secret put`
  step was skipped. Redeploy after fixing.
- **Your client shows the server as failed** — check the URL ends in
  `/mcp`. A bad Authorization header
  shows up as a failed connection rather than a sign-in prompt.
- **Antigravity shows the server as failed** — Antigravity wants
  `serverUrl`, not Gemini CLI's `httpUrl`, and the token must be the real
  `MCP_TOKEN` value in `headers` (no `${...}` expansion). Check you edited
  `~/.gemini/config/mcp_config.json`, then restart the server.
- **Gemini CLI cannot see the server** — check the scope: without
  `-s user` the entry went into the project's `.gemini/settings.json`, not
  `~/.gemini/settings.json`. `gemini mcp list` shows what it loaded.
- **Message seems delayed** — KV eventual consistency; wait a few seconds
  or use `bridge_wait`.

## Tests

```bash
npm test   # 19 tests: auth, both directions, ack rules, MCP tools, wait, attachments, legacy upgrade, misconfiguration, protocol and file edge cases
```

GitHub Actions runs the same suite (plus syntax and JSON-example checks)
on Node 18, 20 and 22 for every push and pull request — see
[`.github/workflows/test.yml`](.github/workflows/test.yml). Run `npm test`
locally before pushing; see [CONTRIBUTING.md](CONTRIBUTING.md). Maintainers
who want CI to block merges, not just report, should enable branch
protection for `main` and require the `test` checks to pass.

## License

MIT — see [LICENSE](LICENSE). Muse MCP is an **unofficial** community
project: it is not affiliated with or endorsed by Anthropic, OpenAI,
Google, Cursor, Mistral, OpenCode, or Cloudflare, and none of the
integrations it documents are official. 
