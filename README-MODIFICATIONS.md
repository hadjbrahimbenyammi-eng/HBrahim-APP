# 📋 README-MODIFICATIONS — Inventaire 3 comptages (édition Docker + n8n + LibreChat)

Ce document décrit **les modifications** apportées à l'application d'inventaire pour la
rendre déployable en **Docker** et connectable à **n8n** et **LibreChat**, ainsi que la
liste complète des **variables d'environnement** (dont celles qui génèrent les comptes
admin et utilisateurs).

---

## 1. Structure des fichiers (format demandé)

```
inventaire-docker/
├── .dockerignore            Exclusions de contexte de build Docker
├── Dockerfile               Image Node 24 alpine, healthcheck intégré
├── README-MODIFICATIONS.md  Ce document
├── index.html               Console web complète (SPA monofichier : HTML+CSS+JS)
├── package-lock.json        Verrou npm (projet sans dépendances)
├── package.json             Métadonnées npm (npm start / node server.mjs)
└── server.mjs               Serveur unique : HTTP + API JSON + SQLite + webhooks n8n
```

### Modifications par rapport à la version précédente (server.js / db.js / views.js)

| Avant | Après | Détail |
|---|---|---|
| `server.js` (CommonJS) + `db.js` + `views.js` | **`server.mjs`** (ESM) unique | Tout est fusionné : schéma SQLite, règles métier, routes, sessions, webhooks |
| Pages HTML rendues côté serveur | **`index.html`** : SPA monofichier | Le frontend appelle l'API JSON `/api/*` (même interface, mêmes fonctionnalités) |
| Comptes en dur dans le seed | **Comptes générés par variables d'environnement** | `ADMIN_*`, `COMPTAGE1_*`, `COMPTAGE2_*` (voir §3) |
| Pas d'intégration | **Webhooks n8n sortants** | Chaque événement métier est posté à `N8N_WEBHOOK_URL` (voir §4) |
| Pas d'intégration | **API externe `/api/ext/*` pour LibreChat** | Lecture seule protégée par `INVENTORY_API_KEY` + spec OpenAPI (voir §5) |
| — | `Dockerfile` + `.dockerignore` + `package.json` + `package-lock.json` | Déploiement Docker |

**Les règles métier sont inchangées :** compteur 1 → comptage 1 uniquement, compteur 2 →
comptage 2 uniquement, tout le monde peut faire le comptage 3, comptage 3 **exigé et
autorisé seulement si comptage 1 ≠ comptage 2** (même produit, même zone), C1 = C2 →
validé, quantité retenue = C3 si écart.

---

## 2. Démarrage

### Sans Docker (Node ≥ 22.13 requis — node:sqlite intégré, zéro dépendance npm)

```bash
npm start
# ou : node server.mjs
# ou avec variables :
PORT=5000 INVENTORY_API_KEY=ma-cle node server.mjs
```

### Avec Docker

```bash
docker build -t inventaire-3-comptages .
docker run -d --name inventaire -p 5000:5000 \
  -e INVENTORY_API_KEY=changez-moi \
  -e N8N_WEBHOOK_URL=http://n8n:5678/webhook/inventaire \
  -e ADMIN_PASSWORD=UnMotDePasseSolide \
  inventaire-3-comptages
```

### Exemple docker-compose (à côté de n8n et LibreChat)

```yaml
services:
  inventaire:
    build: ./inventaire-docker
    container_name: inventaire
    environment:
      - PORT=5000
      - INVENTORY_API_KEY=${INVENTORY_API_KEY}
      - N8N_WEBHOOK_URL=http://n8n:5678/webhook/inventaire
      - N8N_WEBHOOK_SECRET=${N8N_WEBHOOK_SECRET}
      - ADMIN_USERNAME=admin
      - ADMIN_PASSWORD=${ADMIN_PASSWORD}
      - COMPTAGE1_USERNAME=compteur1
      - COMPTAGE1_PASSWORD=${COMPTAGE1_PASSWORD}
      - COMPTAGE2_USERNAME=compteur2
      - COMPTAGE2_PASSWORD=${COMPTAGE2_PASSWORD}
      - DEMO_DATA=false            # true au premier essai pour avoir des données d'exemple
    ports:
      - "5000:5000"
    volumes:
      - inventaire_data:/app       # persiste inventaire.db
    networks: [shared]             # même réseau que n8n / LibreChat
    restart: unless-stopped

volumes:
  inventaire_data:

networks:
  shared:
    external: true                 # réseau déjà utilisé par n8n / LibreChat
```

