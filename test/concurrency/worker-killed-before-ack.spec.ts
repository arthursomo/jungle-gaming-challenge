import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { EntityManager, MikroORM } from '@mikro-orm/postgresql';
import { GetQueueAttributesCommand, PurgeQueueCommand, SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { WalletOrmEntity } from '../../src/infrastructure/persistence/entities/wallet.orm-entity';
import { WagerTransactionOrmEntity } from '../../src/infrastructure/persistence/entities/wager-transaction.orm-entity';
import { WalletLedgerEntryOrmEntity } from '../../src/infrastructure/persistence/entities/wallet-ledger-entry.orm-entity';
import { InboxMessageOrmEntity } from '../../src/infrastructure/persistence/entities/inbox-message.orm-entity';
import { OutboxMessageOrmEntity } from '../../src/infrastructure/persistence/entities/outbox-message.orm-entity';
import { WalletRepository } from '../../src/infrastructure/persistence/repositories/wallet.repository';
import { WagerTransactionRepository } from '../../src/infrastructure/persistence/repositories/wager-transaction.repository';
import { WalletLedgerEntryRepository } from '../../src/infrastructure/persistence/repositories/wallet-ledger-entry.repository';
import { OutboxMessageRepository } from '../../src/infrastructure/persistence/repositories/outbox-message.repository';
import { InboxMessageRepository } from '../../src/infrastructure/persistence/repositories/inbox-message.repository';
import { OpenWalletUseCase } from '../../src/application/use-cases/open-wallet.use-case';
import { ProcessWagerTransactionUseCase } from '../../src/application/use-cases/process-wager-transaction.use-case';
import { Money } from '../../src/domain/money/money';
import { WagerTransactionsConsumer } from '../../src/infrastructure/messaging/wager-transactions.consumer';
import { MetricsService } from '../../src/infrastructure/observability/metrics.service';

const TEST_DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgres://wagering_runtime:runtime_dev_only@localhost:5432/jungle_gaming';
const QUEUE_URL =
  process.env['SQS_WAGER_TRANSACTIONS_QUEUE_URL'] ?? 'http://localhost:4566/000000000000/wager-transactions.fifo';

let orm: MikroORM;
let em: EntityManager;
let sqs: SQSClient;
// Instância única, compartilhada entre consumerA/consumerB — só precisa
// existir para satisfazer o construtor do use case, nada aqui lê métricas.
const metrics = new MetricsService();

beforeAll(async () => {
  orm = await MikroORM.init<import('@mikro-orm/postgresql').PostgreSqlDriver>({
    clientUrl: TEST_DATABASE_URL,
    entities: [
      WalletOrmEntity,
      WagerTransactionOrmEntity,
      WalletLedgerEntryOrmEntity,
      InboxMessageOrmEntity,
      OutboxMessageOrmEntity,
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

  await sqs.send(new PurgeQueueCommand({ QueueUrl: QUEUE_URL }));
});

afterAll(async () => {
  await orm.close(true);
});

function buildConsumer(): WagerTransactionsConsumer {
  const forkedEm = em.fork({ clear: true });
  return new WagerTransactionsConsumer(
    sqs,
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
}

async function openWallet(balance: string): Promise<{ walletId: string; playerId: string }> {
  const playerId = `player-${randomUUID()}`;
  const forkedEm = em.fork({ clear: true });
  const useCase = new OpenWalletUseCase(
    forkedEm,
    new WalletRepository(forkedEm),
    new WagerTransactionRepository(forkedEm),
    new WalletLedgerEntryRepository(forkedEm),
    new OutboxMessageRepository(),
    metrics,
  );
  const result = await useCase.execute({
    playerId,
    initialBalance: Money.from({ amount: balance, currency: 'BRL' }),
    correlationId: randomUUID(),
  });
  if (result.outcome !== 'opened') throw new Error('setup failed: wallet not opened');
  return { walletId: result.wallet.id, playerId };
}

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 45_000, intervalMs = 300): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`waitUntil: condition not met within ${timeoutMs}ms`);
}

async function fetchWalletBalance(walletId: string): Promise<string | undefined> {
  const row = await em.fork().findOne(WalletOrmEntity, { id: walletId });
  return row?.balance;
}

describe('Seção 13.5 — worker morto entre o commit e o ack', () => {
  it('não duplica o débito quando o consumer "morre" logo após commitar, antes de confirmar a mensagem no SQS', async () => {
    const { walletId, playerId } = await openWallet('100.00');
    const externalTransactionId = `killed-before-ack-${randomUUID()}`;
    const messageId = `msg-${randomUUID()}`;

    const body = JSON.stringify({
      messageId,
      type: 'WagerTransactionRequested',
      occurredAt: new Date().toISOString(),
      data: {
        providerId: 'provider-a',
        externalTransactionId,
        idempotencyKey: `provider-a:${externalTransactionId}`,
        playerId,
        walletId,
        roundId: 'round-1',
        gameId: 'fortune-chimp',
        kind: 'BET',
        money: { amount: '30.00', currency: 'BRL' },
      },
    });
    await sqs.send(new SendMessageCommand({ QueueUrl: QUEUE_URL, MessageBody: body, MessageGroupId: walletId }));

    // Consumer A: `ack()` sobrescrito para NUNCA confirmar a mensagem —
    // simula o processo morrendo exatamente entre o commit da transação de
    // negócio (que já aconteceu de verdade, no Postgres) e a chamada que
    // apagaria a mensagem do SQS. Não é preciso matar um processo de
    // verdade: do ponto de vista do SQS, uma mensagem nunca confirmada e uma
    // mensagem cujo consumidor morreu são exatamente a mesma coisa — as duas
    // voltam a ficar visíveis sozinhas quando o VisibilityTimeout expira.
    const consumerA = buildConsumer();
    (consumerA as unknown as { ack: () => Promise<void> }).ack = async () => {
      /* nunca confirma — mensagem permanece na fila até o VisibilityTimeout expirar */
    };
    consumerA.onApplicationBootstrap();

    // Prova de que o COMMIT realmente aconteceu antes da "morte" — não
    // estamos só confiando que aconteceu, estamos vendo o saldo debitado.
    await waitUntil(async () => (await fetchWalletBalance(walletId)) === '70.00');

    await consumerA.onApplicationShutdown('simulated-death-before-ack');

    // O VisibilityTimeout do consumer é de 30s (RECEIVE_WAIT_TIME_SECONDS/
    // VISIBILITY_TIMEOUT_SECONDS em wager-transactions.consumer.ts) — a
    // mensagem só volta a ficar visível para um novo receive depois disso.
    // Consumer B é uma instância NOVA e SEM patch nenhum — o `ack()` real.
    const consumerB = buildConsumer();
    consumerB.onApplicationBootstrap();

    try {
      // Sinal positivo de que a redelivery aconteceu e foi tratada: a fila
      // fica vazia de novo (consumer B recebeu, reconheceu via inbox que já
      // estava processada, e confirmou/apagou a mensagem). Espera até 45s —
      // folga sobre os 30s de VisibilityTimeout + os ciclos de poll de 5s.
      await waitUntil(async () => {
        const attrs = await sqs.send(
          new GetQueueAttributesCommand({
            QueueUrl: QUEUE_URL,
            AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'],
          }),
        );
        const visible = Number(attrs.Attributes?.['ApproximateNumberOfMessages'] ?? '1');
        const inFlight = Number(attrs.Attributes?.['ApproximateNumberOfMessagesNotVisible'] ?? '1');
        return visible === 0 && inFlight === 0;
      }, 45_000);

      const walletRow = await em.fork().findOne(WalletOrmEntity, { id: walletId });
      expect(walletRow?.balance).toBe('70.00'); // não 40.00 — não debitou duas vezes
      expect(walletRow?.version).toBe(2); // um único débito

      const txRows = await em.fork().find(WagerTransactionOrmEntity, { externalTransactionId });
      expect(txRows).toHaveLength(1);

      const ledgerRows = await em.fork().find(WalletLedgerEntryOrmEntity, { walletId });
      expect(ledgerRows).toHaveLength(2); // OPENING + o único débito

      // Prova de que o mecanismo real que evitou a duplicata foi o dedup por
      // inbox (a segunda entrega foi reconhecida e pulada), não só sorte —
      // uma única linha de inbox para este messageId, já marcada processada
      // desde a PRIMEIRA tentativa (consumer A).
      const inboxRow = await em
        .fork()
        .findOne(InboxMessageOrmEntity, { consumerName: 'wager-transactions-consumer', messageId });
      expect(inboxRow?.processedAt).toBeTruthy();
    } finally {
      await consumerB.onApplicationShutdown('test-cleanup');
    }
  }, 60_000);
});
