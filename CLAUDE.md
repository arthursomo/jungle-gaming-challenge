# CLAUDE.md — Contexto de continuidade do projeto

> Leia este arquivo por inteiro antes de tocar em qualquer código. Ele existe
> porque o trabalho começou numa sessão de chat (claude.ai) e está migrando
> para o Claude Code — o objetivo é continuar com o mesmo padrão de rigor,
> não uma versão mais rápida e mais solta dele.

## 0. O que é isto e como o dono do projeto quer trabalhar

Isto é um teste técnico de vaga (backend, empresa "Jungle Gaming") com prazo
de **3 dias corridos**. O enunciado completo, na íntegra, está em
[`CHALLENGE-README.md`](./CHALLENGE-README.md) — leia-o inteiro antes de
tomar qualquer decisão de design; este `CLAUDE.md` resume e cita partes dele,
mas não o substitui.

O candidato (dono do projeto) vai **defender este código numa entrevista
técnica**. Isso muda como o trabalho deve ser feito:

- **Nunca gere uma solução fechada e entregue pronta.** O candidato revisa
  cada decisão, quer entender o "porquê" de cada escolha não-óbvia, e
  precisa conseguir explicar qualquer linha se for questionado ao vivo.
- **Comentários "inteligentes" são um requisito explícito do candidato**,
  não um nice-to-have: todo trecho de código com uma decisão não-óbvia leva
  um comentário explicando **por que** essa decisão foi tomada (e,
  frequentemente, por que a alternativa óbvia foi descartada) — escrito para
  quem vai ler o código depois, não para o candidato em si.
- **Não adivinhe APIs de bibliotecas.** Antes de usar qualquer método de
  MikroORM, NestJS, etc. cuja assinatura exata você não tem certeza, faça
  `grep`/`view` direto em `node_modules/<pacote>/**/*.d.ts` para confirmar
  a assinatura real. Isso já evitou vários erros nesta sessão (ver seção 6).
- **Teste contra infraestrutura real sempre que possível**, não só mocks —
  principalmente para concorrência (locks, `SKIP LOCKED`, constraints do
  banco). O enunciado exige isso explicitamente (seção 13 do desafio:
  "testes que substituem completamente PostgreSQL e SQS por mocks" é falha
  eliminatória).
- **Corrija a causa raiz, nunca contorne um teste para ele passar.** Nesta
  sessão, um teste de concorrência da outbox "falhava" porque outro arquivo
  de teste deixava dados órfãos na tabela compartilhada — a correção certa
  foi isolar o teste (truncar estado com credencial de admin), não afrouxar
  a asserção. Ver seção 6 para o relato completo.
- **Rode `tsc --noEmit` sempre, além de `bun test`.** `bun test` só
  transpila — não type-checa. Isso já pegou violações reais de
  `exactOptionalPropertyTypes` que os testes sozinhos não pegariam.
- **Depois de qualquer lote de edições, rode a suíte inteira de novo**
  (domínio + integração) antes de seguir em frente. Não acumule mudanças
  não verificadas.
- O candidato pediu, numa revisão específica, um arquivo à parte
  (`REVISAO-QUALIDADE.md`) documentando bugs/comentários incorretos achados
  numa rodada de revisão pontual. Se ele pedir revisões de qualidade
  novamente, considere repetir esse padrão: um arquivo específico, curto,
  citando arquivo+linha+o que estava errado+a correção — não misture com o
  changelog geral do projeto.

---

## 1. Decisões de arquitetura já tomadas (e por quê)

Estas decisões foram discutidas e acordadas com o candidato. Não as
reabra sem motivo forte — se precisar desviar, explique o porquê
explicitamente antes de agir.

### 1.1 Runtime: Bun nativo, sem `ts-node` nem `@nestjs/cli`

O desafio exige Bun 1.x como runtime/package manager/test runner. Em vez de
usar `@nestjs/cli` (que compila via seu próprio toolchain) ou `ts-node` (usado
pela CLI oficial do MikroORM para migrations), **tudo roda `.ts` direto via
`bun run`** — inclusive em produção (`Dockerfile` roda `bun run src/main.ts`,
sem etapa de build separada). Motivo: ter dois executores de TypeScript
diferentes no mesmo projeto (Bun para a app, `ts-node` para migrations, o
compilador do Nest para build) é receita para "funciona no meu ambiente" —
cada um pode interpretar `tsconfig.json` de um jeito sutilmente diferente.
Por isso:
- `scripts/migrate.ts` chama a API programática do `Migrator` do MikroORM
  diretamente (`MikroORM.init()` + `orm.getMigrator().up()/down()`), não a
  CLI oficial.
- `package.json` não tem `@nestjs/cli` nem `@mikro-orm/cli` como dependência.
- `Dockerfile` copia o `src/` direto pra imagem final e roda com `bun run`.

### 1.2 ORM: MikroORM (não TypeORM)

Preferência explícita do enunciado (seção 4). `EntityManager.transactional()`
e `LockMode` explícito casam diretamente com a estratégia de lock escolhida
(ver 1.3).

### 1.3 Concorrência: lock pessimista (`SELECT ... FOR UPDATE`), não optimistic locking

Decisão registrada e testada. O cenário obrigatório da seção 8 (saldo 100,
duas apostas de 80 simultâneas) é resolvido de forma trivial e comprovável
com `SELECT ... FOR UPDATE` na linha da wallet, dentro da transação do use
case: a segunda transação só lê o saldo depois que a primeira committou, e a
rejeição por saldo insuficiente é natural — sem loop de retry, sem
recomputar regras de negócio no meio de um conflito de versão. `version`
(campo do agregado `Wallet`) continua existindo e incrementando a cada
mudança de saldo, mas como trilha de auditoria — não como mecanismo de
controle de concorrência.

**Onde isso vive no código:** `WalletRepositoryPort.findByIdForUpdate()` /
`WalletRepository.findByIdForUpdate()`, usando
`{ lockMode: LockMode.PESSIMISTIC_WRITE }`. Testado e comprovado (não só
compilado) em `test/integration/wallet-repository.concurrency.spec.ts`.

Para os workers concorrentes (reprocessamento de `PENDING_REFERENCE`,
publicação da outbox), a estratégia é `LockMode.PESSIMISTIC_PARTIAL_WRITE`
(`SELECT ... FOR UPDATE SKIP LOCKED`) — múltiplas instâncias dividem o
trabalho pendente sem duplicar nem bloquear umas às outras. Testado em
`test/integration/outbox-repository.concurrency.spec.ts`.

### 1.4 Dois roles de Postgres — não um só

- `wagering_runtime`: o role que a **aplicação** usa em produção. Tem
  `SELECT/INSERT/UPDATE` em `wallets`, `wager_transactions`,
  `inbox_messages`, `outbox_messages`, e **só `SELECT/INSERT`** (sem
  `UPDATE`/`DELETE`/`TRUNCATE`) em `wallet_ledger_entries` — é isso que
  torna a restrição de "ledger append-only" (seção 5, restrição 5, do
  desafio) uma garantia real do banco, não só uma convenção de código.
- O role de **migrations** (superuser local `postgres`, via
  `MIGRATOR_DATABASE_URL`) é quem cria/altera schema e concede os grants
  acima (migration `Migration20260826010500`, a última).
- **Isso já causou um teste falhar de verdade**: tentar `TRUNCATE` numa
  tabela usando a conexão `wagering_runtime` dá `permission denied` — é o
  comportamento correto. A limpeza de estado em testes de integração usa uma
  conexão de admin **separada** (`pg.Client` cru, com `MIGRATOR_DATABASE_URL`),
  nunca a mesma conexão que o teste está exercitando. Ver
  `test/integration/outbox-repository.concurrency.spec.ts`.

### 1.5 Domínio puro, sem decorators de ORM/NestJS

