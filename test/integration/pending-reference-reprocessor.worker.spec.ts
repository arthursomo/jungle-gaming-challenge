import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { EntityManager, MikroORM } from '@mikro-orm/postgresql';
import { WalletOrmEntity } from '../../src/infrastructure/persistence/entities/wallet.orm-entity';
import { WagerTransactionOrmEntity } from '../../src/infrastructure/persistence/entities/wager-transaction.orm-entity';
import { WalletLedgerEntryOrmEntity } from '../../src/infrastructure/persistence/entities/wallet-ledger-entry.orm-entity';
import { OutboxMessageOrmEntity } from '../../src/infrastructure/persistence/entities/outbox-message.orm-entity';
import { WalletRepository } from '../../src/infrastructure/persistence/repositories/wallet.repository';
import { WagerTransactionRepository } from '../../src/infrastructure/persistence/repositories/wager-transaction.repository';
import { WalletLedgerEntryRepository } from '../../src/infrastructure/persistence/repositories/wallet-ledger-entry.repository';
import { OutboxMessageRepository } from '../../src/infrastructure/persistence/repositories/outbox-message.repository';
import { Money } from '../../src/domain/money/money';
import { WagerTransactionKind } from '../../src/domain/wager-transaction/wager-transaction';
import {
  ProcessWagerTransactionCommand,
  ProcessWagerTransactionUseCase,
} from '../../src/application/use-cases/process-wager-transaction.use-case';
import { PendingReferenceReprocessorWorker } from '../../src/infrastructure/workers/pending-reference-reprocessor.worker';
import { MetricsService } from '../../src/infrastructure/observability/metrics.service';

const TEST_DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgres://wagering_runtime:runtime_dev_only@localhost:5432/jungle_gaming';

let orm: MikroORM;
let em: EntityManager;
const activeWorkers: PendingReferenceReprocessorWorker[] = [];
const metrics = new MetricsService();

beforeAll(async () => {
  orm = await MikroORM.init<import('@mikro-orm/postgresql').PostgreSqlDriver>({
    clientUrl: TEST_DATABASE_URL,
    entities: [WalletOrmEntity, WagerTransactionOrmEntity, WalletLedgerEntryOrmEntity, OutboxMessageOrmEntity],
    discovery: { warnWhenNoEntities: false },
    debug: false,
  });
  em = orm.em;
});

afterAll(async () => {
  await orm.close(true);
});

afterEach(async () => {
  await Promise.all(activeWorkers.map((worker) => worker.onApplicationShutdown('test-cleanup')));
  activeWorkers.length = 0;
});

function buildUseCase(forkedEm: EntityManager): ProcessWagerTransactionUseCase {
  return new ProcessWagerTransactionUseCase(
    forkedEm,
    new WalletRepository(forkedEm),
    new WagerTransactionRepository(forkedEm),
    new WalletLedgerEntryRepository(forkedEm),
    new OutboxMessageRepository(),
    metrics,
  );
}

function startWorker(): PendingReferenceReprocessorWorker {
  const forkedEm = em.fork({ clear: true });
  const worker = new PendingReferenceReprocessorWorker(
    forkedEm,
    new WalletRepository(forkedEm),
    new WagerTransactionRepository(forkedEm),
    buildUseCase(forkedEm),
    metrics,
  );
  worker.onApplicationBootstrap();
  activeWorkers.push(worker);
  return worker;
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

/**
 * Insere uma WagerTransaction REFUND diretamente em PENDING_REFERENCE, com
 * `createdAt` no passado — contorna o backoff de 30s do worker
 * (`RETRY_BACKOFF_MS`) sem precisar esperar isso de verdade num teste.
 */
async function insertPendingRefund(params: {
  walletId: string;
  playerId: string;
  referenceExternalTransactionId: string;
  amount: string;
  createdAt: Date;
}): Promise<string> {
  const setupEm = em.fork();
  const id = randomUUID();
  const externalTransactionId = `refund-${randomUUID()}`;
  const row = new WagerTransactionOrmEntity();
  row.id = id;
  row.providerId = 'provider-a';
  row.externalTransactionId = externalTransactionId;
  row.idempotencyKey = `provider-a:${externalTransactionId}`;
  row.payloadHash = 'irrelevant-for-this-test';
  row.walletId = params.walletId;
  row.playerId = params.playerId;
  row.roundId = 'round-1';
  row.gameId = 'fortune-chimp';
  row.kind = 'REFUND';
  row.amount = params.amount;
  row.currency = 'BRL';
  row.referenceExternalTransactionId = params.referenceExternalTransactionId;
  row.createdAt = params.createdAt;
  row.status = 'PENDING_REFERENCE';
  setupEm.persist(row);
  await setupEm.flush();
  return id;
}

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 15_000, intervalMs = 300): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`waitUntil: condition not met within ${timeoutMs}ms`);
}

