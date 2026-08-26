import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { EntityManager, MikroORM } from '@mikro-orm/postgresql';
import { WalletOrmEntity } from '../../src/infrastructure/persistence/entities/wallet.orm-entity';
import { WagerTransactionOrmEntity } from '../../src/infrastructure/persistence/entities/wager-transaction.orm-entity';
import { WalletLedgerEntryOrmEntity } from '../../src/infrastructure/persistence/entities/wallet-ledger-entry.orm-entity';
import { WalletRepository } from '../../src/infrastructure/persistence/repositories/wallet.repository';
import { WalletLedgerEntryRepository } from '../../src/infrastructure/persistence/repositories/wallet-ledger-entry.repository';
import { ReconcileWalletUseCase } from '../../src/application/use-cases/reconcile-wallet.use-case';
import { Money } from '../../src/domain/money/money';
import { LedgerDirection, WalletLedgerEntry } from '../../src/domain/ledger/wallet-ledger-entry';

const TEST_DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgres://wagering_runtime:runtime_dev_only@localhost:5432/jungle_gaming';

let orm: MikroORM;
let em: EntityManager;

beforeAll(async () => {
  orm = await MikroORM.init<import('@mikro-orm/postgresql').PostgreSqlDriver>({
    clientUrl: TEST_DATABASE_URL,
    entities: [WalletOrmEntity, WagerTransactionOrmEntity, WalletLedgerEntryOrmEntity],
    discovery: { warnWhenNoEntities: false },
    debug: false,
  });
  em = orm.em;
});

afterAll(async () => {
  await orm.close(true);
});

function buildUseCase(forkedEm: EntityManager): ReconcileWalletUseCase {
  return new ReconcileWalletUseCase(new WalletRepository(forkedEm), new WalletLedgerEntryRepository(forkedEm));
}

/**
 * Cria a wallet + UMA WagerTransaction real (satisfaz a FK
 * `wallet_ledger_entries.transaction_id -> wager_transactions.id`) —
 * reaproveitada por todos os lançamentos de ledger do teste, já que a FK não
 * exige unicidade por lançamento (só que a linha exista).
 */
async function createWalletWithTransaction(balance: string): Promise<{ walletId: string; transactionId: string }> {
  const walletId = randomUUID();
  const transactionId = randomUUID();
  const playerId = `player-${randomUUID()}`;
  const now = new Date();

  const setupEm = em.fork();
  const wallet = new WalletOrmEntity();
  wallet.id = walletId;
  wallet.playerId = playerId;
  wallet.currency = 'BRL';
  wallet.balance = balance;
  wallet.version = 1;
  wallet.createdAt = now;
  wallet.updatedAt = now;
  setupEm.persist(wallet);
  await setupEm.flush();

  const tx = new WagerTransactionOrmEntity();
  tx.id = transactionId;
  tx.providerId = 'provider-a';
  tx.externalTransactionId = `ext-${randomUUID()}`;
  tx.idempotencyKey = `provider-a:${tx.externalTransactionId}`;
  tx.payloadHash = 'irrelevant-for-this-test';
  tx.walletId = walletId;
  tx.playerId = playerId;
  tx.roundId = 'round-1';
  tx.gameId = 'fortune-chimp';
  tx.kind = 'BET';
  tx.amount = '1.00';
  tx.currency = 'BRL';
  tx.createdAt = now;
  tx.status = 'PROCESSED';
  tx.processedAt = now;
  setupEm.persist(tx);
  await setupEm.flush();

  return { walletId, transactionId };
}

async function insertLedgerEntry(params: {
  walletId: string;
  transactionId: string;
  direction: LedgerDirection;
  amount: string;
  balanceBefore: string;
  balanceAfter: string;
  createdAt: Date;
}): Promise<void> {
  const setupEm = em.fork();
  const entry = WalletLedgerEntry.create({
    id: randomUUID(),
    walletId: params.walletId,
    transactionId: params.transactionId,
    direction: params.direction,
    money: Money.from({ amount: params.amount, currency: 'BRL' }),
    balanceBefore: Money.from({ amount: params.balanceBefore, currency: 'BRL' }),
    balanceAfter: Money.from({ amount: params.balanceAfter, currency: 'BRL' }),
    createdAt: params.createdAt,
  });
  await new WalletLedgerEntryRepository(setupEm).insert(setupEm, entry);
  await setupEm.flush();
}