Exigência explícita do desafio (seção 6.1: "o domínio não depende de tipos
monetários do ORM nem de decorators do NestJS"). Por isso existem DUAS
representações para cada agregado: a classe de domínio (`src/domain/**`,
construtor privado + factories estáticas `create`/`from`/`rehydrate`, zero
decorators) e uma **ORM entity** separada e "burra" (`src/infrastructure/
persistence/entities/*.orm-entity.ts`, só decorators do MikroORM, sem lógica).
Um **mapper** (`src/infrastructure/persistence/mappers/*.mapper.ts`) é a
única ponte entre as duas — nenhuma outra classe deveria importar a ORM
entity de um lado nem o domínio do outro lado dessa fronteira.

### 1.6 Referências entre agregados são por ID puro, nunca `@ManyToOne`

Ex.: `WagerTransactionOrmEntity.walletId` é `string`, não uma relação
navegável do MikroORM. Motivo: modelar como relação incentivaria o padrão
`entry.wallet.balance` (carregar o agregado inteiro só pra ler um campo),
quando quase sempre quem produz o lançamento já tem a `Wallet` em mãos. A
integridade referencial real é a FK no schema (migrations), não a navegação
do ORM.

**Efeito colateral real e importante** (ver seção 6.1 abaixo): sem
`@ManyToOne`, o MikroORM não tem como inferir ordem de `INSERT` entre
agregados diferentes que se referenciam. Isso já causou um bug real.

### 1.7 Money: `decimal.js` clonado, nunca `number`

`src/domain/money/money.ts` clona o construtor `Decimal` (`DecimalJs.clone()`)
em vez de usar o `Decimal` global do pacote — porque a configuração do
`decimal.js` é global e mutável; clonar isola o domínio financeiro de
qualquer outra parte do processo que mude `Decimal.set(...)`. Na
persistência, `balance`/`amount` são mapeados como `string` (nunca
`number`) nas ORM entities — ver o comentário em `wallet.orm-entity.ts`.

### 1.8 `exactOptionalPropertyTypes: true` está ativo — de propósito

O `tsconfig.json` está em modo estrito completo, incluindo essa flag pouco
comum. Ela rejeita atribuir `undefined` explicitamente a uma propriedade
opcional (`campo?: T`) a menos que o tipo diga `campo?: T | undefined`
explicitamente. A regra usada neste projeto:
- Se existe um call site **legítimo** onde `undefined` é produzido de
  propósito (ex.: um ternário `kind === Refund ? ref : undefined`), o campo
  vira `?: T | undefined` — widening deliberado, sempre com um comentário
  explicando o call site real.
- Se `undefined` explícito só faria sentido como erro do chamador (ex.:
  `id?: string`, `now?: Date` — parâmetros de override para teste), o campo
  fica `?: T` estrito, sem widening.
- Mappers que leem colunas `NULLABLE` do Postgres sempre convertem
  `row.campo ?? undefined` (o driver retorna `null`, nunca chave ausente).

### 1.9 `payloadHash`: hash canônico determinístico

`src/domain/wager-transaction/payload-hash.ts` — SHA-256 de um JSON com
chaves ordenadas recursivamente, sobre o subconjunto de campos de negócio
(nunca o header `Idempotency-Key`, nunca metadados de transporte). Função
pura, testada isoladamente (ordem de chaves não muda o hash; campo
divergente muda o hash).

---

## 2. Estrutura do projeto

```
src/
  domain/                     — puro, zero dependência de infra/NestJS/ORM
    money/                    Money (value object)
    wallet/                   Wallet (aggregate root) + erros
    wager-transaction/        WagerTransaction (aggregate) + FailureCode + payload-hash
    ledger/                   WalletLedgerEntry (imutável) + erros
    messaging/                InboxMessage, OutboxMessage, IntegrationEvent + 4 eventos concretos
    shared/                   DomainError e as 3 subclasses base (ver seção 4)
  application/
    ports/                    Interfaces dos repositórios (o use case depende disto, não do MikroORM)
    use-cases/                (AINDA NÃO EXISTE — é o próximo passo, ver seção 5)
  infrastructure/
    persistence/
      entities/               ORM entities do MikroORM (*.orm-entity.ts) — só decorators
      mappers/                Ponte domínio <-> ORM entity (*.mapper.ts)
      repositories/           Implementações dos ports, usando MikroORM (*.repository.ts)
  migrations/                 6 migrations escritas à mão (SQL puro via addSql)
  config/
    mikro-orm.config.ts       Config da CLI/migrator (usa MIGRATOR_DATABASE_URL)
scripts/
  migrate.ts                  Runner de migrations via API programática (up/down/pending)
test/
  integration/                Contra Postgres real (não mocks) — ver seção 1 e 6
docker-compose.yml             Postgres + LocalStack (SQS FIFO) + migrate (one-shot) + 3 réplicas da app
Dockerfile                     Multi-stage, roda bun nativo
docker/localstack/init/        Script que cria as filas FIFO no boot do LocalStack
CHALLENGE-README.md            O enunciado original do desafio, na íntegra
REVISAO-QUALIDADE.md           Log de uma revisão de qualidade pontual (ver seção 0)
```

---

## 3. Status atual — o que está pronto, testado e verificado

**Tudo abaixo foi verificado nesta sessão: `tsc --noEmit` limpo (modo
estrito completo) + suíte de testes passando, rodada mais de uma vez para
confirmar ausência de flakiness.**

### Camada de domínio — completa
- `Money`, `Wallet`, `WalletLedgerEntry`, `WagerTransaction` (máquina de
  estados completa), `FailureCode` (taxonomia da seção 7.2), `InboxMessage`,
  `OutboxMessage`, `IntegrationEvent` + os 4 eventos concretos mínimos
  (`WagerTransactionProcessed`, `WagerTransactionRejected`,
  `WalletBalanceChanged`, `WagerTransactionPendingReference`).
- **80 testes unitários passando** (`bun test src/domain`), cobrindo: escala
  e validação de `Money`; invariantes de `Wallet` (incluindo o cenário
  obrigatório da seção 8 em memória); transições de estado de
  `WagerTransaction`; direção de ledger de `ROLLBACK` (inversa da
  referência); hash canônico do payload; ciclo de vida de inbox/outbox
  incluindo backoff exponencial; default de round/game em `createOpening()`.

### Migrations — completas, testadas contra Postgres real
6 migrations (`src/migrations/Migration202608260100{00,10,20,30,40,50}.ts`):
1. `wallets` (UNIQUE player+currency, CHECK saldo ≥ 0)
2. `wager_transactions` (UNIQUE provider+external_id, UNIQUE idempotency_key,
   CHECK kind/status válidos, CHECK referência exigida só para REFUND/ROLLBACK,
   índice parcial para o worker de PENDING_REFERENCE)
3. `wallet_ledger_entries` (CHECK de aritmética balanceBefore±amount=balanceAfter,
   CHECK amount > 0)
4. `inbox_messages` (PK composta consumer_name+message_id)
5. `outbox_messages` (JSONB, índice parcial para claim de mensagens due)
6. Role `wagering_runtime` + grants restritos (ver seção 1.4)

Todas testadas com `up`, `down` completo, `up` de novo — e as CHECK
constraints e os grants restritos foram testados com **tentativas reais de
violação** (não só lidos no código): saldo negativo, wallet duplicada,
REFUND sem referência, aritmética de ledger errada, status inconsistente com
failure_code — todas rejeitadas pelo Postgres. `UPDATE`/`DELETE` no ledger
como `wagering_runtime` → `permission denied`, confirmado na prática.

### Camada de infraestrutura — completa para os 5 agregados
Entities ORM, mappers e repositórios (com ports em `application/ports/`)
para: `Wallet`, `WagerTransaction`, `WalletLedgerEntry`, `InboxMessage`,
`OutboxMessage`. Padrão consistente em todos: métodos que participam de uma
transação de negócio recebem o `EntityManager` ativo como parâmetro
explícito (nunca abrem transação própria) — quem possui a fronteira da
transação é sempre quem chama (futuramente, o use case).

### Camada de aplicação — completa (2 use cases)
- `ProcessWagerTransactionUseCase` (seção 5) — o coração do sistema.
- `OpenWalletUseCase` — abertura de wallet (POST /wallets), com a cadeia de
  FK wallets → wager_transactions → wallet_ledger_entries.

Ambos seguem o mesmo formato: fast-path de idempotência fora de transação,
`em.transactional(cb, { clear: true })` para o caminho real, catch de
`UniqueConstraintViolationException` para a corrida de duas requisições
concorrentes idênticas. Ver seção 5 para o racional completo.

### Camada de interface HTTP — bootstrap + wallets + wagering (seção 9)
`src/main.ts` + `src/app.module.ts` existem e sobem de verdade. Rotas
mapeadas: `POST /wallets`, `GET /wallets/:walletId`, `GET
/wallets/:walletId/ledger` (paginação por cursor real — seek pagination por
`(created_at, id)`, não OFFSET), `POST /wagering/transactions`, `GET
/wagering/transactions/:transactionId`, `GET
/providers/:providerId/wagering/transactions/:externalTransactionId`, `GET
/health/live`, `GET /health/ready`. `HttpExceptionFilter`
(`src/interfaces/http/common/http-exception.filter.ts`) normaliza TODO erro
— `DomainError` e erros nativos do Nest (`ValidationPipe`, 404 de rota) — no
mesmo envelope `{failureCode, message}`. `NoopAuthGuard` registrado
globalmente (ponto de extensão documentado, seção 8: autenticação não
implementada de propósito).

**Mapeamento HTTP decidido** (seção 9 pede clareza e consistência, não uma
tabela específica): 200 processado/replay idempotente, 202
`pendingReference`, 422 rejeitado por regra de negócio (com `failureCode` no
corpo), 404 wallet/transação não encontrada (inclusive `walletPlayerMismatch`
— nunca revela que um walletId pertence a outro player), 409 conflito de
idempotência ou wallet duplicada, 400 payload malformado ou header
`Idempotency-Key` ausente.

Verificado com requisições HTTP reais via `curl` contra o app rodando
(`bun run src/main.ts`) + Postgres do Docker — não só testes automatizados:
todo caminho feliz e de erro dos dois controllers, nas duas idas. Um bug só
apareceu assim (não em `tsc` nem em `bun test`, que nunca fazem uma
requisição HTTP de verdade): o handler de `POST /wagering/transactions`
saía com o 201 padrão do Nest para POST em vez do 200 pretendido —
corrigido com `@HttpCode(HttpStatus.OK)` explícito.

### Consumer SQS — `wager-transactions.fifo` (concluído, seção 10)
`src/infrastructure/messaging/wager-transactions.consumer.ts` — reusa o
MESMO `ProcessWagerTransactionUseCase` da entrada HTTP (exigência explícita
da seção 10). Dedup em duas camadas: inbox por `(consumerName, messageId de
NEGÓCIO — não o MessageId de transporte do SQS)`, mais o `idempotencyKey` já
garantido pelo use case. Erro de parsing/`DomainError` → DLQ direto (não
espera os 5 reenvios naturais); qualquer outro erro → não faz ack, deixa o
`RedrivePolicy` da fila (`maxReceiveCount=5`, já provisionado pelo script de
init do LocalStack) resolver sozinho — não reimplementamos contagem de
tentativas. `app.enableShutdownHooks()` + `OnApplicationShutdown` param de
pegar lotes novos e esperam o lote atual terminar.

Dois bugs reais só apareceram rodando isso de verdade contra o LocalStack
(nenhum dos dois é pego por `tsc` nem por um teste com mock):
1. Fora de uma requisição HTTP não existe `RequestContext` (o middleware que
   `MikroOrmModule.forRoot()` registra só cobre rotas HTTP) — a
   `EntityManager` injetada recusava qualquer operação com `ValidationError:
   Using global EntityManager instance methods... is disallowed`. Corrigido
   envolvendo o tratamento de cada mensagem em `RequestContext.create(this.em,
   ...)`.
2. Um `AbortController` para cancelar o long poll no shutdown (evitar até 20s
   de espera) corrompia algo na camada HTTP do Node/AWS-SDK: depois de UM
   abort, todo `ReceiveMessageCommand` seguinte no mesmo processo — mesmo de
   um `SQSClient` novo — parava de receber mensagens, sem erro nenhum.
   Reproduzido de forma consistente com um teste real subindo múltiplos
   consumers. Em vez de perseguir um bug de SDK, abandonamos o abort e
   reduzimos o long poll pra 5s — pior caso de shutdown vira 5s (era até
   20s), folgado em qualquer grace period de orquestrador (Kubernetes usa
   30s por padrão). Confirmado na prática: `docker compose stop app` levou
   2.1s de ponta a ponta, log mostrando `signal=SIGTERM`.

3 testes de integração próprios (BET válida processada, redelivery do mesmo
messageId não duplica o débito, mensagem malformada vai direto pra DLQ) —
cada um isolado dando `PurgeQueueCommand` nas duas filas no `beforeEach`
(mesma fila real é compartilhada entre testes; não existe "TRUNCATE" pra
SQS).

### Testes de integração — 28 passando, contra Postgres real
- `wallet-repository.concurrency.spec.ts`: cenário obrigatório da seção 8
  (duas apostas de 80 contra saldo de 100, concorrência real) + wallets
  diferentes não se bloqueiam.
- `outbox-repository.concurrency.spec.ts`: dois publishers concorrentes
  nunca pegam a mesma linha (`SKIP LOCKED` real, duas transações
  sobrepostas de verdade via `em.transactional()` + sincronização por
  promises).
- `full-bet-flow.spec.ts`: ensaio do fluxo completo de uma BET (lock da
  wallet + débito + ledger + WagerTransaction + 2 eventos na outbox, tudo
  atômico) — o rascunho que o use case real formalizou.
- `process-wager-transaction.use-case.spec.ts` (10 testes): BET
  sucesso/saldo insuficiente, LOSS, REFUND feliz/pending-reference/já-
  revertida, idempotência replay/conflito, wallet not-found/player-mismatch.
- `open-wallet.use-case.spec.ts` (4 testes): saldo zero, saldo positivo com
  OPENING+ledger+eventos, conflito de (player, currency), mesma wallet em
  moedas diferentes não conflita.
- `wallet-ledger-entry-repository.pagination.spec.ts` (3 testes): seek
  pagination por cursor sem pular/repetir linhas, primeira página sem
  cursor, default de `limit`.
- `wager-transactions.consumer.spec.ts` (3 testes): ver seção do consumer
  SQS acima.
- `outbox-publisher.worker.spec.ts` (2 testes): publica e marca publicada,
  não republica uma mensagem já publicada. Trunca `outbox_messages` via
  conexão de admin no `beforeAll` (lição 6.3) — sem isso, o worker reivindica
  também o backlog deixado por outros arquivos de teste.
- `pending-reference-reprocessor.worker.spec.ts` (2 testes): resolve uma
  REFUND presa assim que a referência passa a existir, rejeita com
  `REFERENCE_NOT_FOUND` depois do TTL.

### Docker / infraestrutura local
`docker-compose.yml`, `Dockerfile`, script de init do LocalStack — validados
de ponta a ponta numa sessão posterior, já com Docker Desktop disponível.
`docker compose up postgres localstack migrate` sobe limpo: `migrate` sai
com código 0 depois de aplicar as 6 migrations, `postgres` e `localstack`
ficam `healthy`. Essa primeira execução real encontrou e corrigiu 2 bugs que
`tsc`/`bun test` não podiam pegar (nenhum dos dois exercita Docker):
1. `Dockerfile` não copiava `scripts/` para a imagem de runtime — o serviço
   `migrate` (`bun run scripts/migrate.ts up`) falhava com "Module not
   found". Corrigido com `COPY scripts ./scripts`.
2. O healthcheck do `localstack` grepava `"sqs": "available"`, mas o
   LocalStack 3.8.1 reporta `"sqs": "running"` em `/_localstack/health` — o
   serviço nunca ficava `healthy`, o que travaria pra sempre os serviços
   `app*` (que têm `depends_on: localstack: condition: service_healthy`).

Os serviços `app`/`app-2`/`app-3` **agora buildam e sobem** (`docker compose
up app --build`) — `src/main.ts` existe desde a sessão em que a API HTTP foi
implementada. Testado de ponta a ponta: build limpo, `GET /health/ready`
respondendo via a porta mapeada, e `docker compose stop app` confirmando
shutdown gracioso real (SIGTERM de verdade, container Linux) em 2.1s.

### Camada de aplicação — use case `ProcessWagerTransaction` (concluído)
`src/application/use-cases/process-wager-transaction.use-case.ts` — ver
seção 5 para o design completo. `tsc --noEmit` limpo, 10 testes de
integração próprios passando (`test/integration/process-wager-transaction.use-case.spec.ts`,
rodados duas vezes) cobrindo BET (sucesso/saldo insuficiente), LOSS, REFUND
(feliz/pending-reference/já-revertida), idempotência (replay/conflito) e
validação de wallet (not-found/player-mismatch).

### Workers de background — outbox publisher + PENDING_REFERENCE (concluídos)
`src/infrastructure/workers/outbox-publisher.worker.ts` (seção 11) e
`pending-reference-reprocessor.worker.ts` (seção 7.1). Os dois seguem o
mesmo formato: uma instância por processo, loop de polling com sleep
interrompível em passos de 500ms (não `AbortController` — ver lição 6.10),
`RequestContext.create()` por ciclo (lição 6.9).

- **Outbox publisher**: reivindica linhas devidas (`claimDue`,
  `FOR UPDATE SKIP LOCKED`), publica em `integration-events.fifo` agrupado
  por `aggregateId` (walletId, preserva ordem por wallet), marca publicada
  ou agenda retry (backoff exponencial já modelado em `OutboxMessage`). Sem
  DLQ nem limite de tentativas de propósito — diferente do consumer de
  entrada, este evento é NOSSO; backoff pra sempre é a garantia certa, não
  "desiste depois de N".
- **Reprocessador de PENDING_REFERENCE**: reivindica transações mais velhas
  que 30s (backoff), tenta resolver de novo, rejeita com
  `REFERENCE_NOT_FOUND` depois de 15 minutos (TTL, não contagem de
  tentativas — seção 7.1 permite qualquer um dos dois; TTL evita precisar de
  uma coluna nova, `createdAt` já existe). Exigiu extrair a lógica de
  resolução de referência + aplicação de saldo do
  `ProcessWagerTransactionUseCase` para um método compartilhado
  (`resolveAndApply`), chamado tanto por `execute()` (transação nova) quanto
  por `retryPendingReference()` (transação existente, reusa o `trxEm` já
  aberto pelo worker — abrir uma transação própria aqui deadlockaria contra
  o lock que o `claimDuePendingReferences` do worker já segura).

Verificado subindo o app de verdade: os dois workers convergiram sozinhos um
backlog real de linhas velhas acumuladas de testes manuais anteriores nesta
sessão. `docker compose stop app` com os 3 componentes de fundo rodando
(consumer SQS + 2 workers) — shutdown em 1.55s.

### Health check de SQS + bug real corrigido no filtro de exceção
`SqsHealthIndicator` (`src/interfaces/http/health/sqs.health-indicator.ts`)
fecha a lacuna que faltava em `/health/ready` (só Postgres antes). Dois bugs
reais achados derrubando o LocalStack de propósito e testando, não por
inspeção:
1. Devolver `getStatus(key, false, ...)` sem LANÇAR não é suficiente —
   `HealthCheckService.check()` do Terminus só reconhece falha via
   `HealthCheckError` lançado; sem isso, `/health/ready` respondia 200 "ok"
   com o SQS silenciosamente marcado "down" dentro do corpo.
2. Depois de corrigir isso, o `HttpExceptionFilter` global (que normaliza
   toda resposta de erro pro envelope `{failureCode, message}`) reduzia o
   corpo estruturado do Terminus (`{status, info, error, details}` — qual
   indicador falhou e por quê) pra um `HTTP_503` genérico. Certo pra erros
   de API de negócio, ativamente ruim pra quem depende do corpo de um health
   check pra diagnosticar o quê está fora do ar. Corrigido reconhecendo o
   formato do Terminus e deixando passar sem reembrulhar.

### Endpoint de reconciliação (concluído)
`POST /wallets/:walletId/reconciliation` (seção 9) —
`ReconcileWalletUseCase` recalcula o saldo percorrendo o ledger inteiro em
páginas (mesmo cursor de seek pagination do `GET .../ledger`, não uma query
sem limite) e compara com o saldo armazenado. Só leitura — divergências são
logadas (nível erro) e relatadas na resposta, nunca corrigidas
automaticamente (exigência explícita da seção 9). 4 testes de integração
(`reconcile-wallet.use-case.spec.ts`): saldo consistente, divergência
detectada com o sinal certo, wallet inexistente, sequência CREDIT/DEBIT
somada corretamente.

### Testes de concorrência da seção 13 (concluídos) — `test/concurrency/`

**Decisão de arquitetura tomada explicitamente com o candidato** (não
assumida sozinha): os 4 cenários que ainda faltavam (50 requisições
idênticas em paralelo, ≥3 instâncias, worker morto entre commit e ack,
reinício com prova de consistência — os outros 4 da seção 13 já estavam
cobertos por testes existentes, ver abaixo) rodam como **múltiplas
instâncias simuladas no mesmo processo** (forks de `EntityManager`
separados, conexões independentes do pool) contra Postgres/LocalStack
reais — não Docker orquestrado de verdade para a suíte principal. O
racional: as garantias sendo testadas (lock de linha, `SKIP LOCKED`,
constraint UNIQUE, idempotência, segurança de redelivery) são inteiramente
do Postgres/SQS, que não distinguem chamadores por processo do SO —
simular múltiplas instâncias no mesmo processo prova exatamente a mesma
coisa que containers separados provariam, sem a flakiness que orquestração
real de Docker introduz (corrida de startup, timing de health check,
matar processo no instante exato certo). Vale citar isso na entrevista se
perguntarem por que não é tudo em containers separados.

- `fifty-parallel-identical-requests.spec.ts`: 50 submissões idênticas
  concorrentes → exatamente 1 débito, as outras 49 resolvidas via
  `idempotentReplay`/a recorrência de `UniqueConstraintViolationException`.
  Achou um bug real no PRÓPRIO teste (lição 6.4 de novo): idempotencyKey
  fixo colidia com uma linha já commitada de uma execução anterior (com
  walletId diferente — um conflito de payload genuíno, não um acidente do
  test runner) — corrigido randomizando por execução.
- `worker-killed-before-ack.spec.ts`: sobrescreve o `ack()` privado de UMA
  instância do consumer pra nunca confirmar (indistinguível, do ponto de
  vista do SQS, de o processo morrer ali) depois que a transação já
  commitou de verdade; uma SEGUNDA instância, sem nenhum patch, pega a
  redelivery real do SQS (espera de verdade o VisibilityTimeout de 30s
  expirar) e confirma via a linha de inbox — não só ausência de duplo
  débito — que o dedup foi o que realmente evitou a duplicata.
- `restart-consistency.spec.ts`: fecha a instância de MikroORM inteira
  (`orm.close(true)` — derruba o pool, descarta qualquer estado em memória)
  e abre uma nova do zero; prova que uma linha `PENDING_REFERENCE` criada
  ANTES sobrevive e é retomada por uma instância NOVA do worker depois, e
  reconcilia `wallet.balance` contra o ledger com o invariante exato da
  seção 13.
- `three-real-instances.smoke.spec.ts`: complementar, NÃO faz parte do
  `bun run test:concurrency` padrão — exige
  `docker compose up -d postgres localstack migrate app app-2 app-3`
  primeiro (falha com mensagem clara se não estiverem no ar). É a
  demonstração LITERAL de "3+ instâncias reais": manda a mesma operação
  idempotente pros 3 containers de verdade ao mesmo tempo. Verificado 3x
  contra os containers reais.

Os outros 4 cenários da seção 13 já estavam cobertos antes desta sessão:
disputa de saldo na mesma wallet e wallets diferentes em paralelo
(`wallet-repository.concurrency.spec.ts`), dois publishers na mesma outbox
(`outbox-repository.concurrency.spec.ts`), ROLLBACK/REFUND antes da
referência (`process-wager-transaction.use-case.spec.ts` +
`pending-reference-reprocessor.worker.spec.ts`).

### Métricas Prometheus — `GET /metrics` (concluído, seção 12)

`src/infrastructure/observability/metrics.service.ts` cobre as 7 categorias
mínimas exigidas pela seção 12 (`CHALLENGE-README.md`): transações por
status (`wager_transactions_processed_total{outcome,kind}`), duplicatas
detectadas (`duplicate_requests_total{source}`, `source` ∈
{idempotency_key, inbox}), retries (`retries_total{component}`, `component`
∈ {outbox_publisher, pending_reference_reprocessor}), mensagens em DLQ
(`sqs_dlq_messages_total`), conflitos de lock
(`concurrent_write_conflicts_total{context}`, `context` ∈ {wager_transaction,
wallet_open, inbox} — os 3 pontos onde o código já captura
`UniqueConstraintViolationException` como a corrida esperada de
idempotência), outbox lag (`outbox_publish_lag_seconds`, histograma) e
latência de processamento (`wager_transaction_processing_duration_seconds{outcome}`,
histograma).

**Decisão de API** (verificada em `node_modules/prom-client/index.d.ts` e
`lib/metric.js` antes de escrever qualquer código, não adivinhada):
`MetricsService` cria sua PRÓPRIA `Registry` (não o `register` global que o
`prom-client` usa por padrão quando `registers` não é passado no construtor
de cada métrica) — evita colisão de "metric already registered" quando
testes instanciam múltiplas cópias de `MetricsService` no mesmo processo bun
(mesmo padrão de isolamento já usado pelos testes de concorrência, seção
6.3). Um único `ObservabilityModule` (`providers/exports: [MetricsService]`)
é importado por `ApplicationModule`, `MessagingModule`, `WorkersModule` e
`HttpInterfaceModule` — como módulos do Nest são singletons no grafo de DI,
os 4 acabam injetando a MESMA instância, então métricas incrementadas por um
worker aparecem no `/metrics` exposto pelo HTTP. Verificado de ponta a
ponta, não só compilado: com os 3 containers reais (`app`/`app-2`/`app-3`)
no ar, `curl :3000/metrics` mostrou `retries_total` populado pelo
`PendingReferenceReprocessorWorker` e `outbox_publish_lag_seconds` populado
pelo `OutboxPublisherWorker`; abrir uma wallet + processar um BET + repetir
a mesma requisição (replay) via HTTP incrementou
`wager_transactions_processed_total{outcome="processed"}`,
`{outcome="idempotentReplay"}` e `duplicate_requests_total{source="idempotency_key"}`
exatamente como esperado.

`MetricsController` usa `@Header('Content-Type', Registry.PROMETHEUS_CONTENT_TYPE)`
em vez de `@Res()` + `Response` do Express — decisão deliberada: nem
`express` nem `@types/express` são dependência direta deste projeto (só
chegam transitivamente via `@nestjs/platform-express`, sem `.d.ts` própria
instalada), e acoplar o controller a esses tipos só para um header estático
não valeria a pena.

Instrumentar os use cases/consumer/workers exigiu adicionar `MetricsService`
como dependência de construtor em `ProcessWagerTransactionUseCase`,
`OpenWalletUseCase`, `WagerTransactionsConsumer`, `OutboxPublisherWorker` e
`PendingReferenceReprocessorWorker` — todos instanciados manualmente (sem DI
do Nest) em 8 arquivos de teste (`test/integration/*.spec.ts` e
`test/concurrency/*.spec.ts`), que precisaram de um `new MetricsService()`
extra em cada call site. Efeito colateral bom: isso forçou rodar a suíte
inteira de novo e revelou 2 bugs de teste PRÉ-EXISTENTES, sem relação com
métricas — dois testes com sleeps deliberados de 6s/20s sem `it(...,
timeout)` explícito no `outbox-publisher.worker.spec.ts` e
`wager-transactions.consumer.spec.ts` (o `afterEach` deste último também
sofria disso: `onApplicationShutdown()` do consumer espera até
`RECEIVE_WAIT_TIME_SECONDS`=5s, uma corrida apertada contra o timeout padrão
de hook do bun test, também 5s) — corrigidos com timeouts explícitos, não
descobertos por este trabalho de métricas em si, mas achados por rodar a
suíte de novo depois de qualquer lote de edições, como manda a seção 0.

### Logs estruturados em JSON — `nestjs-pino` (concluído, seção 12)

`src/app.module.ts` importa `LoggerModule.forRoot({ pinoHttp: {...} })` e
`src/main.ts` faz `app.useLogger(app.get(Logger))` (com `bufferLogs: true`
no `NestFactory.create()`, o par documentado pelo próprio nestjs-pino).

**Descoberta que definiu o design inteiro** (lida em
`@nestjs/common/services/logger.service.js`, não assumida): `Logger.log()/
error()/...` de QUALQUER `new Logger(contexto)` já existente no código —
consumer, os 2 workers, os 2 use cases que já logavam algo — delega para uma
referência ESTÁTICA (`Logger.staticInstanceRef`) compartilhada por TODAS as
instâncias da classe. Isso significa que `app.useLogger()` upgrada TODO log
já escrito no projeto para JSON estruturado sem tocar em nenhum desses
arquivos — só os pontos onde valia a pena acrescentar os campos de
correlação (`correlationId`/`messageId`/`transactionId`/`walletId`/
`providerId`) precisaram de edição.

**Correlação HTTP unificada com o log de acesso, não um id paralelo**:
`genReqId` (config do pino-http) honra um `x-correlation-id` de entrada ou
gera `randomUUID()` — nunca o contador inteiro padrão do pino-http (reinicia
a cada processo; com 3+ réplicas, colidiria entre instâncias). Os dois
handlers de escrita (`WalletsController.openWallet()`,
`WageringController.submit()`) leem esse MESMO `req.id` (via `@Req() req:
IncomingMessage` — o campo `.id` existe por causa da augmentation de módulo
ambiente que o próprio `pino-http/index.d.ts` declara para `http.IncomingMessage`)
e passam como `correlationId` do `EventContext`, em vez de um `randomUUID()`
desacoplado como antes — o mesmo id aparece no log de acesso automático
(`"msg":"request completed"`) E no log de negócio (`"msg":"Wager transaction
rejected"`), verificado batendo as duas linhas de log lado a lado contra o
container real.

**`quietReqLogger: true` foi uma correção, não a config inicial**: sem essa
opção (confirmado lendo `pino-http/logger.js`), o logger ambiente que o
`AsyncLocalStorage` do nestjs-pino propaga para QUALQUER log emitido durante
uma requisição carrega o objeto `req` INTEIRO (headers, IP, url) de novo em
cada linha — só a linha dedicada de "request completed" deveria ter esse
detalhe. `customAttributeKeys: { reqId: 'correlationId' }` sozinho não
resolve isso (só renomeia um campo que só existe com `quietReqLogger`
ativo) — descoberto testando contra o container real e vendo o `req`
duplicado em toda linha, não por inspeção do código.

**Sem dados sensíveis/payload financeiro** (exigência explícita da seção
12): o serializer padrão do pino-http nunca inclui o corpo da requisição
(só método/url/headers/status) — nenhum `money`/saldo passa pelo log
automático de acesso. Nos logs de negócio adicionados manualmente (use case
principal, os 2 workers, o consumer, `ReconcileWalletUseCase`), só ids
(`correlationId`/`messageId`/`transactionId`/`walletId`/`providerId`) e
`failureCode` — nunca `command.money`. A única exceção deliberada é o log de
divergência de `ReconcileWalletUseCase` (saldo armazenado vs. calculado):
expor os TRÊS valores ali é o propósito inteiro daquele alerta, não um
payload de requisição vazando.

**Verificado de ponta a ponta contra o container real**, não só compilado:
`docker logs` confirmando (1) bootstrap inteiro em JSON desde a primeira
linha (graças ao `bufferLogs`), (2) `POST /wagering/transactions` com saldo
insuficiente produzindo `{correlationId, providerId, walletId,
transactionId, failureCode, msg:"Wager transaction rejected"}` com o MESMO
`correlationId` da linha de acesso HTTP correspondente, (3) uma mensagem SQS
real enviada com `@aws-sdk/client-sqs` direto para a fila do LocalStack,
reentregue com o mesmo `messageId`, produzindo `{correlationId, messageId,
walletId, providerId, msg:"Message already processed..."}` no consumer
rodando dentro do container. `docker compose stop app` continua em ~3s
(shutdown gracioso não regrediu).

Como nenhum teste (`test/integration`, `test/concurrency`) instancia
`AppModule`/`NestFactory` — todos constroem use cases/workers/consumer
diretamente via `new X(...)` — nada disso tocou nenhum arquivo de teste;
`Logger.staticInstanceRef` continua o `ConsoleLogger` padrão durante
`bun test`, que já lida com objetos como primeiro argumento sem quebrar
(só formata de um jeito menos compacto — sem consequência, nenhum teste
faz asserção sobre saída de log).

### Documentação — `README.md` e `ARCHITECTURE.md` (concluído, seção 14)

`README.md` (setup, variáveis de ambiente, como subir com Docker, como
rodar cada suíte de teste com as env vars certas, referência rápida da API
com exemplos de `curl`, estrutura do projeto) e `ARCHITECTURE.md` (camadas,
cada decisão não-óbvia com o porquê e a alternativa descartada, trade-offs e
limitações conhecidas — incluindo `INSTANCE_ID` declarado no compose/
`.env.example` mas nunca consumido por log/métrica).

Pequeno gap real encontrado e corrigido no processo, não só documentado:
`LOG_LEVEL` estava em `.env.example` desde antes desta sessão mas nenhum
logger existia para lê-lo — `app.module.ts` agora honra
`process.env.LOG_LEVEL` na config do `pinoHttp` (default `'info'`).
Verificado subindo o container de verdade (`docker logs` mostrando o nível
default aplicado), não só por leitura do código.

Autenticação: **decisão já tomada** — não implementar (vale 0 pontos na
seção 14 do desafio). `NoopAuthGuard` já existe e está registrado
globalmente como ponto de extensão (`src/interfaces/http/auth/`);
documentada em `ARCHITECTURE.md`.

### Teste de carga — diferencial opcional (concluído, seção 14)

`test/load/run.ts` (`bun run test:load`) — pedido explícito do candidato
("preciso dos diferenciais para me destacar"), depois de todo o escopo
obrigatório dos 100 pontos já estar completo. Fala HTTP real com as 3
réplicas do compose (não chama use case direto) e é deliberadamente mais do
que um gerador de RPS — ver o design completo em `ARCHITECTURE.md#teste-de-
carga`, resumo aqui:

- **Duas fases**: `baseline` (BET espalhado por um pool de wallets com saldo
  alto, throughput/latência sem contenção artificial, com uma fração de
  requisições reenviando deliberadamente a mesma Idempotency-Key + payload
  já usados) e `hotwallet` (o cenário obrigatório da seção 8 escalado para
  HTTP real — dezenas de workers na MESMA wallet com saldo baixo o
  suficiente para esgotar de verdade).
- **Cada réplica tem sua própria `Registry` do `prom-client`** (processos
  distintos) — `test/load/lib/metrics.ts` implementa um parser mínimo do
  formato texto do Prometheus (não usei nenhuma lib de parsing — o formato é
  simples o bastante para não justificar uma dependência nova) e soma as 3
  réplicas antes de tirar o delta (depois − antes) da janela de carga.
- **Idempotência verificada sob concorrência real, não só assumida**: o
  script mantém um buffer das últimas submissões bem-sucedidas e, com uma
  fração configurável de probabilidade, reenvia a MESMA Idempotency-Key +
  payload — e confirma que a resposta veio com `idempotentReplay: true` E o
  MESMO `transactionId` da primeira vez. Uma divergência aqui seria marcada
  como CRÍTICA no relatório (não aconteceu: 590/590 confirmados na última
  execução).

**Bug real encontrado pelo próprio teste de carga, antes de qualquer
análise**: `POST /wallets/:walletId/reconciliation` respondia 201 (o padrão
do Nest para POST), não 200 — o harness assumia 200 (mesmo racional do
`submit()` de wagering) e sinalizava toda reconciliação bem-sucedida como
divergente, por checar o status errado. Reproduzido de forma determinística
(3 execuções seguidas, sempre "0/N consistentes" com diferença "0.00" —
contraditório, o que apontou direto pro bug de status, não pra um bug
financeiro real: confirmado batendo `curl -X POST .../reconciliation`
manualmente e vendo 201). Corrigido com `@HttpCode(HttpStatus.OK)` em
`WalletsController.reconcile()`.

**Achado honesto de capacidade, não uma falha de correção**: a primeira
execução em escala real mostrou uma média de outbox lag enganosa (>100s) —
investigação revelou que o volume de eventos gerados pela carga (dezenas de
milhares) excede muito o que o publicador consegue escoar no lote fixo
(`BATCH_SIZE=20`/ciclo/réplica/5s) dentro da janela de dreno medida. Nada se
perde (backoff indefinido), mas é um limite real de throughput sustentado —
o relatório agora reporta explicitamente "N mensagens geradas / M já
publicadas" para deixar isso visível, em vez de mostrar só uma média que
pareceria pior (ou melhor) do que realmente é dependendo de quanto backlog
sobrou. Também foi preciso truncar manualmente o backlog acumulado de
sessões de teste ANTERIORES (Postgres persiste entre `docker compose up`
graças ao volume nomeado) antes da execução "oficial" — sem isso, a média de
lag ficava poluída por mensagens de horas atrás, não da carga sendo medida.

Resultado da execução que gerou o relatório commitado
(`test/load/results/`): ~16.700 requisições reais, 0 erros inesperados,
590/590 replays de idempotência confirmados, 21/21 wallets reconciliadas
sem divergência (incluindo a hot wallet, esgotada e nunca negativa).

**Re-executado depois de mudanças posteriores** (caminho `FAILED`, limpeza de
código morto da revisão de qualidade) para confirmar que o diferencial
continua funcionando com o código atual, não só no momento em que foi
escrito — pedido explícito do candidato ("os diferenciais também estão
aplicados e atualizados?"). Segundo relatório em `test/load/results/` (rodado
contra os 3 containers reconstruídos do zero): 21/21 reconciliadas, 485/485
replays confirmados, 0 erros inesperados — mesmo resultado, mesma limitação
honesta de capacidade da outbox sob carga sustentada. Os dois relatórios
ficam commitados como registros de execuções reais distintas, não um
substituindo o outro.

### Diferencial descartado, agora documentado — partidas dobradas

A seção 6.4 do desafio lista *double-entry bookkeeping* como "diferencial
opcional, não requisito". Discutido explicitamente com o candidato (seção 0)
e descartado por decisão de escopo: seria uma mudança estrutural no modelo
de ledger já 100% testado (conta contrapartida + par de lançamentos
balanceados por operação, não um lançamento por wallet como hoje), com risco
real de desestabilizar algo verificado de ponta a ponta por um ganho
marginal de pontos opcionais. Só ficou faltando registrar a decisão em
`ARCHITECTURE.md` (agora feito) — sem isso, a ausência pareceria uma
omissão, não uma escolha.

### Gap real encontrado e fechado: "migrations e constraints" sem teste automatizado

Pedido explícito do candidato: "Não vamos sair do escopo do que está sendo
pedido. Todos os testes obrigatórios foram feitos?" — relendo a seção 13
item a item contra o repositório real (não de memória), a resposta era
"quase": **"migrations e constraints"** (um dos 6 itens obrigatórios de
"Integração") tinha sido verificado manualmente numa sessão anterior (via
`psql` ad-hoc, antes de Docker estar disponível — ver seção 3, "Migrations"),
mas isso nunca virou um arquivo de teste persistido e re-executável. Um gap
real, não cosmético — fechado com
`test/integration/database-constraints.spec.ts` (27 testes): uma tentativa
de violação por SQL cru para CADA constraint das 6 migrations (todo CHECK,
toda UNIQUE, a PK composta do inbox, e os 3 GRANTs restritos do role
`wagering_runtime` no ledger — UPDATE/DELETE/TRUNCATE, todos negados),
deliberadamente por FORA do domínio/ORM (nunca `Wallet.debit()`) — é
exatamente esse cenário (um bug de aplicação futuro, um script de correção
manual) que a restrição 9 da seção 5 pede para o SCHEMA descartar sozinho,
não o código.

**Achado à parte, não relacionado a constraints**: escrever este arquivo
reproduziu um crash real e determinístico do Bun 1.3.14 no Windows —
`panic(main thread): Segmentation fault`, sempre no mesmo teste, sempre
depois de exatos 5000ms. Isolado em duas etapas: (1) trocar um `new Date()`
vinculado como parâmetro de `pg.Client.query()` por um literal SQL `now()`
reduziu a incidência mas não eliminou; (2) a causa real era
`expect(promise).rejects.toMatchObject(...)` do próprio `bun:test` sobre uma
Promise rejeitada por uma query do `pg` — trocar por um `try/catch` manual
(o mesmo padrão já usado no resto do arquivo, nunca travou) eliminou o crash
por completo, confirmado em 3 execuções seguidas. Registrado aqui como lição
6.13 (seção 6) para não repetir: `expect().rejects` do `bun:test` não é
confiável sobre uma rejeição vinda do driver `pg` neste ambiente
(Bun 1.3.14, Windows) — usar `try/catch` manual nesses casos.

Suíte agora: 80 unit + 59 integração (32 + 27 novos) + 4 concorrência + 1
smoke test de 3 instâncias reais — todos os 8 itens da seção 13 (unidade,
integração, concorrência) cobertos e verificados, sem exceção.

### Segunda rodada de revisão de qualidade — código morto e comentários stale

Pedido explícito do candidato depois do projeto já fechado (100/100 +
diferenciais): "checagem em todos os arquivos... código morto ou comentário
sem sentido?". Detalhe completo em `REVISAO-QUALIDADE.md`, seção "Segunda
rodada" — resumo aqui: `ReversalWouldCauseNegativeBalanceError` (classe
nunca lançada, comentário afirmava ser o mecanismo real) e `Money.negate()`
(nunca chamado fora do próprio teste, a MESMA alegação falsa repetida em 3
arquivos sobre ser "a base do ROLLBACK" — o mecanismo real é
`ledgerDirectionFor()` invertendo o enum `LedgerDirection`, nunca negando um
valor) foram removidos. Dois comentários "`main.ts` ainda não existe"
(verdade quando escritos, falso há muito tempo) foram corrigidos. Suíte de
domínio: 80 → 79 (o teste de `negate()` saiu junto com o método).

