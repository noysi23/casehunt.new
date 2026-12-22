# Node 22 нужен для встроенной базы SQLite (node:sqlite). Подходит для Railway, Render, Fly.io и любого сервера с Docker.
FROM node:22-alpine
WORKDIR /app
COPY . .
ENV NODE_ENV=production DATA_DIR=/data
RUN mkdir -p /data
EXPOSE 8788
CMD ["node", "server.js"]
