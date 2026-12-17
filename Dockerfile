# Self-host the bridge anywhere Docker runs. No Cloudflare account needed.
# Storage is in memory inside the container, so messages are lost on restart.
#
#   docker build -t muse-mcp .
#   docker run --rm -p 8787:8787 \
#     -e MUSE_TOKEN=$(openssl rand -hex 32) \
#     -e MCP_TOKEN=$(openssl rand -hex 32) \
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