### Caminho `FAILED` — erro de infraestrutura agora é registrado, não só propagado

Achado da mesma revisão, mas tratado à parte por ser uma decisão de design
(não uma limpeza): `WagerTransaction.fail()` e
`FailureCode.InfrastructurePermanentFailure` existiam, testados no domínio,
mas nenhum use case/worker/consumer os invocava — um erro inesperado durante
o processamento simplesmente propagava (rollback completo, sem nenhum
registro do que aconteceu). Reportado ao usuário, que pediu para plugar o
caminho em vez de remover a modelagem.

`resolveAndApply()` virou um wrapper fino: a lógica de negócio real foi
renomeada para `attemptResolveAndApply()`, e qualquer erro que escape dali
(qualquer coisa que não seja `InsufficientBalanceError`/
`WalletCurrencyMismatchError`, já traduzidos por `translateBalanceError()`)
é capturado e vira `persistFailed()` — grava `FAILED` na MESMA transação SQL
ainda aberta (não precisa reabrir nada), publica o novo evento
`WagerTransactionFailed` (distinto de `WagerTransactionRejected` de
propósito — um consumidor a jusante precisa diferenciar "regra de negócio"
de "quebrou do nosso lado" sem inspecionar o failureCode), e devolve o novo
outcome `'failed'`.

