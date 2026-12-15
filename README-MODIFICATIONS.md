# 📋 Réclamations Clients — version Docker (multi-utilisateurs)

Application de gestion des réclamations clients avec suivi par commercial :
**rôles admin/commercial**, base **SQLite** persistante, intégrations **n8n** et **LibreChat**.

---

## 🚀 Démarrage rapide

### Avec Docker (recommandé)

```bash
docker build -t reclamations-app .

docker run -d --name reclamations \
  -p 5000:5000 \
  -v reclamations-data:/app/data \
  -e ADMIN_USERNAME=admin \
  -e ADMIN_PASSWORD='MonMotDePasseFort!' \
  -e RECLAMATIONS_API_KEY='ma-cle-api-longue' \
  -e N8N_WEBHOOK_URL='https://n8n.mondomaine.fr/webhook/reclamations' \
  -e N8N_WEBHOOK_SECRET='secret-partage' \
  reclamations-app
```

Ouvrez [http://localhost:5000](http://localhost:5000) — compte initial : `admin` / mot de passe choisi.

### Sans Docker (Node 22+ requis)

```bash
node server.mjs
```

---

## 👥 Rôles et comptes

| Rôle | Capacités |
|---|---|
| **admin** | Voit tout : gère clients, utilisateurs (commerciaux), supprime des réclamations, import/export |
| **commercial** | Voit **uniquement ses réclamations** : créer, modifier, ajouter des suivis |

Comptes créés au premier démarrage depuis les variables d'environnement :

| Variable | Défaut | Rôle |
|---|---|---|
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` / `ADMIN_NAME` | `admin` / `admin` / Administrateur | admin |
| `COMMERCIAL_USERNAME` / `COMMERCIAL_PASSWORD` / `COMMERCIAL_NAME` | `commercial` / `commercial` / Commercial Démo | commercial |

⚠️ **Changez impérativement `ADMIN_PASSWORD` en production.**
Les autres commerciaux se créent ensuite dans l'onglet **⚙️ Utilisateurs** (admin).

---

## 🔧 Variables d'environnement (toutes optionnelles)

| Variable | Défaut | Description |
|---|---|---|
| `PORT` | `5000` | Port d'écoute du serveur |
| `HOST` | `0.0.0.0` | Adresse d'écoute |
| `DATA_DIR` | `./data` | Dossier de la base SQLite (**monter en volume** pour la persistance) |
| `DEMO_DATA` | `true` | Données de démonstration au premier lancement (`false` en production) |
| `RECLAMATIONS_API_KEY` | *(vide)* | Clé API externe — **sans elle, l'API LibreChat/n8n est désactivée** |
| `N8N_WEBHOOK_URL` | *(vide)* | URL du webhook n8n recevant les événements métier |
| `N8N_WEBHOOK_SECRET` | *(vide)* | Secret envoyé dans l'entête `x-webhook-secret` |
| `ADMIN_*`, `COMMERCIAL_*` | voir ci-dessus | Comptes initiaux |

---

## 🔄 Intégration n8n

Chaque événement métier est envoyé en POST JSON à `N8N_WEBHOOK_URL` (fire & forget),
avec le secret dans l'entête `x-webhook-secret` si définie. Le champ `event` permet
de router dans n8n avec un nœud **Switch** :

| `event` | Déclenché quand | `data` |
|---|---|---|
| `reclamation.creee` | création | `{id, ref, objet, client, commercial, cree_par}` |
| `reclamation.modifiee` | modification (changement de statut…) | `{id, ref, statut, modifie_par}` |
| `reclamation.supprimee` | suppression (admin) | `{id, ref, supprime_par}` |
| `suivi.ajoute` | nouveau commentaire de suivi | `{id, ref, date, txt, auteur}` |
| `client.cree` | création d'un client | `{id, nom, cree_par}` |
| `clients.importes` | import Excel | `{ajoutes, ignores, par}` |
| `utilisateur.cree` | création d'un compte | `{username, role, cree_par}` |

Structure du payload : `{event, source, version, timestamp, data}`.

**Exemple de workflow n8n** : Webhook (POST) → Switch sur `event` →
par ex. sur `reclamation.creee` : envoyer un email/Slack au commercial concerné.

---

## 🤖 Intégration LibreChat

API **lecture seule** `/api/ext/*`, protégée par la clé `RECLAMATIONS_API_KEY`
(entête `Authorization: Bearer <clé>` ou `x-api-key: <clé>`).

| Endpoint | Description |
|---|---|
| `GET /api/ext/stats` | Statistiques globales (totaux, urgentes, taux, répartition par commercial) |
| `GET /api/ext/reclamations?statut=&priorite=` | Liste filtrée des réclamations |
| `GET /api/ext/reclamations/:id` | Détail d'une réclamation + historique de suivi |
| `GET /api/ext/urgentes` | Réclamations Haute priorité non résolues |
| `GET /api/ext/clients` | Liste des clients + nombre de réclamations |
| `GET /api/ext/openapi` | **Spec OpenAPI 3.0** à coller dans LibreChat (Agent Actions) |

**Branchement dans LibreChat** :
1. Créez une Action d'agent avec pour spec : `http://votre-serveur:5000/api/ext/openapi`
2. Authentification : type `Bearer`, valeur = `RECLAMATIONS_API_KEY`
3. L'assistant peut alors répondre à « Quelles réclamations urgentes ? »,
   « Combien de réclamations en cours chez Alpha Industrie ? », etc.

Dans LibreChat avec Docker : l'application doit être sur le même réseau, par ex. dans
`docker-compose.yml` de LibreChat ajoutez le service ou utilisez l'adresse du conteneur
(`http://reclamations-app:5000` si réseau partagé).

---

## 📦 Contenu du dossier

```
reclamations-docker/
├── server.mjs              ← Serveur HTTP + API JSON + SQLite (sans dépendance npm)
├── index.html              ← Interface web (SPA servie par le serveur)
├── Dockerfile              ← Image Docker (node:24-alpine)
├── .dockerignore
├── package.json
├── package-lock.json       ← Généré (aucune dépendance, présent pour compat)
└── README-MODIFICATIONS.md ← Ce fichier
```

## 💾 Persistance des données

La base SQLite est dans `/app/data/reclamations.db` (ou `$DATA_DIR`).
**Montez toujours un volume** : `-v reclamations-data:/app/data`,
sinon les données disparaissent à la recréation du conteneur.

## 🩺 Santé / supervision

`GET /health` → statut, version, uptime, état de la config n8n et de l'API externe.

---

*Modifications possibles : statuts/priorités/types dans les constantes `STATUTS`,
`PRIORITES`, `TYPES` en tête de `server.mjs` ; jours du seuil d'alerte urgente (7)
dans la fonction `stats()`.*
