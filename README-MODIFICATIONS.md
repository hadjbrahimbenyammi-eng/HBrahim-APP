# F.A.B.S. Reporting v2 — Guide des modifications (README-MODIFICATIONS.md)

## 1. Qu'est-ce qui change par rapport à la version précédente ?

La **v1** (dossier `D:\Commercial\src\FabsReporting.Web`) était une application **ASP.NET Core 9 / .NET**. La **v2** (ce dossier `fabs-reporting-node`) est une réécriture complète en **Node.js 20**, pensée pour le **déploiement Docker** et l'orchestration avec vos outils existants :

| | v1 (.NET) | **v2 (Node.js) — ce dossier** |
|---|---|---|
| Runtime | ASP.NET Core 9 + `dotnet run` | **Node.js 20 + `server.mjs`** |
| Base de données | SQLite (Microsoft.Data.Sqlite) | **SQLite (better-sqlite3)** — même schéma |
| Frontend | SPA multi-fichiers (`wwwroot/js/*`) | **SPA mono-fichier `index.html`** (zéro dépendance) |
| Déploiement | Script Windows `Demarrer.bat` | **`Dockerfile` multi-stage + `.dockerignore`** |
| Authentification | Cookie ASP.NET + PBKDF2 | **JWT httpOnly + bcrypt** |
| Rôles | `Responsable` / `Commercial` | **`admin` / `user`** |
| n8n | — | **Webhooks sortants + webhook entrant signé** |
| LibreChat | — | **Assistant IA avec contexte KPI** |
| Configuration | `appsettings.json` | **Variables d'environnement (`.env`)** |

Fichiers de la v2 : `server.mjs`, `index.html`, `package.json`, `Dockerfile`, `.dockerignore`, `.env.example`. (Le `package-lock.json` est généré automatiquement par `npm install` au premier build.)

---

## 2. Démarrage

### A. En local (Node.js installé)
```bash
cd fabs-reporting-node
cp .env.example .env          # Windows : copy .env.example .env
npm install                   # génère automatiquement package-lock.json complet (empreintes officielles)
npm start                     # → http://localhost:3000
```
> **Note sur `package-lock.json`** : ce fichier n'est **pas** stocké dans le dépôt (il était auparavant minimal et cassait `npm ci` en Docker : `prebuild-install: not found` → échec de compilation `better-sqlite3`). Il est généré automatiquement par `npm install` (local ou pendant le `docker build`). Le `Dockerfile` installe également `python3 make g++` dans l'étape builder afin que `better-sqlite3` puisse compiler même si aucun binaire précompilé n'est disponible.

### B. Avec Docker (recommandé)
```bash
docker build -t fabs-reporting .
docker run -d --name fabs -p 3000:3000 \
  --env-file .env \
  -v fabs_data:/app/data \
  fabs-reporting
# → http://localhost:3000
```

### C. Docker Compose avec n8n + LibreChat (exemple)
```yaml
services:
  fabs:
    build: ./fabs-reporting-node
    ports: ["3000:3000"]
    env_file: .env
    environment:
      N8N_WEBHOOK_URL: http://n8n:5678/webhook/fabs-entry
      LIBRECHAT_API_URL: http://librechat:3080
    volumes: [fabs_data:/app/data]

  n8n:
    image: n8nio/n8n
    ports: ["5678:5678"]
    volumes: [n8n_data:/home/node/.n8n]

  librechat:
    image: ghcr.io/danny-avila/librechat:latest
    ports: ["3080:3080"]
    volumes: [./librechat.yaml:/app/librechat.yaml]

volumes: { fabs_data: {}, n8n_data: {} }
```

---

## 3. Comptes Admin / User

- Au **premier démarrage**, un compte **admin** est créé depuis les variables d'environnement :
  `ADMIN_USERNAME` (défaut `admin`), `ADMIN_PASSWORD` (défaut `Admin123!`), `ADMIN_EMAIL`.
  → **Changez `ADMIN_PASSWORD` et `JWT_SECRET` avant toute mise en production.**
