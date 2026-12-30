FROM node:22-bookworm-slim
WORKDIR /app
RUN mkdir /data && chown node:node /data
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY mcp/ ./mcp/
COPY server.ts chat-data.ts API.md view.html human.html invite.html admin.html admin.ts setup-admin.ts ./
ENV PORT=3000 BIND_ADDRESS=0.0.0.0 DB_PATH=/data/chat.sqlite
USER node
EXPOSE 3000
CMD ["node", "--experimental-strip-types", "server.ts"]
