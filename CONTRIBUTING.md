# Contributing

Thanks for helping improve Muse MCP.

## Before you push

Run the full test suite locally:

```bash
npm test
```

The bridge has zero runtime dependencies and the tests use only
`node:test`, so there is nothing to install first. Please also syntax-check
any JavaScript you touched:

```bash
node --check src/index.js
node --check server/node-server.mjs
```

## Continuous integration

GitHub Actions runs the same checks (syntax, JSON config examples, and
`npm test` on Node 18, 20 and 22) on every push and pull request — see
`.github/workflows/test.yml`. A red run means the change is not ready.

Maintainers: to make CI a hard gate instead of a report, enable branch
protection (or a ruleset) for `main` in the repository settings and
require the `test` status checks to pass before merging. CI alone cannot
block a direct push to an unprotected branch.

## Secrets

Never commit tokens, `.env` files, `wrangler.jsonc` with a real KV
namespace id you consider private, or a filled-in client config (the
Antigravity and Gemini CLI configs can contain your bearer token). Use the
`clients/*.example` files as templates and keep real values in your
password manager, shell environment, or the client's global config file
outside the repository.

## Client configs

Each MCP client has its own config format and environment-variable syntax
— they are not interchangeable. When adding or updating a client, add a
`clients/<client>-*.example` file, document it in the README's
"Connect any MCP client" section, and note where its token lives.
