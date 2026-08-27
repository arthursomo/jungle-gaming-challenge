# Arquitetura

Este documento explica **como** o sistema foi construído e, principalmente,
**por quê** — as decisões não-óbvias, as alternativas descartadas e os
trade-offs assumidos conscientemente. Para o enunciado original, ver
[`CHALLENGE-README.md`](./CHALLENGE-README.md); para setup e comandos, ver
[`README.md`](./README.md).

## Visão geral

Um processador de transações de apostas (BET/WIN/LOSS/REFUND/ROLLBACK) que
precisa continuar financeiramente correto sob concorrência real: múltiplas
instâncias, requisições duplicadas, mensagens fora de ordem, crashes no meio
do processamento. As restrições invioláveis do desafio (seção 5) —
`Money` nunca como `number`, todo lançamento auditável em ledger append-only,
idempotência persistente, publicação de evento só depois do commit — são o
fio condutor de quase toda decisão abaixo.

## Camadas

```
interfaces/http     controllers finos — parseiam request, chamam um use
                     case, traduzem o resultado para status HTTP. Nenhuma
                     regra de negócio aqui.
        │
application         use cases (orquestração + fronteira transacional) +
                     ports (interfaces dos repositórios)
        │
domain               puro — Money, Wallet, WagerTransaction,
                     WalletLedgerEntry, Inbox/Outbox. Zero import de
                     MikroORM/NestJS. Construtor privado + factories
                     estáticas (`create`/`open`/`rehydrate`), invariantes
                     verificadas dentro da própria classe.
        │
infrastructure       implementações concretas dos ports: entities do
                     MikroORM (decoradas, sem lógica), mappers (única ponte
                     entre domínio e ORM entity), repositórios, consumer
                     SQS, workers de background, métricas.
```

O consumer SQS e os dois workers de background (outbox publisher,
reprocessador de `PENDING_REFERENCE`) são igualmente finos — chamam os
MESMOS use cases que os controllers HTTP chamam (exigência explícita da
seção 10 do desafio). A lógica de negócio vive num único lugar:
`ProcessWagerTransactionUseCase`.

## Decisões de design

### Bun nativo, sem `ts-node` nem `@nestjs/cli`

Tudo roda `.ts` direto via `bun run` — inclusive em produção (`Dockerfile`
não tem etapa de build). A alternativa óbvia seria usar `@nestjs/cli` para
buildar a app e a CLI oficial do MikroORM (que depende de `ts-node`) para
migrations. Descartada de propósito: ter três executores de TypeScript
diferentes no mesmo projeto (Bun para a app, `ts-node` para migrations, o
compilador do Nest para build) é receita para "funciona no meu ambiente" —
cada um pode interpretar `tsconfig.json` de um jeito sutilmente diferente.
`scripts/migrate.ts` chama a API programática do `Migrator` do MikroORM
diretamente, em vez da CLI.

### Lock pessimista (`SELECT ... FOR UPDATE`), não optimistic locking

O cenário obrigatório da seção 8 (saldo 100, duas apostas de 80 simultâneas)
é resolvido de forma direta com `SELECT ... FOR UPDATE` na linha da wallet,
dentro da transação do use case: a segunda transação só lê o saldo depois
que a primeira committou, e a rejeição por saldo insuficiente é natural —
sem loop de retry, sem recomputar regras de negócio no meio de um conflito
de versão (o que optimistic locking exigiria). O campo `version` da `Wallet`
continua existindo e incrementando a cada mudança de saldo, mas como trilha
de auditoria, não como mecanismo de controle de concorrência.

Para os workers concorrentes (reprocessamento de `PENDING_REFERENCE`,
publicação da outbox), a estratégia é `SELECT ... FOR UPDATE SKIP LOCKED`:
múltiplas instâncias dividem o trabalho pendente sem duplicar nem bloquear
umas às outras.

Testado com concorrência real, não mocks — ver
`test/integration/wallet-repository.concurrency.spec.ts` e
`test/integration/outbox-repository.concurrency.spec.ts`.

### Dois roles de PostgreSQL

- `wagering_runtime` (o role que a aplicação usa em produção): `SELECT`/
  `INSERT`/`UPDATE` em `wallets`, `wager_transactions`, `inbox_messages`,
  `outbox_messages`; **só `SELECT`/`INSERT`** (sem `UPDATE`/`DELETE`/
  `TRUNCATE`) em `wallet_ledger_entries`. Isso torna "ledger append-only"
  (restrição 5, seção 5 do desafio) uma garantia real do banco, não uma
  convenção de código que um bug poderia violar silenciosamente.
