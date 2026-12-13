FROM node:20-alpine AS deps
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev

FROM node:20-alpine
WORKDIR /app
RUN addgroup -S app && adduser -S app -G app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY server.mjs ./
COPY index.html ./
ENV NODE_ENV=production
ENV PORT=8080
EXPOSE 8080
USER app
CMD ["node", "server.mjs"]
