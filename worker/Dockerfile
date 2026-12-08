FROM node:26-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

FROM node:26-alpine
RUN apk add --no-cache ca-certificates
WORKDIR /app
ENV NODE_ENV=production
COPY --from=deps /app/node_modules ./node_modules
COPY package.json brands.json ./
COPY src ./src
ENV BRANDS_FILE=/app/brands.json
ENV HEALTH_ADDR=:8081
USER node
ENTRYPOINT ["node", "src/cli/worker.ts"]