describe('ReconcileWalletUseCase (contra Postgres real)', () => {
  it('devolve consistent:true quando o saldo bate com o ledger', async () => {
    const { walletId, transactionId } = await createWalletWithTransaction('60.00');
    const base = new Date('2026-01-01T00:00:00.000Z');
    await insertLedgerEntry({
      walletId,
      transactionId,
      direction: LedgerDirection.Credit,
      amount: '100.00',
      balanceBefore: '0.00',
      balanceAfter: '100.00',
      createdAt: base,
    });
    await insertLedgerEntry({
      walletId,
      transactionId,
      direction: LedgerDirection.Debit,
      amount: '40.00',
      balanceBefore: '100.00',
      balanceAfter: '60.00',
      createdAt: new Date(base.getTime() + 1),
    });

    const result = await buildUseCase(em.fork({ clear: true })).execute(walletId);

    expect(result).not.toBeNull();
    expect(result!.consistent).toBe(true);
    expect(result!.storedBalance).toEqual({ amount: '60.00', currency: 'BRL' });
    expect(result!.calculatedBalance).toEqual({ amount: '60.00', currency: 'BRL' });
    expect(result!.difference).toEqual({ amount: '0.00', currency: 'BRL' });
    expect(result!.checkedEntries).toBe(2);
  });

  it('devolve consistent:false com a diferença correta quando o saldo diverge do ledger', async () => {
    const { walletId, transactionId } = await createWalletWithTransaction('999.00'); // saldo armazenado deliberadamente errado
    await insertLedgerEntry({
      walletId,
      transactionId,
      direction: LedgerDirection.Credit,
      amount: '100.00',
      balanceBefore: '0.00',
      balanceAfter: '100.00',
      createdAt: new Date(),
    });

    const result = await buildUseCase(em.fork({ clear: true })).execute(walletId);

    expect(result).not.toBeNull();
    expect(result!.consistent).toBe(false);
    expect(result!.storedBalance).toEqual({ amount: '999.00', currency: 'BRL' });
    expect(result!.calculatedBalance).toEqual({ amount: '100.00', currency: 'BRL' });
    expect(result!.difference).toEqual({ amount: '899.00', currency: 'BRL' });
    expect(result!.checkedEntries).toBe(1);
  });

  it('devolve null para wallet inexistente', async () => {
    const result = await buildUseCase(em.fork({ clear: true })).execute(randomUUID());
    expect(result).toBeNull();
  });

  it('soma corretamente uma sequência de lançamentos CREDIT/DEBIT alternados', async () => {
    const { walletId, transactionId } = await createWalletWithTransaction('10.00');
    const base = new Date('2026-02-01T00:00:00.000Z');
    // +10 (0->10), -10 (10->0), +10 (0->10) = 10.00, batendo com o saldo armazenado.
    // Cada lançamento precisa da própria aritmética balanceBefore/After
    // consistente (WalletLedgerEntry.create() valida isso) — não é uma
    // sequência real encadeada, só três entradas independentes válidas.
    await insertLedgerEntry({
      walletId,
      transactionId,
      direction: LedgerDirection.Credit,
      amount: '10.00',
      balanceBefore: '0.00',
      balanceAfter: '10.00',
      createdAt: new Date(base.getTime()),
    });
    await insertLedgerEntry({
      walletId,
      transactionId,
      direction: LedgerDirection.Debit,
      amount: '10.00',
      balanceBefore: '10.00',
      balanceAfter: '0.00',
      createdAt: new Date(base.getTime() + 1),
    });
    await insertLedgerEntry({
      walletId,
      transactionId,
      direction: LedgerDirection.Credit,
      amount: '10.00',
      balanceBefore: '0.00',
      balanceAfter: '10.00',
      createdAt: new Date(base.getTime() + 2),
    });

    const result = await buildUseCase(em.fork({ clear: true })).execute(walletId);
    expect(result!.consistent).toBe(true);
    expect(result!.checkedEntries).toBe(3);
  });
});
