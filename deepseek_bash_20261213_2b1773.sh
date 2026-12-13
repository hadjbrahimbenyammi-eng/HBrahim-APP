docker build -t inventaire-hb .
docker run -d --name inventaire \
  -p 3000:3000 \
  -e N8N_URL=http://n8n:5678 \
  -e LIBRECHAT_URL=http://librechat:3080 \
  -e ADMIN_USERS=admin,superviseur \
  -e BASIC_USERS=jean,marie,paul \
  -e N8N_WEBHOOK_TOKEN=secret-fort \
  --network mon-reseau \
  inventaire-hb