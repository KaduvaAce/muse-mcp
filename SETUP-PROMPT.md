# Give this file to your AI to set the bridge up

Paste everything below the line into Claude Code, Codex, OpenCode,
Cursor, Gemini CLI, Antigravity, Vibe CLI, or any AI agent that can run
shell commands
on your machine. It will do the whole
setup and stop before anything irreversible. Read what it plans to do
before approving the deploy step.

---

You are helping me deploy and configure **Muse MCP**, an open-source bridge
(letting any MCP client — Claude Code, Codex, OpenCode, Cursor, Gemini
CLI, Antigravity, Vibe CLI, ... — and another AI agent exchange messages
and files) that
lives in this repository. The repo root contains the Worker source
(`src/index.js`), the Cloudflare config (`wrangler.jsonc`), a self-host
alternative (`server/node-server.mjs`, `DEPLOY-ALTERNATIVES.md`), and a
README with the official deploy steps. Follow the README as the source of
truth.

Work through this checklist, asking me before each step that touches the
outside world:

1. **Choose hosting and client.** Ask me two questions: (a) Cloudflare
   Workers (recommended) or Node self-host (`npm start`); (b) which coding
   agent will be the MCP side - Claude Code, Codex, OpenCode, Cursor,
   Gemini CLI, Antigravity, Vibe CLI, or another MCP client. Do not
   assume either.
   Per-client config examples live in the `clients/` folder of this repo.

2. **If Cloudflare:**
   - Run `npm install`, then `npx wrangler login` and let me complete the
     browser login myself.
   - Create the KV namespace with `npx wrangler kv namespace create
     BRIDGE_KV` and paste the printed id into `wrangler.jsonc`, replacing
     `REPLACE_WITH_KV_NAMESPACE_ID`.
   - Generate two DIFFERENT tokens: `openssl rand -hex 32` twice. Name them
     MUSE_TOKEN (for my Muse agent) and MCP_TOKEN (for my MCP client).
   - Store them with `npx wrangler secret put MUSE_TOKEN` and
     `npx wrangler secret put MCP_TOKEN`, pasting the values yourself.
   - **Security rules, non-negotiable:** never print either token — or any
     part of one — to the terminal or into chat, never write them into any
     file that is tracked by git, and never send them through the bridge
     once it is running. Have me save both values in my password manager
     myself; you only confirm that each secret was stored, never what it is.
   - Deploy with `npm run deploy` and tell me my bridge URL.
   - Configure the MCP client I chose, following the matching subsection
     of the README's "Connect any MCP client" section (for Claude Code:
     `claude mcp add --transport http --scope user muse-mcp
     https://<bridge-url>/mcp --header "Authorization: Bearer
     $MUSE_MCP_TOKEN"`). Help me set `MUSE_MCP_TOKEN` in my shell profile
     so it never lands in a tracked file.
   - For the Muse side, tell me the bridge host (not a secret) and remind
     me to set `BRIDGE_HOST=<bridge host>` plus `MUSE_TOKEN` from the value
     I saved in my password manager — or paste it into my agent platform's
     secure credential store. Do not put the token value itself in chat.

3. **If Node self-host:** generate the two tokens, start the server with
   `npm start`, and help me expose it safely (localhost only, or behind
   caddy/nginx/Cloudflare Tunnel if I need it reachable from the internet).

4. **Verify.** Run `curl <bridge-url>/health` (expect
   `{"ok":true,"service":"muse-mcp",...}`). Then send a test message from
   each side — e.g. `python3 muse-helper/bridge.py send "setup complete"`
   with the Muse env vars, and a `bridge_status` tool call from my MCP
   client — and confirm both inboxes see the messages.

5. **Teach me.** Finish with a short summary: my bridge URL, which token
   belongs to which side, how to send a message and a file from each side,
   how to check the inbox, and how to rotate a token
   (`npx wrangler secret put MCP_TOKEN` again, then update wherever it
   is read from).

If anything fails, show me the exact error and the README's Troubleshooting
section before trying random fixes. Do not push anything to GitHub, do not
delete anything, and do not change code unless I ask.
