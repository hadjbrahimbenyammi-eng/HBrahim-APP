# Inventaire multi-dépôts et multi-zones

## Règles
- Chaque utilisateur est affecté au comptage 1 **ou** au comptage 2. Tous peuvent faire le comptage 3.
- Si C1 = C2, l'article est validé. Si C1 ≠ C2, le comptage 3 est exigé et sa valeur devient la quantité finale.
- Comptage à l'aveugle : un compteur ne voit pas les quantités des autres.
- Une fois C1 et C2 saisis, ils sont verrouillés. Seul l'admin peut réinitialiser l'article.

## Variables d'environnement (fichier `.env`)

```env
# Obligatoires
SESSION_SECRET=remplacer_par_openssl_rand_hex_32
ADMIN_USER=admin
ADMIN_PASSWORD=remplacer_mot_de_passe_admin

# Compteurs créés au premier démarrage : nom:motdepasse:role;...
# (mot de passe de 8 caractères minimum, sans ":" ni ";")
USERS=ali:remplacer_mdp1:C1;sara:remplacer_mdp2:C2

# n8n et LibreChat
API_KEY=remplacer_par_openssl_rand_hex_32
N8N_WEBHOOK_URL=http://n8n:5678/webhook/inventaire
N8N_WEBHOOK_SECRET=remplacer_par_openssl_rand_hex_16
```

`PORT` (3000) et `DATA_DIR` (/data) sont facultatifs.
`ADMIN_PASSWORD` est réappliqué à chaque démarrage. `USERS` ne modifie pas un compte existant.

## Lancement
Utilisez le même réseau Docker que n8n et LibreChat (`docker network ls` pour trouver son nom).

```sh
docker build -t inventaire .
docker run -d --name inventaire --restart unless-stopped \
  --env-file .env --network MON_RESEAU -p 3000:3000 \
  -v inventaire-data:/data inventaire
```

En production, placez l'application derrière un proxy HTTPS. Lancez une seule instance (stockage dans un fichier JSON).

## n8n
**Recevoir les événements** : nœud Webhook, méthode POST, chemin `inventaire`, puis activez le workflow.
Vérifiez l'en-tête `x-webhook-secret`. Événements : `comptage3_requis`, `article_valide`.

**Appeler l'application** : nœud HTTP Request avec l'en-tête `Authorization: Bearer <API_KEY>`.

| Méthode | URL | Rôle |
|---|---|---|
| GET | `http://inventaire:3000/api/lignes?statut=C3%20requis` | Lire (filtres `depot`, `zone`, `statut`) |
| GET | `http://inventaire:3000/api/export` | CSV |
| POST | `http://inventaire:3000/api/import` | Importer |

Corps d'import : `{"articles":[{"depot":"Alger","zone":"A1","code":"P001","nom":"Vis","stock":100}]}`

## LibreChat (MCP, lecture seule)
Dans `librechat.yaml` :

```yaml
mcpSettings:
  allowedAddresses:
    - "inventaire:3000"
mcpServers:
  inventaire:
    type: streamable-http
    url: http://inventaire:3000/mcp
    headers:
      Authorization: "Bearer ${INVENTAIRE_API_KEY}"
```

Dans le `.env` **de LibreChat**, mettez `INVENTAIRE_API_KEY` égal à l'`API_KEY` de l'application, puis redémarrez LibreChat.
Si votre `librechat.yaml` utilise déjà `allowedDomains`, ajoutez-y `http://inventaire:3000`.
Toute personne ayant accès à cet outil dans LibreChat voit les quantités de tous les comptages : ne le donnez pas aux compteurs.
