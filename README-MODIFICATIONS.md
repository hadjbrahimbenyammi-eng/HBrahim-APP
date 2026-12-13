# Application Inventaire – Intégration n8n + LibreChat

Application de saisie d'inventaire servie par un serveur Node.js (Express).
Le navigateur n'appelle plus jamais script.google.com : tous les appels passent
par un proxy serveur vers des webhooks n8n.

## Démarrage local
cp .env.example .env
npm install
npm start

## Docker
docker build -t inventaire-app .
docker run --rm -p 8080:8080 --env-file .env inventaire-app
