import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { Client } from 'pg';
import { EntityManager, MikroORM } from '@mikro-orm/postgresql';
import { PurgeQueueCommand, ReceiveMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { OutboxMessageOrmEntity } from '../../src/infrastructure/persistence/entities/outbox-message.orm-entity';
import { OutboxMessageRepository } from '../../src/infrastructure/persistence/repositories/outbox-message.repository';
import { OutboxMessage } from '../../src/domain/messaging/outbox-message';
import { WagerTransactionProcessed } from '../../src/domain/messaging/events';
import { WagerTransaction, WagerTransactionKind } from '../../src/domain/wager-transaction/wager-transaction';
import { Money } from '../../src/domain/money/money';
import { OutboxPublisherWorker } from '../../src/infrastructure/workers/outbox-publisher.worker';
import { MetricsService } from '../../src/infrastructure/observability/metrics.service';

const TEST_DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgres://wagering_runtime:runtime_dev_only@localhost:5432/jungle_gaming';
const INTEGRATION_EVENTS_QUEUE_URL =
  process.env['SQS_INTEGRATION_EVENTS_QUEUE_URL'] ?? 'http://localhost:4566/000000000000/integration-events.fifo';

/**
 * Mesmo padrão de `outbox-repository.concurrency.spec.ts` (CLAUDE.md, lição
 * 6.3): `claimDue()` opera sobre a tabela inteira, sem escopo por execução
 * de teste — sem TRUNCATE aqui, linhas deixadas por OUTROS arquivos de teste
 * (que criam outbox messages e nunca as publicam) seriam reivindicadas por
 * este worker antes da mensagem que o teste realmente criou, inundando o
 * lote. `wagering_runtime` não tem privilégio de TRUNCATE (migration 0006),
 * então usa a credencial de admin, nunca a mesma conexão sob teste.
 */
const ADMIN_DATABASE_URL =
  process.env['MIGRATOR_DATABASE_URL'] ?? 'postgres://postgres:postgres_dev_only@localhost:5432/jungle_gaming';

let orm: MikroORM;
let em: EntityManager;
let sqs: SQSClient;
const activeWorkers: OutboxPublisherWorker[] = [];

beforeAll(async () => {
  orm = await MikroORM.init<import('@mikro-orm/postgresql').PostgreSqlDriver>({
    clientUrl: TEST_DATABASE_URL,
    entities: [OutboxMessageOrmEntity],
    discovery: { warnWhenNoEntities: false },
    debug: false,
  });
  em = orm.em;

  sqs = new SQSClient({
    region: process.env['AWS_REGION'] ?? 'us-east-1',
    endpoint: process.env['AWS_ENDPOINT_URL'] ?? 'http://localhost:4566',
    credentials: { accessKeyId: 'localstack', secretAccessKey: 'localstack' },
  });

  const adminClient = new Client({ connectionString: ADMIN_DATABASE_URL });
  await adminClient.connect();
  await adminClient.query('TRUNCATE outbox_messages');
  await adminClient.end();
});

afterAll(async () => {
  await orm.close(true);
});

// Mesma fila real compartilhada entre execuções — purga antes de cada teste
// (mesmo padrão de `wager-transactions.consumer.spec.ts`).
beforeEach(async () => {
  await sqs.send(new PurgeQueueCommand({ QueueUrl: INTEGRATION_EVENTS_QUEUE_URL }));
});

afterEach(async () => {
  await Promise.all(activeWorkers.map((worker) => worker.onApplicationShutdown('test-cleanup')));
  activeWorkers.length = 0;
});

function buildSqsClient(): SQSClient {
  return new SQSClient({
    region: process.env['AWS_REGION'] ?? 'us-east-1',
    endpoint: process.env['AWS_ENDPOINT_URL'] ?? 'http://localhost:4566',
    credentials: { accessKeyId: 'localstack', secretAccessKey: 'localstack' },
  });
}

function startWorker(): OutboxPublisherWorker {
  const forkedEm = em.fork({ clear: true });
  const worker = new OutboxPublisherWorker(
    forkedEm,
    new OutboxMessageRepository(),
    buildSqsClient(),
    new MetricsService(),
  );
  worker.onApplicationBootstrap();
  activeWorkers.push(worker);
  return worker;
}

async function insertOutboxMessage(aggregateId: string): Promise<string> {
  // `WagerTransactionProcessed.from()` (não `new`, que é protegido de
  // propósito) exige uma `WagerTransaction` real com `processedAt` —
  // construída aqui só como veículo para gerar um evento válido de teste,
  // nunca persistida.
  const transaction = WagerTransaction.create({
    providerId: 'provider-a',
    externalTransactionId: `ext-${randomUUID()}`,
    idempotencyKey: `provider-a:ext-${randomUUID()}`,
    payloadHash: 'irrelevant-for-this-test',
    walletId: aggregateId,
    playerId: `player-${randomUUID()}`,
    roundId: 'round-1',
    gameId: 'fortune-chimp',
    kind: WagerTransactionKind.Bet,
    money: Money.from({ amount: '10.00', currency: 'BRL' }),
  });
  transaction.markProcessed(undefined);

  const event = WagerTransactionProcessed.from(transaction, { correlationId: randomUUID() });
  const message = OutboxMessage.enqueue(event);

  const setupEm = em.fork();
  await new OutboxMessageRepository().insert(setupEm, message);
  await setupEm.flush();
  return message.id;
}

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 15_000, intervalMs = 300): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`waitUntil: condition not met within ${timeoutMs}ms`);
}

