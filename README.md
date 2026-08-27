# Distributed Wagering Processor

Processador distribuído de apostas (wagering) — teste técnico da Jungle
Gaming. O enunciado completo, na íntegra, está em
[`CHALLENGE-README.md`](./CHALLENGE-README.md); este arquivo é só setup e
comandos. Decisões de design, trade-offs e limitações conhecidas estão em
[`ARCHITECTURE.md`](./ARCHITECTURE.md).

## Stack

- **Runtime**: [Bun](https://bun.sh) 1.x — TypeScript executado direto via
  `bun run`, sem `ts-node` nem etapa de build separada (ver
  [`ARCHITECTURE.md`](./ARCHITECTURE.md) para o porquê).
- **Framework**: NestJS 10
- **ORM**: MikroORM 6 (PostgreSQL)
- **Mensageria**: SQS FIFO (via LocalStack em dev/teste)
- **Observabilidade**: `prom-client` (métricas Prometheus) + `nestjs-pino`
  (logs JSON estruturados)

## Pré-requisitos

- [Docker](https://www.docker.com/) + Docker Compose (caminho recomendado)
- [Bun](https://bun.sh) 1.x instalado localmente (para rodar os testes, que
  não rodam dentro dos containers)

## Subindo tudo com Docker (caminho recomendado)

```bash
docker compose up --build
```

Isso sobe, nesta ordem (via `depends_on` + healthchecks):

1. `postgres` (Postgres 16)
2. `localstack` (SQS FIFO — as filas são criadas automaticamente por
   `docker/localstack/init/`, sem passo manual)
3. `migrate` — roda as 6 migrations e sai (código 0); os serviços de app só
   sobem depois dele terminar com sucesso
4. `app`, `app-2`, `app-3` — três réplicas nomeadas (não `--scale`, ver
   comentário em `docker-compose.yml`), nas portas `3000`/`3001`/`3002`

Cada réplica sobe com o consumer SQS e os dois workers de background
(publicador da outbox, reprocessador de `PENDING_REFERENCE`) rodando dentro
do mesmo processo.

```bash
curl http://localhost:3000/health/live
curl http://localhost:3000/health/ready   # confirma Postgres + SQS alcançáveis
curl http://localhost:3000/metrics        # métricas Prometheus
```

Para subir só a infraestrutura (Postgres + LocalStack + migrations), sem as
réplicas da app — útil para rodar os testes localmente contra containers
reais:

```bash
docker compose up -d postgres localstack migrate
```

## Variáveis de ambiente

Ver [`.env.example`](./.env.example) para a lista completa e o porquê de
cada uma (em especial os DOIS roles de Postgres — `MIGRATOR_DATABASE_URL`
para migrations, `DATABASE_URL` para a aplicação em runtime, com privilégios
deliberadamente diferentes). O `docker-compose.yml` já define tudo que os
serviços `app*`/`migrate` precisam; o `.env.example` é para rodar local,
fora de container.

## Rodando local sem Docker (app apontando para a infra do compose)

```bash
docker compose up -d postgres localstack migrate

cp .env.example .env   # ajuste se necessário
bun install
PORT=3000 bun run src/main.ts
```

## Testes

```bash
bun install

# Unitários (domínio puro — não precisa de banco nem de fila)
bun test src/domain

# Integração (precisa de Postgres + LocalStack reais)
docker compose up -d postgres localstack migrate
DATABASE_URL=postgres://wagering_runtime:runtime_dev_only@localhost:5432/jungle_gaming \
MIGRATOR_DATABASE_URL=postgres://postgres:postgres_dev_only@localhost:5432/jungle_gaming \
SQS_WAGER_TRANSACTIONS_QUEUE_URL=http://localhost:4566/000000000000/wager-transactions.fifo \
SQS_WAGER_TRANSACTIONS_DLQ_URL=http://localhost:4566/000000000000/wager-transactions-dlq.fifo \
SQS_INTEGRATION_EVENTS_QUEUE_URL=http://localhost:4566/000000000000/integration-events.fifo \
AWS_ENDPOINT_URL=http://localhost:4566 AWS_REGION=us-east-1 \
  bun test test/integration

# Concorrência (seção 13 do desafio — mesma infra da integração)
DATABASE_URL=postgres://wagering_runtime:runtime_dev_only@localhost:5432/jungle_gaming \
MIGRATOR_DATABASE_URL=postgres://postgres:postgres_dev_only@localhost:5432/jungle_gaming \
SQS_WAGER_TRANSACTIONS_QUEUE_URL=http://localhost:4566/000000000000/wager-transactions.fifo \
SQS_WAGER_TRANSACTIONS_DLQ_URL=http://localhost:4566/000000000000/wager-transactions-dlq.fifo \
AWS_ENDPOINT_URL=http://localhost:4566 AWS_REGION=us-east-1 \
  bun test test/concurrency

# tsc não é opcional: `bun test` só transpila, não type-checa
./node_modules/.bin/tsc --noEmit
```

`test/concurrency/three-real-instances.smoke.spec.ts` fica de fora do
`bun test test/concurrency` "de fato útil" até as 3 réplicas reais estarem
no ar (é a demonstração literal de "3+ instâncias reais" — ver
[`ARCHITECTURE.md`](./ARCHITECTURE.md#estratégia-de-testes-de-concorrência)):

```bash
docker compose up -d postgres localstack migrate app app-2 app-3
bun test test/concurrency/three-real-instances.smoke.spec.ts
```

Sem os 3 containers no ar, esse arquivo falha rápido com uma mensagem
explicando exatamente o que subir — não um erro de conexão genérico.

### Scripts do `package.json`

| Script | O que faz |
|---|---|
| `bun run start` / `start:dev` | Sobe a app local (`--watch` na segunda) |
| `bun run test:unit` | Só `src/domain` (mesmo conjunto do `bun test src/domain`) |
| `bun run test:integration` | `test/integration`, timeout de 30s |
| `bun run test:concurrency` | `test/concurrency`, timeout de 60s |
| `bun run migration:up/down/pending` | Migrations via API programática do MikroORM (`scripts/migrate.ts`) — não a CLI oficial, ver `ARCHITECTURE.md` |
| `bun run test:load` | Teste de carga contra a API HTTP real (diferencial opcional, seção 14) — ver seção própria abaixo |

## Teste de carga

Diferencial opcional da seção 14 do desafio. Roda contra a API HTTP real
(não chama use cases diretamente) — o mesmo contrato que um provedor de jogo
real usaria. Precisa das 3 réplicas reais no ar:

```bash
docker compose up -d postgres localstack migrate app app-2 app-3
bun run test:load
```

Gera um relatório em `test/load/results/<timestamp>.md` com metodologia,
throughput, latência (p50/p95/p99), taxa de erro, idempotência sob carga
(replay deliberado durante a geração de carga), conflitos de concorrência,
outbox lag e uma reconciliação financeira de todas as wallets envolvidas.
Todo parâmetro (duração, concorrência, tamanho do pool de wallets, saldo da
hot wallet, fração de replay) é configurável por env var — ver o topo de
`test/load/run.ts`. Metodologia completa e a análise do resultado mais
recente estão em [`ARCHITECTURE.md`](./ARCHITECTURE.md#teste-de-carga).

**Antes de rodar**, se o Postgres já tiver sido usado para outros testes na
mesma máquina, esvazie o backlog da outbox para não poluir a métrica de
outbox lag com mensagens antigas de sessões anteriores:

```bash
docker exec <container-do-postgres> psql -U postgres -d jungle_gaming -c "TRUNCATE outbox_messages;"
```

## Referência rápida da API

Contrato completo, incluindo mapeamento de status HTTP e a semântica de
idempotência, está na seção 9 do [`CHALLENGE-README.md`](./CHALLENGE-README.md#9-api-http).

```http
POST   /wallets                                                          # abre uma wallet
GET    /wallets/:walletId
GET    /wallets/:walletId/ledger?cursor=...&limit=50                     # seek pagination
POST   /wallets/:walletId/reconciliation                                 # recalcula saldo a partir do ledger
POST   /wagering/transactions                                            # BET/WIN/LOSS/REFUND/ROLLBACK
GET    /wagering/transactions/:transactionId
GET    /providers/:providerId/wagering/transactions/:externalTransactionId
GET    /health/live
GET    /health/ready
GET    /metrics
```

Exemplo de ponta a ponta (abrir wallet, apostar, consultar):

```bash
WALLET=$(curl -s -X POST localhost:3000/wallets \
  -H 'Content-Type: application/json' \
  -d '{"playerId":"player-1","initialBalance":{"amount":"100.00","currency":"BRL"}}')
WALLET_ID=$(echo "$WALLET" | grep -o '"id":"[^"]*"' | head -1 | cut -d'"' -f4)

curl -s -X POST localhost:3000/wagering/transactions \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: provider-a:tx-1' \
  -d "{\"providerId\":\"provider-a\",\"externalTransactionId\":\"tx-1\",\"playerId\":\"player-1\",\"walletId\":\"$WALLET_ID\",\"roundId\":\"round-1\",\"gameId\":\"fortune-chimp\",\"kind\":\"BET\",\"money\":{\"amount\":\"25.00\",\"currency\":\"BRL\"}}"

curl -s localhost:3000/wallets/$WALLET_ID/ledger
```

## Estrutura do projeto

```
src/
  domain/           puro — zero dependência de ORM/NestJS (Money, Wallet,
                     WagerTransaction, WalletLedgerEntry, Inbox/Outbox)
  application/       use cases + ports (interfaces dos repositórios)
  infrastructure/
    persistence/     entities do MikroORM, mappers domínio<->ORM, repositórios
    messaging/        consumer SQS + client
    workers/          outbox publisher, reprocessador de PENDING_REFERENCE
    observability/    métricas Prometheus (MetricsService)
  interfaces/http/    controllers, DTOs, filtro de exceção, health, métricas
  migrations/         6 migrations SQL escritas à mão
  config/             config da CLI/migrator do MikroORM
scripts/
  migrate.ts          runner de migrations via API programática (não CLI)
test/
  integration/        contra Postgres/LocalStack reais
  concurrency/        seção 13 do desafio — concorrência real
  load/                teste de carga (diferencial opcional, seção 14)
    run.ts             orquestrador — `bun run test:load`
    results/           relatórios gerados, um arquivo por execução
docker-compose.yml     Postgres + LocalStack + migrate (one-shot) + 3 réplicas
Dockerfile             multi-stage, roda bun nativo (sem build separado)
docker/localstack/init/ script que cria as filas FIFO no boot do LocalStack
CHALLENGE-README.md    enunciado original do desafio, na íntegra
ARCHITECTURE.md        decisões de design, trade-offs, limitações conhecidas
```
