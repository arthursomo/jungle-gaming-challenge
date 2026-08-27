import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { EntityManager, MikroORM } from '@mikro-orm/postgresql';
import {
  DeleteMessageCommand,
  PurgeQueueCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import { WalletOrmEntity } from '../../src/infrastructure/persistence/entities/wallet.orm-entity';
import { WagerTransactionOrmEntity } from '../../src/infrastructure/persistence/entities/wager-transaction.orm-entity';
import { WalletLedgerEntryOrmEntity } from '../../src/infrastructure/persistence/entities/wallet-ledger-entry.orm-entity';
import { OutboxMessageOrmEntity } from '../../src/infrastructure/persistence/entities/outbox-message.orm-entity';
import { InboxMessageOrmEntity } from '../../src/infrastructure/persistence/entities/inbox-message.orm-entity';
import { WalletRepository } from '../../src/infrastructure/persistence/repositories/wallet.repository';
import { WagerTransactionRepository } from '../../src/infrastructure/persistence/repositories/wager-transaction.repository';
import { WalletLedgerEntryRepository } from '../../src/infrastructure/persistence/repositories/wallet-ledger-entry.repository';
import { OutboxMessageRepository } from '../../src/infrastructure/persistence/repositories/outbox-message.repository';
import { InboxMessageRepository } from '../../src/infrastructure/persistence/repositories/inbox-message.repository';
import { ProcessWagerTransactionUseCase } from '../../src/application/use-cases/process-wager-transaction.use-case';
import { WagerTransactionsConsumer } from '../../src/infrastructure/messaging/wager-transactions.consumer';
import { MetricsService } from '../../src/infrastructure/observability/metrics.service';

const TEST_DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgres://wagering_runtime:runtime_dev_only@localhost:5432/jungle_gaming';
const QUEUE_URL =
  process.env['SQS_WAGER_TRANSACTIONS_QUEUE_URL'] ?? 'http://localhost:4566/000000000000/wager-transactions.fifo';
const DLQ_URL =
  process.env['SQS_WAGER_TRANSACTIONS_DLQ_URL'] ?? 'http://localhost:4566/000000000000/wager-transactions-dlq.fifo';

let orm: MikroORM;
let em: EntityManager;
let sqs: SQSClient;
const activeConsumers: WagerTransactionsConsumer[] = [];
const metrics = new MetricsService();

beforeAll(async () => {
  orm = await MikroORM.init<import('@mikro-orm/postgresql').PostgreSqlDriver>({
    clientUrl: TEST_DATABASE_URL,
    entities: [
      WalletOrmEntity,
      WagerTransactionOrmEntity,
      WalletLedgerEntryOrmEntity,
      OutboxMessageOrmEntity,
      InboxMessageOrmEntity,
    ],
    discovery: { warnWhenNoEntities: false },
    debug: false,
  });
  em = orm.em;

  sqs = new SQSClient({
    region: process.env['AWS_REGION'] ?? 'us-east-1',
    endpoint: process.env['AWS_ENDPOINT_URL'] ?? 'http://localhost:4566',
    credentials: { accessKeyId: 'localstack', secretAccessKey: 'localstack' },
  });
});

afterAll(async () => {
  await orm.close(true);
});

// Mesma fila real compartilhada por todos os testes deste arquivo (não há
// "TRUNCATE" para SQS) — `PurgeQueueCommand` nas duas filas antes de CADA
// teste é o equivalente: garante que nenhuma mensagem perdida de uma
// execução anterior (ex.: um teste que deu timeout e nunca chegou a
// consumir/apagar a própria mensagem) contamine o teste seguinte.
beforeEach(async () => {
  await sqs.send(new PurgeQueueCommand({ QueueUrl: QUEUE_URL }));
  await sqs.send(new PurgeQueueCommand({ QueueUrl: DLQ_URL }));
});

// Cada teste liga seu próprio consumer e desliga no fim — evita um consumer
// de um teste anterior ficar rodando e competir por mensagens com o teste
// seguinte (mesma preocupação da lição 6.3, adaptada para fila em vez de
// tabela: aqui não há "TRUNCATE" possível, o isolamento é por ciclo de vida).
afterEach(async () => {
  await Promise.all(activeConsumers.map((consumer) => consumer.onApplicationShutdown('test-cleanup')));
  activeConsumers.length = 0;
}, 10_000); // shutdown espera o poll em andamento (até RECEIVE_WAIT_TIME_SECONDS=5s) — o timeout padrão de 5s do bun test para hooks é uma corrida apertada demais contra isso.

function buildSqsClient(): SQSClient {
  return new SQSClient({
    region: process.env['AWS_REGION'] ?? 'us-east-1',
    endpoint: process.env['AWS_ENDPOINT_URL'] ?? 'http://localhost:4566',
    credentials: { accessKeyId: 'localstack', secretAccessKey: 'localstack' },
  });
}

function startConsumer(): WagerTransactionsConsumer {
  const forkedEm = em.fork({ clear: true });
  const consumer = new WagerTransactionsConsumer(
    buildSqsClient(),
    new ProcessWagerTransactionUseCase(
      forkedEm,
      new WalletRepository(forkedEm),
      new WagerTransactionRepository(forkedEm),
      new WalletLedgerEntryRepository(forkedEm),
      new OutboxMessageRepository(),
      metrics,
    ),
    new InboxMessageRepository(forkedEm),
    forkedEm,
    metrics,
  );
  consumer.onApplicationBootstrap();
  activeConsumers.push(consumer);
  return consumer;
}

async function createWallet(balance: string): Promise<{ walletId: string; playerId: string }> {
  const walletId = randomUUID();
  const playerId = `player-${randomUUID()}`;
  const now = new Date();
  const setupEm = em.fork();
  const row = new WalletOrmEntity();
  row.id = walletId;
  row.playerId = playerId;
  row.currency = 'BRL';
  row.balance = balance;
  row.version = 1;
  row.createdAt = now;
  row.updatedAt = now;
  setupEm.persist(row);
  await setupEm.flush();
  return { walletId, playerId };
}

function buildBetMessageBody(params: {
  messageId: string;
  walletId: string;
  playerId: string;
  externalTransactionId: string;
  amount: string;
}): string {
  return JSON.stringify({
    messageId: params.messageId,
    type: 'WagerTransactionRequested',
    occurredAt: new Date().toISOString(),
    data: {
      providerId: 'provider-a',
      externalTransactionId: params.externalTransactionId,
      idempotencyKey: `provider-a:${params.externalTransactionId}`,
      playerId: params.playerId,
      walletId: params.walletId,
      roundId: 'round-1',
      gameId: 'fortune-chimp',
      kind: 'BET',
      money: { amount: params.amount, currency: 'BRL' },
    },
  });
}

/**
 * `groupId` NÃO pode ser um valor fixo repetido entre testes — numa fila
 * FIFO, mensagens do MESMO grupo são processadas em ordem estrita, então um
 * valor fixo faria uma mensagem "presa" de um teste (ou de uma execução
 * anterior que deu timeout) bloquear as mensagens de TODOS os testes
 * seguintes atrás dela no mesmo grupo. Cada teste usa seu próprio walletId
 * (ou um UUID, quando não há wallet real) como `groupId` — isolado por
 * natureza, e reflete o uso pretendido em produção (agrupar por wallet).
 */
async function sendRaw(body: string, groupId: string): Promise<void> {
  await sqs.send(new SendMessageCommand({ QueueUrl: QUEUE_URL, MessageBody: body, MessageGroupId: groupId }));
}

/** Espera até `predicate` retornar `true`, verificando a cada `intervalMs`, com um teto de tempo. */
async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 15_000, intervalMs = 300): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`waitUntil: condition not met within ${timeoutMs}ms`);
}