async function fetchOutboxRow(id: string): Promise<OutboxMessageOrmEntity | null> {
  return em.fork().findOne(OutboxMessageOrmEntity, { id });
}

describe('OutboxPublisherWorker (contra SQS/LocalStack e Postgres reais)', () => {
  it('publica uma mensagem pendente em integration-events.fifo e marca como publicada', async () => {
    const aggregateId = randomUUID();
    const messageId = await insertOutboxMessage(aggregateId);

    startWorker();

    await waitUntil(async () => {
      const row = await fetchOutboxRow(messageId);
      return row?.publishedAt != null;
    });

    const row = await fetchOutboxRow(messageId);
    expect(row?.publishedAt).toBeTruthy();
    expect(row?.attempts).toBe(0);

    const received = await sqs.send(
      new ReceiveMessageCommand({ QueueUrl: INTEGRATION_EVENTS_QUEUE_URL, WaitTimeSeconds: 5, MaxNumberOfMessages: 10 }),
    );
    const match = (received.Messages ?? []).find((m) => m.Body?.includes(messageId));
    expect(match).toBeTruthy();
    const body = JSON.parse(match!.Body!);
    expect(body.eventType).toBe('WagerTransactionProcessed');
    expect(body.aggregateId).toBe(aggregateId);
  });

  it('não republica uma mensagem já publicada', async () => {
    const aggregateId = randomUUID();
    const messageId = await insertOutboxMessage(aggregateId);

    startWorker();
    await waitUntil(async () => {
      const row = await fetchOutboxRow(messageId);
      return row?.publishedAt != null;
    });

    // Drena a fila (a mensagem já publicada) antes de checar que nada novo chega.
    await sqs.send(new PurgeQueueCommand({ QueueUrl: INTEGRATION_EVENTS_QUEUE_URL }));

    // Sem novo evento esperado — só um tempo fixo curto pra dar chance a um
    // (incorreto) reenvio acontecer antes de checar que a fila continua vazia.
    await new Promise((resolve) => setTimeout(resolve, 6_000));

    const received = await sqs.send(
      new ReceiveMessageCommand({ QueueUrl: INTEGRATION_EVENTS_QUEUE_URL, WaitTimeSeconds: 2, MaxNumberOfMessages: 10 }),
    );
    expect(received.Messages ?? []).toHaveLength(0);
  }, 15_000); // sleep deliberado de 6s (linha acima) + polling — excede o timeout padrão de 5s do bun test.
});
