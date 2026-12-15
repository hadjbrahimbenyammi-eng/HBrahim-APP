# ============================================================================
# F.A.B.S. Reporting v2 — Image Docker de production
# Build :  docker build -t fabs-reporting .
# Run  :  docker run -d --name fabs -p 3000:3000 --env-file .env -v fabs_data:/app/data fabs-reporting
# ============================================================================

FROM node:20-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json ./
# Installer les dépendances (better-sqlite3 : binaires précompilées Alpine/musl)
RUN npm ci --omit=dev || npm install --omit=dev

FROM node:20-alpine AS runner
ENV NODE_ENV=production
WORKDIR /app
# Utilisateur non-root pour la sécurité
RUN addgroup -S fabs && adduser -S fabs -G fabs
COPY --from=builder /app/node_modules ./node_modules
COPY package.json ./
COPY server.mjs ./
COPY index.html ./
RUN mkdir -p /app/data && chown -R fabs:fabs /app
USER fabs
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD wget -qO- http://127.0.0.1:3000/health || exit 1
CMD ["node", "server.mjs"]