/**
 * Fork NOVO a cada chamada, de propósito — reutilizar um único `EntityManager`
 * entre as iterações de um polling faria `findOne` devolver a entidade já
 * cacheada no identity map em vez de reconsultar o banco, o que faria a
 * espera por uma mudança de saldo nunca detectar a mudança de verdade.
 */
async function fetchWalletBalance(walletId: string): Promise<string | undefined> {
  const row = await em.fork().findOne(WalletOrmEntity, { id: walletId });
  return row?.balance;
}

async function fetchWallet(walletId: string): Promise<WalletOrmEntity | null> {
  return em.fork().findOne(WalletOrmEntity, { id: walletId });
}

describe('WagerTransactionsConsumer (contra SQS/LocalStack e Postgres reais)', () => {
  it('processa uma mensagem BET válida e debita a wallet', async () => {
    const { walletId, playerId } = await createWallet('100.00');
    const messageId = `msg-${randomUUID()}`;
    const externalTransactionId = `ext-${randomUUID()}`;

    startConsumer();
    await sendRaw(
      buildBetMessageBody({ messageId, walletId, playerId, externalTransactionId, amount: '20.00' }),
      walletId,
    );

    await waitUntil(async () => (await fetchWalletBalance(walletId)) === '80.00');

    expect(await fetchWalletBalance(walletId)).toBe('80.00');

    const inboxRow = await em.fork().findOne(InboxMessageOrmEntity, {
      consumerName: 'wager-transactions-consumer',
      messageId,
    });
    expect(inboxRow?.processedAt).toBeTruthy();
  }, 20_000); // orçamento padrão de waitUntil (15s) + margem — o timeout padrão de 5s do bun test não é suficiente aqui.

  it('não duplica o efeito quando a mesma mensagem (messageId) é reentregue', async () => {
    const { walletId, playerId } = await createWallet('100.00');
    const messageId = `msg-${randomUUID()}`;
    const externalTransactionId = `ext-${randomUUID()}`;
    const body = buildBetMessageBody({ messageId, walletId, playerId, externalTransactionId, amount: '15.00' });

    startConsumer();
    await sendRaw(body, walletId);

    await waitUntil(async () => (await fetchWalletBalance(walletId)) === '85.00');

    // Mesmo messageId/idempotencyKey, bytes diferentes (espaço extra) — não
    // deve ser deduplicado pelo próprio SQS (ContentBasedDeduplication olha
    // os bytes brutos do corpo), forçando a segunda entrega a chegar de
    // verdade ao consumer e exercitar a dedup por inbox.
    await sendRaw(body.replace('"type"', ' "type"'), walletId);

    // Sem uma segunda mudança de saldo pra esperar, damos um tempo fixo
    // curto pro consumer ter chance de processar a redelivery (se fosse,
    // erradamente, duplicar o efeito) antes de checar que nada mudou.
    await new Promise((resolve) => setTimeout(resolve, 3_000));

    const walletRow = await fetchWallet(walletId);
    expect(walletRow?.balance).toBe('85.00');
    expect(walletRow?.version).toBe(2);

    const txRows = await em.fork().find(WagerTransactionOrmEntity, { externalTransactionId });
    expect(txRows).toHaveLength(1);
  }, 20_000); // orçamento padrão de waitUntil (15s) + o sleep fixo de 3s + margem.

  it('roteia uma mensagem malformada direto pra DLQ, sem tentar reprocessar', async () => {
    const messageId = `msg-${randomUUID()}`;
    const malformedBody = JSON.stringify({
      messageId,
      type: 'WagerTransactionRequested',
      occurredAt: new Date().toISOString(),
      data: { walletId: randomUUID() }, // faltando providerId, externalTransactionId, etc.
    });

    startConsumer();
    await sendRaw(malformedBody, randomUUID());

    await waitUntil(async () => {
      const response = await sqs.send(
        new ReceiveMessageCommand({ QueueUrl: DLQ_URL, WaitTimeSeconds: 2, MaxNumberOfMessages: 10 }),
      );
      const found = (response.Messages ?? []).find((m) => m.Body?.includes(messageId));
      if (found?.ReceiptHandle) {
        await sqs.send(new DeleteMessageCommand({ QueueUrl: DLQ_URL, ReceiptHandle: found.ReceiptHandle }));
        return true;
      }
      return false;
    }, 20_000);
  }, 25_000); // orçamento do waitUntil acima (20s) + margem — sem isso, o timeout padrão de 5s do bun test mata o teste antes.
});
