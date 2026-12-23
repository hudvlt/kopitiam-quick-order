# ---- Stage 1: production dependencies only.
# package*.json are copied first, so this layer stays cached until they change.
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# ---- Stage 2: runtime image. No dev dependencies, no npm cache, non-root user.
FROM node:22-alpine AS runtime
ENV NODE_ENV=production \
    API_PORT=3000
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
# Files stay owned by root (read-only for the app); the process runs as "node".
USER node
EXPOSE 3000
# Makes the image self-checking even outside Compose (docker run).
HEALTHCHECK --interval=10s --timeout=5s --start-period=10s --retries=5 \
  CMD wget -qO- "http://localhost:${API_PORT}/health" > /dev/null || exit 1
CMD ["node", "src/index.js"]
