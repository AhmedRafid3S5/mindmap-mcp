# For hosting the HTTP server (Claude in the browser). Not needed for Claude Code / Desktop.
FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
COPY public ./public
RUN npm run build && npm prune --omit=dev
ENV NODE_ENV=production PORT=8000
EXPOSE 8000
CMD ["node", "dist/src/http.js"]
