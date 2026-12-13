# ============================================================
# Application d'inventaire — 3 comptages (multi-dépôts / multi-zones)
# Intégrations : n8n (webhooks sortants) + LibreChat (API /api/ext/*)
# ============================================================
FROM node:24-alpine

WORKDIR /app

# Zéro dépendance npm : node:sqlite est intégré à Node 22+/24.
# npm ci est conservé au cas où des dépendances seraient ajoutées plus tard.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev || npm install --omit=dev || true

COPY server.mjs index.html ./

ENV NODE_ENV=production \
    PORT=5000 \
    HOST=0.0.0.0

EXPOSE 5000

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:5000/health || exit 1

CMD ["node", "server.mjs"]
