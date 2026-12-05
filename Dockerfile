# SyteLine MCP server over Streamable HTTP.
#   docker build -t syteline-mcp .
#   docker run -p 3000:3000 -e SYTELINE_BASE_URL=... -e SYTELINE_CONFIG=... \
#     -e SYTELINE_HTTP_ALLOWED_HOSTS=mcp.example.com -e SYTELINE_HTTP_ALLOW_INSECURE=true syteline-mcp
# Terminate TLS here (mount a cert and set SYTELINE_HTTP_TLS_CERT / _KEY) or in a proxy in front;
# without either the server refuses to start, so logins never cross the network in clear text.

FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json tsconfig.build.json ./
COPY scripts ./scripts
COPY src ./src
RUN npm ci --ignore-scripts && npm run build && npm prune --omit=dev

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production \
    SYTELINE_TRANSPORT=http \
    SYTELINE_HTTP_HOST=0.0.0.0 \
    SYTELINE_HTTP_PORT=3000 \
    SYTELINE_HTTP_AUTH=user
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:3000/health || exit 1
CMD ["node", "dist/index.js"]