- Les comptes **user** (commerciaux) sont créés par l'admin dans l'onglet **Utilisateurs** de l'interface, ou via l'API :
  ```bash
  curl -X POST http://localhost:3000/api/users \
    -H "Content-Type: application/json" -b cookies.txt \
    -d '{"fullName":"Lamia","username":"lamia","email":"lamia@fabs.dz","password":"Fabs2026!","role":"user"}'
  ```
- Option `ALLOW_REGISTRATION=true` : les commerciaux peuvent s'inscrire eux-mêmes (rôle `user` uniquement).

**Droits :** `admin` = tous les commerciaux, tableaux de bord consolidés, classement, objectifs, utilisateurs, journal d'intégrations. `user` = uniquement ses propres saisies, ses tableaux de bord et son appréciation (lecture).

---

## 4. Variables d'environnement (récapitulatif)

Toutes détaillées avec commentaires dans **`.env.example`** :

| Variable | Rôle | Défaut |
|---|---|---|
| `PORT` | Port HTTP | `3000` |
| `NODE_ENV` | `production` active les cookies `Secure` | — |
| `JWT_SECRET` | Signature des sessions (**obligatoire en prod**) | aléatoire |
| `JWT_EXPIRES_HOURS` | Durée de session | `12` |
| `ADMIN_USERNAME / ADMIN_EMAIL / ADMIN_NAME / ADMIN_PASSWORD` | Compte admin initial | `admin…/Admin123!` |
| `DB_PATH` | Fichier SQLite | `./data/fabs_reporting.db` |
| `N8N_WEBHOOK_URL` | Webhook **sortant** appelé à chaque saisie | vide |
| `N8N_EVENT_ENTRY_CREATED / N8N_EVENT_CLAIM_CREATED` | Webhooks dédiés saisie / réclamation | vide |
| `N8N_WEBHOOK_SECRET` | Secret partagé (`X-Fabs-Secret`) sortant **et** entrant | vide |
| `N8N_API_KEY` | Clé API n8n (header `X-N8N-API-KEY`) | vide |
| `LIBRECHAT_API_URL` | URL LibreChat (assistant IA) | vide |
| `LIBRECHAT_API_KEY` | Auth LibreChat | vide |
| `LIBRECHAT_MODEL` | Modèle | `gpt-4o-mini` |
| `LIBRECHAT_ASSISTANT_ID` | Assistant LibreChat optionnel | vide |
| `CORS_ORIGIN` | Origines CORS autorisées | `*` |
| `ALLOW_REGISTRATION` | Auto-inscription des users | `false` |

---

## 5. Intégration n8n

### A. Flux sortant : FABS → n8n (à chaque saisie / réclamation)
À chaque création de saisie (formulaire web **ou** webhook entrant), le serveur POSTe en JSON vers `N8N_WEBHOOK_URL` :
```json
{
  "event": "entry",            // ou "claim" pour une réclamation
  "source": "fabs-reporting",
  "timestamp": "2026-12-15T09:00:00.000Z",
  "data": { "id": 42, "entryDate": "2026-12-15", "clientName": "SARL Alpha",
            "channel": "TEL", "purpose": "PC", "amountDA": 80267.17,
            "commercialName": "Lamia", "isClaim": false, "...": "..." }
}
```
En-têtes envoyés : `X-Fabs-Secret: <N8N_WEBHOOK_SECRET>` et `X-N8N-API-KEY: <N8N_API_KEY>` si configurés.
Dans n8n : nœud **Webhook** (méthode POST) → chemin `fabs-entry` → vos automatisations (Slack, e-mail, Google Sheets, suivi réclamations, etc.).