**Caso extremo pego durante a implementação, não depois**: se o erro
acontece DEPOIS de `markProcessed()`/`reject()` já terem rodado, o agregado
em memória já está num status terminal — chamar `fail()` lançaria
`InvalidTransactionStateError` em vez de gravar graciosamente.
`persistFailed()` checa `transaction.isTerminal()` primeiro (método sem
nenhum uso real até este ponto) e, se já terminal, deixa o erro ORIGINAL
propagar em vez de mascará-lo. Testado com 2 testes de integração novos
(monkey-patch de método público em repositório real, mesmo padrão de
`worker-killed-before-ack.spec.ts`, contra Postgres de verdade): erro antes
de `markProcessed()` → `FAILED` persistido corretamente; erro depois →
propaga sem mascaramento, rollback completo. Suíte: 79 unit + 61 integração
(59 + 2 novos) + 4 concorrência, 143/144 (o único skip é o smoke test de 3
instâncias, esperado sem os containers `app*` no ar).

HTTP: `WageringController.submit()` mapeia `'failed'` para 500 — o mesmo
código que já sairia se a exceção tivesse propagado sem tratamento, mas
agora com o envelope `{failureCode, message}` padrão e uma
`WagerTransaction` `FAILED` auditável por trás, em vez de nada.

### Ainda não existe
Nada do escopo do desafio, obrigatório ou diferencial opcional coberto
nesta sessão.

