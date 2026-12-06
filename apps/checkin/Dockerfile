FROM node:24-bookworm-slim AS build
WORKDIR /app
ENV ASTRO_TELEMETRY_DISABLED=1
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=4321
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/scripts ./scripts
COPY --from=build /app/src/lib/ ./src/lib/
RUN mkdir -p /app/data && chown node:node /app/data && chmod 700 /app/data
ENV CHECKIN_DATA_DIR=/app/data
USER node
EXPOSE 4321
CMD ["node", "scripts/run.mjs", "start"]