> La base SQLite (`inventaire.db`) est créée dans `/app` au premier démarrage.
> Monte un volume pour la conserver entre les recréations du conteneur.

---

## 3. Variables d'environnement (générées à la création de la base)

### Général

| Variable | Défaut | Description |
|---|---|---|
| `PORT` | `5000` | Port d'écoute du serveur |
| `HOST` | `0.0.0.0` | Interface d'écoute (0.0.0.0 = accessible du réseau) |
| `DEMO_DATA` | `true` | `false` = ne pas créer les dépôts/zones/produits/inventaire de démonstration |

### 🔑 Comptes initiaux (créés uniquement si la base est vide)

| Variable | Défaut | Description |
|---|---|---|
| `ADMIN_USERNAME` | `admin` | Identifiant de l'**administrateur** |
| `ADMIN_PASSWORD` | `admin` | Mot de passe de l'administrateur — **à changer absolument** |
| `ADMIN_NAME` | `Administrateur` | Nom affiché |
| `COMPTAGE1_USERNAME` | `compteur1` | Identifiant du **Compteur 1** |
| `COMPTAGE1_PASSWORD` | `compteur1` | Mot de passe du Compteur 1 |
| `COMPTAGE1_NAME` | `Compteur 1` | Nom affiché |
| `COMPTAGE2_USERNAME` | `compteur2` | Identifiant du **Compteur 2** |
| `COMPTAGE2_PASSWORD` | `compteur2` | Mot de passe du Compteur 2 |
| `COMPTAGE2_NAME` | `Compteur 2` | Nom affiché |

> Ces variables ne s'appliquent **qu'à la première initialisation** (base vide).
> Ensuite, les comptes se gèrent dans la console : **Utilisateurs** (admin).
> Rappel des rôles : Compteur 1 = comptage 1 uniquement ; Compteur 2 = comptage 2
> uniquement ; tout le monde = comptage 3 (écarts) ; admin = tout.

### 🔌 Intégrations

| Variable | Défaut | Description |
|---|---|---|
| `N8N_WEBHOOK_URL` | *(vide)* | URL du webhook **n8n** recevant les événements (ex. `http://n8n:5678/webhook/inventaire`). Vide = désactivé |
| `N8N_WEBHOOK_SECRET` | *(vide)* | Si défini, envoyé dans l'entête `x-webhook-secret` pour authentifier les appels côté n8n |
| `INVENTORY_API_KEY` | *(vide)* | Clé API pour l'**API externe** `/api/ext/*` (LibreChat, n8n, scripts). Vide = API externe désactivée |

---

## 4. Connexion à n8n

### Principe

L'application **envoie un POST JSON** à `N8N_WEBHOOK_URL` à chaque événement métier.
Un seul webhook n8n suffit : routez les événements avec un nœud **Switch** sur `{{ $json.event }}`.

### Événements émis

| `event` | Déclenché quand | Données utiles |
|---|---|---|
| `inventaire.cree` | Création d'un inventaire | `reference`, `depot`, `zones`, `lignes`, `cree_par` |
| `comptage1.saisi` | Saisie d'un comptage 1 | `produit`, `zone`, `quantite`, `utilisateur` |
| `comptage2.saisi` | Saisie d'un comptage 2 | idem |
| `comptage3.saisi` | Saisie d'un comptage 3 (écart arbitré) | idem |
| `ecart.detecte` | C1 ≠ C2 constaté → **comptage 3 requis** | `c1`, `c2`, `comptage3_requis: true` |
| `ligne.validee` | Ligne validée | `quantite_retenu`, `methode` (`c1_egal_c2` ou `comptage3`) |
| `inventaire.cloture` | Clôture de l'inventaire | `total`, `validees`, `date_cloture`, `cloture_par` |

Chaque payload contient aussi : `event`, `source`, `timestamp`, `inventaire_id`, `reference`, `depot`.

### Exemple de payload