---

## 4. Taxonomia de `FailureCode` já definida

Em `src/domain/wager-transaction/failure-code.ts`. Não redefina do zero —
estenda se precisar de mais um código, seguindo o mesmo padrão de
categorias:

- **Saldo**: `INSUFFICIENT_BALANCE` (BET sem saldo) vs.
  `REVERSAL_WOULD_CAUSE_NEGATIVE_BALANCE` (REFUND/ROLLBACK que zeraria —
  são códigos diferentes de propósito, regra 9 da seção 7 do desafio).
- **Moeda**: `CURRENCY_MISMATCH`.
- **Referência**: `REFERENCE_NOT_FOUND`, `REFERENCE_CONTEXT_MISMATCH`,
  `REFERENCE_KIND_NOT_ALLOWED`, `REFERENCE_NOT_REVERSIBLE`,
  `REFERENCE_ALREADY_REVERSED`, `REFERENCE_AMOUNT_MISMATCH` — mapeiam
  diretamente pras regras 2 a 5 da seção 7 do desafio.
- **Wallet**: `WALLET_NOT_FOUND`, `WALLET_PLAYER_MISMATCH`.
- **Estrutural**: `OPENING_KIND_NOT_ALLOWED_EXTERNALLY`.
- **Infraestrutura**: `INFRASTRUCTURE_PERMANENT_FAILURE` (usado com
  `fail()`, não `reject()`).