### B. Flux entrant : n8n → FABS (création de saisies par automatisation)
Endpoint : `POST /api/n8n/webhook` — protégé par l'en-tête `X-Fabs-Secret: <N8N_WEBHOOK_SECRET>` (obligatoire si la variable est définie).
```json
{
  "entries": [
    { "entryDate": "2026-12-15", "commercialUsername": "lamia",
      "clientName": "EURL Beta", "channel": "TEL", "purpose": "DEV",
      "amountDA": 450000, "quoteNumber": "FP26-12/0090", "quoteStatus": "EN ATT" }
  ]
}
```
Réponse : `{ "ok": true, "inserted": 1, "events": [{ "ok": true, "id": 1587 }] }`.
Champs acceptés : `entryDate`, `commercialUsername` (ou `commercialId`), `clientName`, `channel` (TEL/COMP), `purpose` (PC/DEV/REL/REC/INF/SUP), `amountDA`, `paymentMethod` (ESP/CHQ/VIRT/DIFF), `quoteNumber`, `orderNumber`, `quoteStatus` (EN ATT/ACCEPTÉ/REFUSÉ), `isClaim`, `claimNature`, `correctiveAction`, `resolutionDelay`, `isClosed`, `observations`. Normalisation automatique des valeurs (accents, majuscules, `/`, etc.).

---

## 6. Intégration LibreChat (assistant IA)

- Endpoint applicatif : `POST /api/ai/chat` `{ "question": "..." }` (authentifié).
- Le serveur transmet la question à LibreChat (`LIBRECHAT_API_URL`) **avec un contexte KPI automatique** du mois courant de l'utilisateur connecté (CA, commandes, devis, réclamations ouvertes, panier moyen).
- Utilisable depuis l'interface (carte **Assistant IA** du tableau de bord, visible par l'admin) ou par API.
- Variables : `LIBRECHAT_API_URL`, `LIBRECHAT_API_KEY`, `LIBRECHAT_MODEL`, `LIBRECHAT_ASSISTANT_ID`.

---

## 7. API (résumé)

| Méthode & route | Rôle | Description |
|---|---|---|
| `POST /api/auth/login` · `logout` · `me` · `change-password` | tous | Authentification JWT cookie |
| `GET/POST/PUT/DELETE /api/users` | **admin** | Gestion Admin/User |
| `GET/POST/PUT/DELETE /api/entries` | tous (isolé par rôle) | Saisies quotidiennes |
| `GET /api/dashboard?periodType=weekly|monthly|quarterly|semiannual&…` | tous (isolé) | KPI 4 périodes + buckets + classement + alertes |
| `GET/PUT /api/targets` | PUT : admin | Objectifs mensuels par commercial |
| `PUT /api/weekly-notes` · `PUT /api/appreciations` | user / admin | Commentaires hebdo · appréciation |
| `POST /api/n8n/webhook` | secret partagé | Entrée de données depuis n8n |
| `POST /api/ai/chat` | tous | Question → LibreChat avec contexte KPI |
| `GET /api/integrations/status` · `/log` | admin | État & journal n8n / LibreChat |
| `GET /health` | public | Health-check Docker |

---

## 8. Données & migration depuis la v1

- Même schéma SQLite (tables `users`, `daily_entries`, `monthly_targets`, `weekly_notes`, `manager_appreciations`) — le fichier `fabs_reporting.db` de la v1 peut être copié tel quel dans le volume `/app/data`.
- Sauvegarde : `docker cp fabs:/app/data/fabs_reporting.db ./sauvegarde.db` (ou snapshot du volume).

## 9. Sécurité — checklist avant production
1. `JWT_SECRET` : longue chaîne aléatoire unique.
2. `ADMIN_PASSWORD` : remplacer `Admin123!`, puis changer le mot de passe depuis l'interface.
3. `N8N_WEBHOOK_SECRET` : secret fort partagé avec n8n.
4. `NODE_ENV=production` (cookies `Secure`) et `CORS_ORIGIN` limité à votre domaine.
5. HTTPS devant l'application (reverse proxy : Traefik / Nginx / Caddy).