- O role de migrations (superuser, via `MIGRATOR_DATABASE_URL`) é quem cria
  o schema e concede os grants acima — nunca usado pelo processo da
  aplicação.

### Domínio puro, com ORM entity e mapper separados

Cada agregado tem DUAS representações: a classe de domínio (construtor
privado + factories estáticas, zero decorators) e uma ORM entity separada
("burra", só decorators do MikroORM). Um mapper é a única ponte entre as
duas. Exigência explícita do desafio (seção 6.1) e também uma escolha de
testabilidade: o domínio inteiro (`Wallet`, `Money`, `WagerTransaction`,
máquina de estados, cálculo de ledger) tem 80 testes unitários que rodam sem
banco, sem mock de ORM, em ~130ms.

Referências entre agregados são por ID puro (`WagerTransactionOrmEntity.walletId:
string`, não uma relação navegável do MikroORM) — modelar como relação
incentivaria o padrão "carregar o agregado inteiro só pra ler um campo",
quando quem produz um lançamento já tem o agregado em mãos. A integridade
referencial real é a FK no schema, não a navegação do ORM.

**Trade-off aceito conscientemente**: sem `@ManyToOne`, o MikroORM não tem
como inferir ordem de `INSERT` entre agregados diferentes que se referenciam
na mesma transação (ex.: uma `Wallet` nova + uma `WagerTransaction` OPENING
nova). A mitigação é disciplina de código: um `flush()` explícito e separado
na linha "pai" antes de persistir a linha "filha", nos dois lugares onde
isso acontece (`OpenWalletUseCase`, `ProcessWagerTransactionUseCase`) — com
um comentário em cada um apontando para este mesmo trade-off.

### `Money` via `decimal.js` clonado, nunca `number`

`Money` clona o construtor `Decimal` (`DecimalJs.clone()`) em vez de usar o
`Decimal` global do pacote, porque a configuração do `decimal.js` é global e
mutável — clonar isola o domínio financeiro de qualquer código de terceiros
que mude `Decimal.set(...)` em outro lugar do processo. Na persistência,
`balance`/`amount` são sempre `string` nas colunas do banco, nunca `number`.

### Idempotência: `payloadHash` canônico + constraint UNIQUE, não só verificação em memória

O algoritmo (`ProcessWagerTransactionUseCase.execute`):

1. Calcula `payloadHash` — SHA-256 de um JSON com chaves ordenadas
   recursivamente, sobre o subconjunto de campos de NEGÓCIO (nunca o header
   `Idempotency-Key`, nunca metadados de transporte).
2. Fast path (fora de transação): busca por `idempotencyKey`. Se achar e o
   hash bater, replay; se achar e divergir, conflito 409. Isso é só
   otimização — evita travar a wallet à toa para um replay já conhecido.
3. A garantia REAL é a constraint UNIQUE em `idempotency_key` no banco: se
   duas requisições concorrentes idênticas chegam ambas ao INSERT, o
   Postgres deixa só uma passar; a perdedora recebe
   `UniqueConstraintViolationException`, e o use case refaz a checagem de
   idempotência (agora fora de uma transação nova, com a linha vencedora já
   commitada) em vez de propagar o erro.

Testado com 50 requisições idênticas disparadas em paralelo de verdade
(`test/concurrency/fifty-parallel-identical-requests.spec.ts`): exatamente 1
débito, as outras 49 resolvidas via replay ou via a corrida de constraint.

### Outbox (saída) e Inbox (entrada) — padrões distintos, propósitos distintos

- **Outbox**: nenhum evento de integração é publicado direto no handler —
  é inserido na mesma transação SQL do efeito de negócio e um worker
  separado (`OutboxPublisherWorker`) o publica depois, via
  `FOR UPDATE SKIP LOCKED`. Isso é o que garante "publicação de evento só
  depois do commit" (restrição eliminatória da seção 5) sem um coordenador
  de transação distribuída. Backoff exponencial (teto de 5 min), **sem**
  limite de tentativas — o evento é nosso, "desistir" não é uma opção
  válida (ao contrário do consumer de entrada, ver abaixo).
- **Inbox**: dedup por `(consumerName, messageId de negócio)` — nunca o
  `MessageId` de transporte do SQS, que muda a cada redelivery mesmo para a
  mesma mensagem lógica. Erro de parsing ou `DomainError` vai direto para a
  DLQ (não é um erro que um retry resolveria); qualquer outro erro não faz
  ack e deixa o `RedrivePolicy` da fila (`maxReceiveCount=5`) resolver
  sozinho — não reimplementamos contagem de tentativas.

### Mapeamento de status HTTP