A hierarquia de erros de domínio (`src/domain/shared/domain-error.ts`) tem
3 categorias abstratas, cada uma com uma semântica HTTP pretendida:
`DomainValidationError` (→ 400, payload malformado),
`BusinessRuleViolationError` (→ rejeição de negócio, tem `FailureCode`),
`InvariantViolationError` (→ bug de programação, nunca deveria acontecer em
produção — não é algo que o provedor externo possa causar).

---

## 5. O use case `ProcessWagerTransaction` (concluído)

Este é o **coração do sistema** — implementado em
`src/application/use-cases/process-wager-transaction.use-case.ts`. O
algoritmo abaixo é exatamente o que está no código (não um rascunho):

1. **Fast path de idempotência** (fora de transação): computar `payloadHash`
   a partir do subconjunto de campos de negócio do comando
   (`computeCanonicalPayloadHash`), então `findByIdempotencyKey`. Se achar:
   comparar hash — igual → `idempotentReplay` com o resultado já existente;
   diferente → `idempotencyConflict` (409). Isso é só uma otimização (evita
   travar a wallet à toa pra um replay conhecido) — **não é a garantia
   real**, que é a constraint UNIQUE no banco (passo 7).
2. Se não achou (ou é uma corrida de primeira submissão): checar se a
   wallet existe (`findByIdForUpdate` já dentro da transação) — se não
   existir, retornar `walletNotFound` **sem** criar nenhuma linha de
   `WagerTransaction` (a FK não deixaria mesmo: `wallet_id` é `NOT NULL
   REFERENCES wallets`). Se existir mas `playerId` não bater →
   `walletPlayerMismatch`.
3. Construir a `WagerTransaction` via `WagerTransaction.create()` (nasce em
   `PENDING`, em memória).
4. Se `transaction.requiresReference()` (REFUND/ROLLBACK): resolver a
   referência via `findByProviderAndExternalId`. Não achou →
   `transaction.markPendingReference()`, persistir só a transação + emitir
   `WagerTransactionPendingReference`, retornar `pendingReference` (**sem**
   tocar na wallet). Achou → validar, nesta ordem, as regras 2, 3, 4 e 5 da
   seção 7 (contexto igual, kind permitido, `findAppliedReversal` vazio,
   valor igual) — qualquer falha vira `transaction.reject(FailureCode
   correspondente)`.
