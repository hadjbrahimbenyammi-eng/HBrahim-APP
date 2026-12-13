# HB Inventaire : modifications

## Ce qui change
- `server.mjs` sert l’application, relaie les appels vers Google Apps Script, prévient n8n et expose un serveur MCP pour LibreChat.
- `index.html` : votre page, avec le relais et le panneau « Variables d’environnement ».

## Variables
| Variable | Rôle |
|---|---|
| `APP_URL` | Adresse publique de l’application |
| `PORT` | Port (3000 par défaut) |
| `GAS_URL` | Lien `/exec` Apps Script |
| `ADMIN_USERS` | Administrateurs, séparés par des virgules (`admin`) |
| `N8N_WEBHOOK_URL` | URL de production du nœud Webhook |
| `N8N_WEBHOOK_SECRET` | Envoyé dans l’en-tête `X-Webhook-Secret` |
| `LIBRECHAT_URL` | Lien affiché dans l’application |
| `MCP_API_KEY` | Clé que LibreChat doit présenter |
| `INV_USER`, `INV_PASS` | Compte utilisé pour les lectures de LibreChat |

## Démarrage
Créez un fichier `.env` (sans guillemets), avec des clés longues et aléatoires, puis :

    docker build -t hb-inventaire .
    docker run -d --name inventaire -p 3000:3000 --env-file .env hb-inventaire

## n8n
Créez un nœud **Webhook** (méthode POST), avec l’authentification « Header Auth » : nom `X-Webhook-Secret`, valeur `N8N_WEBHOOK_SECRET`. Activez le workflow et copiez l’URL de production dans `N8N_WEBHOOK_URL`.

## LibreChat (`librechat.yaml`)
LibreChat et l’application doivent être sur le même réseau Docker. Ajoutez `MCP_API_KEY` au `.env` de LibreChat.

    mcpSettings:
      allowedDomains:
        - "http://inventaire:3000"
    mcpServers:
      inventaire:
        type: streamable-http
        url: http://inventaire:3000/mcp
        headers:
          Authorization: "Bearer ${MCP_API_KEY}"

Si vous avez déjà des `allowedDomains`, ajoutez la ligne à la liste. Redémarrez LibreChat.

## Fichier .env depuis l’application
L’administrateur reçoit la configuration avec de **nouvelles** clés : il faut les installer sur le serveur, n8n et LibreChat pour qu’elles soient actives. L’utilisateur reçoit seulement les adresses et son nom.

## À savoir
- Utilisez HTTPS en dehors d’un réseau local.
- Tout utilisateur de LibreChat qui a accès à cet outil lit les données avec le compte `INV_USER`.
- n8n n’est prévenu que des saisies faites via le serveur (pas en ouvrant le fichier directement, ni avec un autre lien Apps Script que `GAS_URL`).