A seção 9 do desafio pede consistência, não uma tabela específica. Decisão:
200 processado/replay idempotente, 202 `pendingReference`, 422 rejeitado por
regra de negócio (com `failureCode` no corpo), 404 wallet/transação não
encontrada (inclusive quando um `walletId` pertence a OUTRO player — nunca
revelamos isso, respondemos 404 igual a "não existe"), 409 conflito de
idempotência ou wallet duplicada, 400 payload malformado ou header
`Idempotency-Key` ausente. Um único `HttpExceptionFilter` global normaliza
toda resposta de erro (`DomainError` e exceções nativas do Nest) no mesmo
envelope `{failureCode, message}` — com uma exceção deliberada: o corpo
estruturado que o Terminus gera para `/health/ready` (`{status, info, error,
details}`) passa direto, sem ser reembrulhado, porque quem depende dele para
diagnosticar uma falha de health check precisa do detalhe por indicador.

### Estratégia de testes de concorrência

Os cenários da seção 13 (50 requisições paralelas, worker morto entre
commit e ack, reinício com prova de consistência, 3+ instâncias reais) rodam
como **múltiplas instâncias simuladas no mesmo processo** — forks de
`EntityManager` separados, conexões independentes do pool — contra
Postgres/LocalStack **reais**, não Docker orquestrado por completo para a
suíte principal.

Racional: as garantias sendo testadas (lock de linha, `SKIP LOCKED`,
constraint UNIQUE, idempotência, segurança de redelivery) são inteiramente
do Postgres/SQS, que não distinguem chamadores por processo do sistema
operacional — simular múltiplas instâncias no mesmo processo prova
exatamente a mesma coisa que containers separados provariam, sem a
flakiness que orquestração real de Docker introduz (corrida de startup,
timing de health check, matar um processo no instante exato certo).

Isso é complementado, não substituído, por
`test/concurrency/three-real-instances.smoke.spec.ts` — a demonstração
LITERAL de "3+ instâncias reais": bate HTTP de verdade nos 3 containers
`app`/`app-2`/`app-3`, cada um seu próprio processo Node, seu próprio pool
de conexões. Fica de fora do `bun test test/concurrency` padrão porque exige
os containers reais no ar primeiro (falha com uma mensagem acionável se não
estiverem).

### Observabilidade

**Métricas** (`GET /metrics`, `prom-client`): `MetricsService` mantém sua
PRÓPRIA `Registry`, não a global do `prom-client` — evita colisão de "metric
already registered" quando múltiplas instâncias são criadas no mesmo
processo (testes de concorrência, que instanciam use cases/workers
manualmente várias vezes). Cobre as 7 categorias mínimas da seção 12:
transações por status, duplicatas detectadas, retries, mensagens em DLQ,
conflitos de lock, outbox lag e latência de processamento.

**Logs** (`nestjs-pino`): `app.useLogger()` substitui o logger global do
Nest — como toda instância de `Logger` já existente no código delega para
uma referência estática compartilhada, isso promoveu TODO log já escrito no
projeto para JSON estruturado sem editar esses arquivos. Nos pontos que
valia a pena, foram adicionados campos de correlação
(`correlationId`/`messageId`/`transactionId`/`walletId`/`providerId`) — o
`correlationId` de uma requisição HTTP é o MESMO id que aparece no log de
acesso automático e nos eventos de negócio dela, não dois ids paralelos.
Nenhum log inclui o valor monetário de uma requisição; a única exceção
deliberada é o alerta de divergência de reconciliação, cujo propósito
inteiro é expor os saldos divergentes.

**Health checks**: `/health/live` não consulta nada externo (só confirma
que o processo responde); `/health/ready` verifica Postgres e SQS de
verdade e retorna 503 se qualquer um estiver fora do ar.

### Autenticação — decisão de não implementar

A seção 2 do desafio deixa a critério do candidato, valendo 0 dos 100
pontos. `NoopAuthGuard` está registrado globalmente como ponto de extensão
real (não implícito) — documentado no próprio arquivo do guard. Qualquer
mecanismo real (API key por provedor, JWT, mTLS) entraria substituindo esse
guard, sem tocar em nenhum controller.

### Teste de carga

Diferencial opcional da seção 14 (`test/load/run.ts`, `bun run test:load`).
Fala HTTP real com as 3 réplicas do `docker-compose.yml` — não chama use
cases diretamente — e é deliberadamente mais do que um gerador de RPS: a
pergunta que o experimento responde é "o sistema continua financeiramente
correto e idempotente sob HTTP real, concorrência real e múltiplas réplicas
reais?", não "quantos req/s ele aguenta". Duas fases:

