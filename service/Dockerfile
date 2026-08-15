FROM node:22-alpine

WORKDIR /app

# Copied separately so dependency layers cache across source edits.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src

# node:alpine ships an unprivileged `node` user. The service binds 8000, not a
# privileged port, so there is no reason to run as root.
USER node

EXPOSE 8000
CMD ["node", "src/server.js"]