async function fetchTransactionStatus(id: string): Promise<string | undefined> {
  const row = await em.fork().findOne(WagerTransactionOrmEntity, { id });
  return row?.status;
}

async function fetchWalletBalance(walletId: string): Promise<string | undefined> {
  const row = await em.fork().findOne(WalletOrmEntity, { id: walletId });
  return row?.balance;
}

describe('PendingReferenceReprocessorWorker (contra Postgres real)', () => {
  it('resolve uma REFUND presa em PENDING_REFERENCE assim que a referência já existe', async () => {
    const { walletId, playerId } = await createWallet('100.00');

    // BET processada primeiro — a referência que a REFUND presa precisa.
    const betCommand: ProcessWagerTransactionCommand = {
      providerId: 'provider-a',
      externalTransactionId: `bet-${randomUUID()}`,
      idempotencyKey: `provider-a:bet-${randomUUID()}`,
      playerId,
      walletId,
      roundId: 'round-1',
      gameId: 'fortune-chimp',
      kind: WagerTransactionKind.Bet,
      money: Money.from({ amount: '40.00', currency: 'BRL' }),
      correlationId: randomUUID(),
    };
    const betResult = await buildUseCase(em.fork({ clear: true })).execute(betCommand);
    expect(betResult.outcome).toBe('processed');

    // REFUND presa há mais de RETRY_BACKOFF_MS, referenciando a BET acima —
    // simula um worker anterior que ficou preso em PENDING_REFERENCE (ou a
    // referência genuinamente chegou depois).
    const refundId = await insertPendingRefund({
      walletId,
      playerId,
      referenceExternalTransactionId: betCommand.externalTransactionId,
      amount: '40.00',
      createdAt: new Date(Date.now() - 60_000),
    });

    startWorker();

    await waitUntil(async () => (await fetchTransactionStatus(refundId)) === 'PROCESSED');
    await waitUntil(async () => (await fetchWalletBalance(walletId)) === '100.00');

    expect(await fetchWalletBalance(walletId)).toBe('100.00');
  });

  it('rejeita com REFERENCE_NOT_FOUND depois do TTL, sem mexer no saldo', async () => {
    const { walletId, playerId } = await createWallet('50.00');

    const refundId = await insertPendingRefund({
      walletId,
      playerId,
      referenceExternalTransactionId: `never-existed-${randomUUID()}`,
      amount: '10.00',
      // Mais velha que REFERENCE_TTL_MS (15 min) — deve ser rejeitada, não
      // reafirmada como PENDING_REFERENCE de novo.
      createdAt: new Date(Date.now() - 16 * 60 * 1000),
    });

    startWorker();

    await waitUntil(async () => (await fetchTransactionStatus(refundId)) === 'REJECTED');

    const row = await em.fork().findOne(WagerTransactionOrmEntity, { id: refundId });
    expect(row?.failureCode).toBe('REFERENCE_NOT_FOUND');

    expect(await fetchWalletBalance(walletId)).toBe('50.00');
  });
});
