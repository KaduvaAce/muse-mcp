# Self-host the bridge anywhere Docker runs. No Cloudflare account needed.
# Storage is in memory inside the container, so messages are lost on restart.
#
#   # Generate two different tokens first (openssl rand -hex 32, twice),
#   # save both in your password manager, and export them in your shell:
#   #   export MUSE_TOKEN="<saved value>" MCP_TOKEN="<saved value>"
#   docker build -t muse-mcp .
#   docker run --rm -p 8787:8787 \
#     -e MUSE_TOKEN \
#     -e MCP_TOKEN \
#     muse-mcp
#
FROM node:22-alpine

WORKDIR /app
ENV NODE_ENV=production PORT=8787

COPY package.json ./
COPY src/ src/
COPY server/ server/

# The bridge has zero runtime dependencies; nothing to install.
EXPOSE 8787
USER node
CMD ["node", "server/node-server.mjs"]
