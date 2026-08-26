# syntax=docker/dockerfile:1

# --- deps: só instala dependências, cacheável enquanto package.json/bun.lockb não mudam ---
FROM oven/bun:1 AS deps
WORKDIR /app
COPY package.json bun.lock* ./
RUN bun install --frozen-lockfile

# --- runtime ---
# Rodamos o TypeScript-fonte diretamente com `bun run src/main.ts` — sem passo
# de build/transpilação separado. Isso é deliberado, não preguiça: já
# abandonamos ts-node (nas migrations) e o `@nestjs/cli` (nos scripts do
# package.json) exatamente para não ter um segundo executor de TypeScript
# divergindo sutilmente do Bun em como interpreta o `tsconfig.json`. A imagem
# de produção roda com o mesmo runtime que os testes e o dev local — uma
# fonte de verdade de execução, do laptop ao container.
FROM oven/bun:1-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production

COPY --from=deps /app/node_modules ./node_modules
COPY package.json bun.lock* ./
COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts

# Usuário não-root — a imagem oficial do Bun já vem com o usuário `bun`.
USER bun

EXPOSE 3000

CMD ["bun", "run", "src/main.ts"]
