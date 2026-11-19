FROM node:lts-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:lts-slim
WORKDIR /app
ENV NODE_ENV=production \
    PORT=8788 \
    HOST=0.0.0.0 \
    DATA_DIR=/data
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm install --no-save tsx@4
COPY --from=build /app/dist ./dist
COPY server ./server
COPY shared ./shared
EXPOSE 8788
CMD ["npx", "tsx", "server/index.ts"]