5. Se passou nas validações (ou é BET/WIN/LOSS, que não têm referência):
   aplicar a regra de saldo. `LOSS` não mexe em saldo
   (`affectsBalance() === false`) — só `markProcessed()`. Os demais: calcular
   `transaction.ledgerDirectionFor(reference?)`, chamar `wallet.debit()` ou
   `wallet.credit()` (que já lança `InsufficientBalanceError` internamente)
   dentro de um `try/catch` que traduz pro `FailureCode` certo — **atenção**:
   `InsufficientBalanceError` genérico vira `INSUFFICIENT_BALANCE` se for
   `BET`, mas vira `REVERSAL_WOULD_CAUSE_NEGATIVE_BALANCE` se for
   REFUND/ROLLBACK (é o use case que sabe o contexto, não a `Wallet` — ver o
   comentário em `wallet.ts` sobre isso).
6. **Ordem de flush importa** (ver seção 6.1 abaixo): persistir e dar
   `flush()` na `WagerTransaction` **primeiro**, separadamente, antes de
   persistir `WalletLedgerEntry` (que tem FK pra ela). O update da `Wallet`
   e os inserts na `OutboxMessage` podem ir juntos no flush final (outbox
   não tem FK pra nada).
7. Se o `flush()` do passo 6 falhar por violação da constraint UNIQUE em
   `idempotency_key` (a corrida real de duas requisições concorrentes
   idênticas) ou em `(provider_id, external_transaction_id)`: capturar,
   deixar a transação dar rollback, e refazer a MESMA lógica do passo 1
   (agora a linha da outra requisição já deve estar visível) fora de uma
   nova transação.

O tipo de retorno é o discriminated union `ProcessWagerTransactionResult`
(campo `outcome`, não `kind` — esse nome já é o do enum `WagerTransactionKind`
em outro lugar do domínio): `processed | rejected | pendingReference |
idempotentReplay | idempotencyConflict | walletNotFound |
walletPlayerMismatch`. `ProcessWagerTransactionCommand` é o tipo de entrada;
seu campo `kind` usa `ExternallySubmittableWagerTransactionKind`
(`Exclude<WagerTransactionKind, WagerTransactionKind.Opening>`) — ilegal por
construção em vez de uma checagem de runtime a mais, já que `create()`
também recusaria OPENING.

`em.transactional()` é chamado com `{ clear: true }` — necessário porque o
use case injeta a `EntityManager` RAIZ (não existe `main.ts`/middleware
`RequestContext` ainda); a própria doc do `transactional()` no código-fonte
do MikroORM avisa que reusar uma EM raiz em transações concorrentes precisa
dessa opção para isolamento real.

Ainda por fazer, fora do escopo deste use case: os controllers HTTP e o
consumer SQS que vão *chamá-lo* (seção 10 do desafio exige que os dois
reusem o mesmo use case), e os workers de outbox/reprocessamento.

---

## 6. Lições aprendidas nesta sessão — leia antes de repetir os mesmos erros

### 6.1 MikroORM não infere ordem de INSERT sem relações declaradas

Como as referências entre agregados são IDs puros (decisão 1.6), o MikroORM
não tem grafo de relações pra calcular ordem de commit. Persistir, no MESMO
`flush()`, duas linhas novas onde uma referencia a outra por FK (ex.: uma
`Wallet` nova + uma `WagerTransaction` nova que aponta pra ela) pode gerar os
`INSERT`s na ordem errada e violar a FK — **isso já aconteceu de verdade**
num teste. A correção não é reintroduzir `@ManyToOne`: é dar `flush()`
explícito e separado na linha "pai" antes de persistir a linha "filha" que
depende dela, quando ambas são novas na mesma transação. Isso importa em
pelo menos dois lugares: o fluxo de abertura de wallet (`Wallet` +
`WagerTransaction` OPENING novos juntos) e o use case principal
(`WagerTransaction` nova + `WalletLedgerEntry` nova).

Quando a wallet **já existe** (é um `UPDATE`, não `INSERT`), esse problema
não se aplica — só as linhas verdadeiramente novas entre si têm risco de
ordem.

### 6.2 `em.begin()`/`.commit()` manual é arriscado para provar concorrência em teste

Numa investigação real (documentada em detalhe no histórico da conversa),
usar `em.fork()` + `begin()`/`commit()` manual pra simular duas transações
concorrentes produziu resultados inconsistentes — indício de que chamadas
soltas em EMs "forkados" sem um `transactional()` explícito podem resolver
pra conexões diferentes do pool entre chamadas, fazendo um lock parecer
liberado antes da hora. A correção foi usar `em.transactional(cb, { ... })`
(a API oficialmente documentada, com binding de conexão garantido do início
ao fim do callback) e orquestrar a sobreposição real das duas transações via
promises (uma resolve/libera a outra na hora certa) — ver
`outbox-repository.concurrency.spec.ts` pro padrão exato.

### 6.3 Testes de integração compartilhando um Postgres real precisam de isolamento explícito

`claimDue()`/`claimDuePendingReferences()` operam sobre a tabela inteira,
sem escopo por execução de teste (correto — é assim que a interface real
precisa se comportar). Isso significa que linhas deixadas por OUTRO arquivo
de teste (ex.: `full-bet-flow.spec.ts` insere outbox messages e nunca as
publica) contaminam contagens exatas de testes que rodam depois. Cada
arquivo de teste que faz asserção de cardinalidade exata sobre uma tabela
compartilhada precisa estabelecer seu próprio estado limpo (`TRUNCATE` via
conexão de admin) no `beforeAll` — não confiar em ordem de execução entre
arquivos.

### 6.4 `player_id`/outras colunas com UNIQUE precisam de valores únicos por execução de teste

Um teste que usa um valor fixo (`'player-concurrency-test'`) pra uma coluna
com constraint `UNIQUE` passa uma vez e falha em todo re-run subsequente
contra o mesmo banco (sem `TRUNCATE`/rollback entre execuções). Usar
`randomUUID()` no valor sempre que a coluna tiver unicidade.

### 6.5 `bun test` não type-checa — sempre rode `tsc --noEmit` também

Vários erros reais de `exactOptionalPropertyTypes` só apareceram ao rodar
`npx tsc --noEmit` diretamente; a suíte `bun test` (que só transpila)
passava por cima deles.

### 6.6 Verifique a API real antes de usar, especialmente do `@mikro-orm/nestjs`

`@InjectEntityManager()` só é necessário (e só funciona) com múltiplas
conexões nomeadas (`contextName`). Com uma única conexão (o caso deste
projeto), o `@mikro-orm/nestjs` registra a própria classe `EntityManager`
como token de injeção — usar o decorator resolveria pra um token
inexistente. Isso só foi descoberto lendo o código-fonte do pacote
(`mikro-orm-core.module.js`) diretamente, não a documentação. Pratique o
mesmo hábito: quando o comportamento de uma lib não é óbvio, leia o
`.js`/`.d.ts` relevante em `node_modules` antes de escrever código que
depende dele.

### 6.7 `emitDecoratorMetadata` + interface + `@Inject()` quebra em runtime, não em `tsc`

Um parâmetro de construtor tipado com uma interface de domínio (ex.: um
Port) e decorado com `@Inject(TOKEN)` (padrão NestJS) precisa que essa
interface seja importada com `import type`, nunca um `import` comum — mesmo
quando ela só é usada em posição de tipo. Com `emitDecoratorMetadata: true`
(tsconfig), o transpilador do Bun tenta manter uma referência de runtime
para `design:paramtypes`; para uma interface (que não existe em runtime),
isso deixa no JS emitido um `import` que referencia um export que nunca
existiu, e quebra com `SyntaxError: Export named '...Port' not found` ao
carregar o módulo. **`tsc --noEmit` não pega isso** — só type-checa, não
reproduz a transpilação real do Bun. Só apareceu rodando `bun test` de
verdade. Ver `process-wager-transaction.use-case.ts` para o padrão correto
(um `import type { XPort } from ...` separado do `import { X_TOKEN } from ...`
do mesmo arquivo).

### 6.8 `em.transactional()` sobre uma `EntityManager` raiz precisa de `{ clear: true }`

A própria doc-comment de `EntityManager.transactional()` no código-fonte do
MikroORM (`node_modules/@mikro-orm/core/EntityManager.js`) tem uma
"Concurrency note" explícita: reutilizar uma instância raiz de
`EntityManager` (o que a injeção de DI do NestJS dá, como singleton) em
transações concorrentes não tem isolamento garantido sem `{ clear: true }`
— é a alternativa oficialmente documentada a forkar manualmente antes de
chamar `transactional()`. Isso importa especialmente aqui porque `main.ts`
(e o middleware `RequestContext` que ele registraria) ainda não existe — sem
`clear: true`, o use case dependeria inteiramente desse middleware futuro
para ter correção sob concorrência real (seção 8 do desafio).

### 6.9 Fora de uma requisição HTTP, use `RequestContext.create()` explicitamente

`MikroOrmModule.forRoot()` registra o middleware de `RequestContext`
automaticamente (lição em "Camada de interface HTTP", seção 3) — mas isso
só cobre rotas HTTP de verdade, atendidas pelo pipeline do Nest. Qualquer
código que roda FORA disso (um worker, um consumer de fila) e injeta a
`EntityManager` via DI cai de volta na instância raiz/global, que o MikroORM
v6 recusa usar diretamente: `ValidationError: Using global EntityManager
instance methods for context specific actions is disallowed`. A correção é
envolver cada unidade de trabalho independente em
`RequestContext.create(em, callback)` manualmente — é literalmente o que o
middleware HTTP faz por baixo dos panos, por requisição. Ver
`wager-transactions.consumer.ts`, um `RequestContext.create()` por mensagem
processada.