```json
{
  "event": "ecart.detecte",
  "source": "inventaire-3-comptages",
  "timestamp": "2026-12-13T10:00:00.000Z",
  "data": {
    "inventaire_id": 1, "reference": "INV-DEMO-001", "depot": "DEP-01",
    "ligne_id": 3, "produit": "PRD-002", "zone": "A1",
    "c1": 80, "c2": 79, "comptage3_requis": true, "utilisateur": "compteur2"
  }
}
```

### Côté n8n

1. Créez un workflow avec un nœud **Webhook** (méthode POST, chemin ex. `inventaire`).
2. Copiez l'URL produite (ex. `http://n8n:5678/webhook/inventaire`) dans `N8N_WEBHOOK_URL`.
3. Si `N8N_WEBHOOK_SECRET` est défini, vérifiez l'entête `x-webhook-secret` dans le workflow
   (nœud IF : `{{ $json.headers['x-webhook-secret'] }}`).
4. Routez avec un nœud **Switch** sur `{{ $json.body.event || $json.event }}` puis ajoutez
   vos actions : notification (Slack/e-mail) sur `ecart.detecte`, génération d'un rapport
   PDF sur `inventaire.cloture`, mise à jour d'un Google Sheet, etc.

### n8n → inventaire (lecture)

Un workflow n8n peut aussi **interroger** l'application via l'API externe : nœud
**HTTP Request** → `GET http://inventaire:5000/api/ext/ecarts` avec entête
`Authorization: Bearer <INVENTORY_API_KEY>`.

---

## 5. Connexion à LibreChat

L'application expose une **API de consultation lecture seule** pour vos assistants
LibreChat (Agents), protégée par la clé `INVENTORY_API_KEY` :

| Endpoint | Description |
|---|---|
| `GET /api/ext/resume` | Résumé de tous les inventaires + liste des écarts |
| `GET /api/ext/inventaires` | Liste des inventaires avec statistiques |
| `GET /api/ext/inventaires/{id}` | Détail complet : lignes, comptages 1/2/3, quantités retenues |
| `GET /api/ext/ecarts` | Lignes en écart (C1 ≠ C2) → comptage 3 requis |
| `GET /api/ext/openapi` | **Spec OpenAPI 3** de ces endpoints (pour Agent Actions) |

Authentification : entête `Authorization: Bearer <INVENTORY_API_KEY>` ou `x-api-key`.

### Brancher un Agent LibreChat (méthode Actions)

1. Dans LibreChat : **Agents → créer/éditer un agent → Add Action**.
2. **Spec URL** : `http://<host-inventaire>:5000/api/ext/openapi`
   (ou `http://inventaire:5000/api/ext/openapi` si même réseau Docker).
3. Authentification de l'action : **API Key → Bearer** avec la valeur d'`INVENTORY_API_KEY`.
4. L'agent peut alors répondre à : « *Quels sont les écarts en cours ?* »,
   « *Donne-moi l'avancement de l'inventaire INV-DEMO-001* », etc.

### Alternative via n8n

LibreChat → Agent avec un outil **n8n** (nœud webhook) → n8n interroge
`/api/ext/*` et renvoie une synthèse. Utile si vous voulez filtrer/formater côté workflow.

---

## 6. API interne (console web)

| Méthode | Endpoint | Rôle requis |
|---|---|---|
| POST | `/api/login`, `/api/logout` | — |
| GET | `/api/me`, `/health` | — |
| GET | `/api/inventaires` | connecté |
| POST | `/api/inventaires`, `/api/inventaires/:id/cloturer` | admin |
| GET | `/api/inventaires/:id`, `/api/inventaires/:id/export` (CSV) | admin |
| GET | `/api/comptage/:id` | connecté |
| POST | `/api/comptage/:id/saisir` | connecté (contrôlé par rôle + règle C3) |
| CRUD | `/api/depots`, `/api/zones`, `/api/produits`, `/api/stocks`, `/api/utilisateurs` | admin |

## 7. Notes

- **Sessions en mémoire** : un redémarrage du conteneur déconnecte les utilisateurs (les données, elles, sont en SQLite).
- **CSRF/CORS** : l'API est prévue pour la console même-origine (cookie `SameSite=Lax`). L'API externe utilise la clé API. Ne pas exposer l'app directement sur Internet sans reverse-proxy HTTPS.
- **Sauvegarde** : sauvegardez régulièrement `inventaire.db` (volume Docker).
- Test santé conteneur : `GET /health` renvoie l'état et rappelle si n8n / API externe sont configurés.