1. **baseline** — `BET` espalhado por um pool de wallets com saldo alto
   (throughput/latência sem contenção artificial), com uma fração das
   requisições reenviando deliberadamente a mesma `Idempotency-Key` +
   payload de uma submissão anterior, para confirmar idempotência sob
   concorrência real de HTTP — não só nos testes de integração.
2. **hotwallet** — o cenário obrigatório da seção 8 escalado para HTTP real:
   dezenas de workers concorrentes na MESMA wallet, com saldo baixo o
   suficiente para esgotar de verdade, observando o lock pessimista
   serializar escritas sob carga sem o saldo nunca ficar negativo.

Depois da carga: uma reconciliação (`POST .../reconciliation`) de TODAS as
wallets envolvidas, e um diff de `/metrics` (somado das 3 réplicas — cada
uma tem sua própria `Registry`, processos distintos) antes/depois da janela.

**Resultado da última execução** (relatório completo em
`test/load/results/`, ver o mais recente): ~16.700 requisições HTTP reais
(30s de baseline @ concorrência 20 + 20s de hotwallet @ concorrência 30),
**0 erros inesperados**, **590/590 replays de idempotência confirmados**
corretamente sob concorrência real, e **21/21 wallets reconciliadas sem
divergência** — incluindo a hot wallet, que foi debitada repetidamente até
esgotar o saldo (750 BRL) sem nunca ficar negativa. O experimento também
revelou um achado real de capacidade: o publicador da outbox (lote fixo de
20 mensagens/ciclo/réplica a cada 5s) não acompanha o pico de geração de
eventos desta carga — uma fração significativa das mensagens geradas
continuou na fila além da janela de dreno medida. Isso não é uma falha de
correção (nenhum evento se perde; o backoff é indefinido, ver seção acima),
mas é um limite real de throughput sustentado que valeria a pena discutir
numa conversa de capacity planning — ver a análise completa no relatório.

O próprio teste de carga encontrou um bug real antes de qualquer análise:
`POST /wallets/:walletId/reconciliation` respondia com o 201 padrão do Nest
para POST em vez de 200 (a reconciliação recalcula e relata, não cria um
recurso — mesmo racional já aplicado em `WageringController.submit()`).
Corrigido com `@HttpCode(HttpStatus.OK)`.

## Trade-offs e limitações conhecidas

- **Ledger de partidas dobradas (*double-entry bookkeeping*) não foi
  implementado** — a seção 6.4 do desafio lista isso explicitamente como
  "diferencial opcional, não requisito". Decisão consciente de escopo, não
  uma omissão: seria uma mudança estrutural no modelo de ledger já 100%
  testado (exigiria uma conta contrapartida e sempre um PAR de lançamentos
  balanceados por operação, não um lançamento por wallet como hoje), com
  risco real de desestabilizar algo já verificado de ponta a ponta, por um
  ganho marginal de pontos opcionais. O único diferencial opcional
  implementado nesta entrega foi o teste de carga (seção abaixo).
- **`INSTANCE_ID`** é definido por réplica no `docker-compose.yml` e
  documentado no `.env.example`, mas não é consumido por nenhum log ou
  métrica hoje — o `hostname` que o pino já inclui em cada linha JSON cobre
  a mesma necessidade prática (distinguir de qual container/processo um log
  veio) sem precisar de uma variável extra. Ponto de extensão óbvio se um
  dia for necessário rotular métricas por instância.
- **O lote fixo do publicador da outbox (20 mensagens/ciclo/réplica, a cada
  5s) pode acumular backlog sob carga sustentada** — descoberto pelo próprio
  teste de carga (seção acima), não por inspeção. Não é uma falha de
  correção (o backoff é indefinido, nenhum evento se perde), mas é o
  primeiro limite de throughput que apareceria em produção sob volume alto
  e sustentado; aumentar `BATCH_SIZE` ou paralelizar o claim dentro de uma
  réplica seriam os próximos passos óbvios se isso importasse na prática.
- **A suíte de concorrência principal simula múltiplas instâncias no mesmo
  processo**, não containers Docker totalmente separados — ver a seção
  "Estratégia de testes de concorrência" acima para o racional completo de
  por que isso prova a mesma garantia sem a flakiness de orquestração real,
  e por que o smoke test complementar existe para cobrir o caso literal.
- **Sem autenticação** — decisão explícita, ver seção acima.
- **Sem OpenTelemetry/dashboard** — opcionais pela seção 12 do desafio, não
  implementados.
- **Retry do outbox publisher não tem limite de tentativas** (backoff
  exponencial para sempre, teto de 5 min) — decisão deliberada, não uma
  omissão: um evento que nunca chegar a ser publicado ficaria pendurado
  indefinidamente, o que é preferível a descartar silenciosamente um evento
  de negócio já commitado.
