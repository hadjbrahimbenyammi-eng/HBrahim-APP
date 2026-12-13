# Inventaire HB V06 — Modifications pour n8n + LibreChat

## 🎯 Objectif
Connecter l'app d'inventaire (fichier HTML original) à **n8n** (automatisation) et **LibreChat** (assistant IA), avec admins/utilisateurs gérés par **variables d'environnement**.

## 🧩 Fichiers

| Fichier | Rôle |
|---|---|
| `index.html` | Ton fichier original `HB-inventaire V06 - 09.html` renommé + bloc d'intégration ajouté |
| `server.mjs` | Serveur Express : statique + proxy n8n + proxy LibreChat + webhook sortant |
| `package.json` | Dépendances Node |
| `Dockerfile` | Image multi-stage non-root |
| `.dockerignore` | Fichiers exclus du build |
| `README-MODIFICATIONS.md` | Ce fichier |

## 🔧 Variables d'environnement

| Variable | Défaut | Description |
|---|---|---|
| `PORT` | `3000` | Port d'écoute du serveur |
| `N8N_URL` | `http://n8n:5678` | URL interne de n8n |
| `LIBRECHAT_URL` | `http://librechat:3080` | URL interne de LibreChat |
| `ADMIN_USERS` | `admin` | Liste CSV des admins |
| `BASIC_USERS` | `user1,user2` | Liste CSV des utilisateurs standard |
| `N8N_WEBHOOK_TOKEN` | `change-me` | Token pour sécuriser les webhooks |

## 🚀 Démarrage rapide

```bash
# 1. Installer
npm install

# 2. Configurer
cp .env.example .env   # (voir variables ci-dessus)
# éditer .env

# 3. Lancer
npm start
# → http://localhost:3000