FROM oven/bun:1 AS dependencies
WORKDIR /app
COPY package.json ./
RUN bun install

FROM oven/bun:1
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY . .
USER bun
EXPOSE 3000
CMD ["bun", "src/main.ts"]
