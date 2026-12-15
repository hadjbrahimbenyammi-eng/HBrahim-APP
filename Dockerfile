# ============================================================
# Gestion des Réclamations Clients (suivi par commercial)
# Intégrations : n8n (webhooks sortants) + LibreChat (API /api/ext/*)
# ============================================================
FROM node:24-alpine

WORKDIR /app

ENV NODE_ENV=production

# Le projet n'a aucune dépendance npm (node:sqlite est intégré à Node 24).
# `package*.json` copie package.json et, s'il est présent, package-lock.json :
# le build ne bloque donc pas si le fichier de verrouillage est absent.
COPY package*.json ./

# Installation tolérante : npm ci si le lock existe, sinon npm install.
RUN if [ -f package-lock.json ]; then \
      npm ci --omit=dev --no-audit --no-fund \
      || npm install --omit=dev --no-audit --no-fund; \
    else \
      npm install --omit=dev --no-audit --no-fund; \
    fi

COPY server.mjs index.html ./

# Uniquement des réglages non sensibles. Les secrets (ADMIN_PASSWORD, clés API,
# webhook n8n...) sont fournis à l'exécution par la plateforme, jamais en ARG/ENV ici.
ENV PORT=5000 \
    HOST=0.0.0.0 \
    DATA_DIR=/app/data

EXPOSE 5000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||5000)+'/health').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

CMD ["node", "server.mjs"]