### 6.10 `AbortController` num `SQSClient.send()` pode corromper requests seguintes no mesmo processo

Ao tentar cancelar um `ReceiveMessageCommand` de long polling em andamento
(pra não travar o shutdown gracioso por até 20s), passar `{ abortSignal }`
funcionou para ABORTAR aquela chamada — mas depois de UM abort, TODO
`ReceiveMessageCommand` seguinte no mesmo processo Node parou de devolver
mensagens, silenciosamente (sem erro, sem timeout, só nunca resolvia com
algo). Isso persistiu mesmo criando um `SQSClient` novo a cada tentativa e
chamando `.destroy()` no client abortado — indício de um problema na camada
HTTP compartilhada do Node (agent/socket keep-alive), não algo isolado ao
client. Só foi possível confirmar isso com um TESTE REAL (`bun test`
subindo múltiplos consumers em sequência no mesmo processo, não um mock).
Em vez de perseguir uma causa raiz numa dependência de terceiros, a correção
foi trocar de estratégia: abandonar o cancelamento via abort e reduzir
`WaitTimeSeconds` do long poll para 5s — aceitável (Kubernetes usa grace
period de 30s por padrão) e comprovadamente resolve o problema. Lição geral:
quando um mecanismo "correto no papel" produz um bug sem explicação
aparente numa dependência de terceiros, vale trocar de abordagem em vez de
insistir em depurar a fundo — especialmente sob timebox.

### 6.11 Indicador de health check do Terminus precisa LANÇAR `HealthCheckError`, não só devolver status "down"

`HealthIndicator.getStatus(key, false, data)` devolve um objeto
`{[key]: {status: 'down', ...data}}` — mas só devolver isso de um indicador
NÃO é suficiente. `HealthCheckService.check()` (`health-check-executor.service.js`)
só reconhece uma falha capturando um `HealthCheckError` LANÇADO; um retorno
normal com `status: 'down'` dentro é tratado como sucesso do indicador. Sem
lançar `throw new HealthCheckError(message, getStatus(key, false, data))`,
`/health/ready` respondia HTTP 200 com `{"status":"ok", ...}` mesmo com um
indicador genuinamente fora do ar — só descoberto derrubando o LocalStack de
propósito e batendo no endpoint, não por inspeção do código.

### 6.12 Um filtro de exceção global pode engolir o corpo estruturado de outra lib

Depois de corrigir a lição 6.11, o `HttpExceptionFilter` global (que
normaliza toda resposta de erro da API pro mesmo envelope
`{failureCode, message}`, propositalmente — seção 9 exige consistência)
reduzia o corpo rico que o Terminus gera pra um 503
(`{status, info, error, details}`, com o motivo de cada indicador) pra um
`HTTP_503` genérico sem detalhe nenhum. Um filtro `@Catch()` pega TUDO,
inclusive respostas estruturadas de bibliotecas de terceiros que não devem
ser reembrulhadas — a correção foi reconhecer explicitamente o formato do
`HealthCheckResult` (`status`+`info`+`error`+`details` juntos) e deixá-lo
passar sem alteração, em vez de assumir que "normalizar tudo" é sempre a
escolha certa.

### 6.13 `expect(promise).rejects` do `bun:test` pode travar o processo Bun sobre uma rejeição vinda do `pg`

Reproduzido de forma determinística escrevendo
`test/integration/database-constraints.spec.ts`: todo teste que usava
`await expect(algumaQueryQueViolaConstraint()).rejects.toMatchObject({code:
...})` travava por exatos 5000ms (o timeout padrão de teste do bun) e então
derrubava o processo inteiro com `panic(main thread): Segmentation fault` —
um crash do runtime, não do código (mensagem do próprio Bun). Isolado por
eliminação: primeiro suspeitei de um `new Date()` vinculado como parâmetro
de `pg.Client.query()` (trocado por um literal SQL `now()`, reduziu mas não
eliminou); a causa real era o matcher `.rejects` em si — reescrever os
mesmos testes com `try { await promise; throw ... } catch (error) {
expect(error.code).toBe(...) }` (o padrão já usado no resto do arquivo, que
nunca travou) eliminou o crash por completo, confirmado em 3 execuções
seguidas (antes: crash determinístico em toda execução). Lição geral: neste
ambiente (Bun 1.3.14, Windows), `expect().rejects`/`expect().resolves` sobre
uma Promise que vem de uma biblioteca nativa/de I/O (aqui, `pg`) não é
confiável — preferir `try/catch` manual, que já é o padrão usado no resto
deste projeto para exatamente este tipo de asserção.

---

## 7. Como rodar localmente

O ambiente onde este trabalho começou **não tinha Docker disponível**, então
o Postgres foi instalado via `apt-get install postgresql postgresql-contrib`
diretamente no sandbox, como substituto temporário do `docker-compose.yml`
real. **No seu ambiente (com Docker), prefira `docker compose up` — é o
caminho pretendido e é o que o avaliador vai usar.**

Se por algum motivo Docker não estiver disponível e for preciso repetir a
configuração manual:

```bash
apt-get update && apt-get install -y postgresql postgresql-contrib
service postgresql start
su postgres -c "psql -c \"ALTER USER postgres WITH PASSWORD 'postgres_dev_only';\""
su postgres -c "psql -c \"CREATE DATABASE jungle_gaming;\""

export MIGRATOR_DATABASE_URL="postgres://postgres:postgres_dev_only@localhost:5432/jungle_gaming"
export RUNTIME_DB_PASSWORD="runtime_dev_only"
bun install
bun run scripts/migrate.ts up

export DATABASE_URL="postgres://wagering_runtime:runtime_dev_only@localhost:5432/jungle_gaming"
bun test src/domain            # 79 testes, não precisa de banco
bun test test/integration      # precisa de DATABASE_URL e Postgres migrado
npx tsc --noEmit                # sempre, além do bun test
```

Note que o serviço `postgresql` do `apt` **não sobrevive a reinícios do
container/sandbox** — se um teste falhar com `ECONNREFUSED`, o primeiro
passo é `service postgresql start` de novo antes de investigar qualquer
outra coisa.

Com Docker disponível, o fluxo pretendido é simplesmente:

```bash
docker compose up --build
# noutro terminal, ou aguardando o serviço `migrate` completar sozinho:
bun test src/domain
DATABASE_URL=postgres://wagering_runtime:runtime_dev_only@localhost:5432/jungle_gaming \
  bun test test/integration
```

Para subir só o app (sem os serviços `app*` do compose, que ainda não
existem de verdade em imagem — rode local direto, contra o Postgres do
compose):

```bash
DATABASE_URL=postgres://wagering_runtime:runtime_dev_only@localhost:5432/jungle_gaming \
  PORT=3000 bun run src/main.ts

# noutro terminal:
curl http://localhost:3000/health/ready
curl -X POST http://localhost:3000/wallets -H "Content-Type: application/json" \
  -d '{"playerId":"p1","initialBalance":{"amount":"100.00","currency":"BRL"}}'
```

O projeto virou um repositório git numa sessão posterior (`git init` +
commits granulares a partir daí) — não veio versionado desde o começo, o
commit inicial reúne tudo que já existia até aquele ponto de uma vez só.

---

## 8. Prioridades (do plano original, baseado na tabela de pontos da seção 14)

| Bloco | Pontos | Status |
|---|---|---|
| Correção financeira + Concorrência + Idempotência + Mensageria | 70 | **Completo**: domínio, infra, os 2 use cases, a API HTTP (wallets + wagering), o consumer SQS e os 2 workers (outbox publisher, reprocessamento de PENDING_REFERENCE) prontos, testados e verificados de ponta a ponta (HTTP real + LocalStack real + `docker compose up/stop app` com os 3 componentes de fundo rodando) |
| Modelagem/arquitetura | 10 | Em bom caminho — domínio limpo, ports/adapters, sem vazamento de ORM, camada HTTP fina, consumer e workers também finos (só orquestração, lógica de negócio centralizada no use case) |
| Testes | 10 | **Completo**: 79 unit + 61 integração (inclui `database-constraints.spec.ts` e os 2 testes do caminho `FAILED`) + 4 concorrência (`test/concurrency/`, seção 13 inteira coberta, ver seção 3) + 1 smoke test de 3 instâncias reais |
| Observabilidade | 5 | **Completo**: métricas (`GET /metrics`, as 7 categorias mínimas) + logs estruturados em JSON correlacionados (`nestjs-pino`, `correlationId`/`messageId`/`transactionId`/`walletId`/`providerId`) — ver seção 3, ambos verificados contra Docker real |
| Documentação | 5 | **Completo**: `README.md` (setup, comandos, referência de API) + `ARCHITECTURE.md` (decisões, trade-offs, limitações conhecidas) — ver seção 3 |
| Autenticação | 0 | Decisão tomada: não implementar; `NoopAuthGuard` já existe como ponto de extensão documentado |
| **Diferencial: teste de carga** | (opcional) | **Completo**: `bun run test:load` contra a API HTTP real (3 réplicas), relatório com metodologia/throughput/latência/idempotência sob carga/reconciliação — ver seção 3 |

**Status**: todos os blocos do escopo obrigatório (100 dos 100 pontos,
seção 14) estão completos e verificados de ponta a ponta contra
infraestrutura real, e o diferencial opcional de teste de carga (seção 14
"Diferenciais opcionais") também foi implementado e executado de verdade.
