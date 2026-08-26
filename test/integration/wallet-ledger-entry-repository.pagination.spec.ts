import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { EntityManager, MikroORM } from '@mikro-orm/postgresql';
import { WalletOrmEntity } from '../../src/infrastructure/persistence/entities/wallet.orm-entity';
import { WagerTransactionOrmEntity } from '../../src/infrastructure/persistence/entities/wager-transaction.orm-entity';
import { WalletLedgerEntryOrmEntity } from '../../src/infrastructure/persistence/entities/wallet-ledger-entry.orm-entity';
import { WalletLedgerEntryRepository } from '../../src/infrastructure/persistence/repositories/wallet-ledger-entry.repository';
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

/**
 * Cria uma wallet + uma WagerTransaction reais (satisfaz as FKs de
 * wallet_ledger_entries) e N lançamentos alternando DEBIT/CREDIT com
 * `createdAt` estritamente crescente e controlado — necessário para testar
 * a ordem e o corte do cursor de forma determinística, sem depender do
 * relógio real da máquina de teste.
 */
async function seedWalletWithLedgerEntries(count: number): Promise<{ walletId: string; entryIds: string[] }> {
  const walletId = randomUUID();
  const playerId = `player-${randomUUID()}`;
  const transactionId = randomUUID();
  const baseTime = new Date('2026-01-01T00:00:00.000Z');

  const setupEm = em.fork();
  const wallet = new WalletOrmEntity();
  wallet.id = walletId;
  wallet.playerId = playerId;
  wallet.currency = 'BRL';
  wallet.balance = '0.00';
  wallet.version = 1;
  wallet.createdAt = baseTime;
  wallet.updatedAt = baseTime;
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
  tx.createdAt = baseTime;
  tx.status = 'PROCESSED';
  tx.processedAt = baseTime;
  setupEm.persist(tx);
  await setupEm.flush();

  const ledgerRepo = new WalletLedgerEntryRepository(setupEm);
  const entryIds: string[] = [];
  let runningBalance = Money.zero('BRL');

  for (let i = 0; i < count; i += 1) {
    const amount = Money.from({ amount: '1.00', currency: 'BRL' });
    const balanceBefore = runningBalance;
    const balanceAfter = balanceBefore.add(amount);
    runningBalance = balanceAfter;

    const entry = WalletLedgerEntry.create({
      id: randomUUID(),
      walletId,
      transactionId,
      direction: LedgerDirection.Credit,
      money: amount,
      balanceBefore,
      balanceAfter,
      // 1ms de distância entre lançamentos — suficiente para ordem
      // determinística sem depender de precisão maior do driver/coluna.
      createdAt: new Date(baseTime.getTime() + i),
    });
    entryIds.push(entry.id);
    await ledgerRepo.insert(setupEm, entry);
  }
  await setupEm.flush();

  return { walletId, entryIds };
}

describe('WalletLedgerEntryRepository — paginação por cursor', () => {
  it('pagina por (createdAt, id) sem pular nem repetir linhas', async () => {
    const { walletId, entryIds } = await seedWalletWithLedgerEntries(5);
    const repo = new WalletLedgerEntryRepository(em.fork());

    const page1 = await repo.findByWalletId(walletId, { limit: 2 });
    expect(page1.map((e) => e.id)).toEqual(entryIds.slice(0, 2));

    const page2 = await repo.findByWalletId(walletId, {
      limit: 2,
      after: { createdAt: page1[1]!.createdAt, id: page1[1]!.id },
    });
    expect(page2.map((e) => e.id)).toEqual(entryIds.slice(2, 4));

    const page3 = await repo.findByWalletId(walletId, {
      limit: 2,
      after: { createdAt: page2[1]!.createdAt, id: page2[1]!.id },
    });
    expect(page3.map((e) => e.id)).toEqual(entryIds.slice(4, 5));
  });

  it('sem cursor, devolve a primeira página na ordem de criação', async () => {
    const { walletId, entryIds } = await seedWalletWithLedgerEntries(3);
    const repo = new WalletLedgerEntryRepository(em.fork());

    const page = await repo.findByWalletId(walletId, { limit: 10 });
    expect(page.map((e) => e.id)).toEqual(entryIds);
  });

  it('respeita o default de limit (100) quando nenhum é informado', async () => {
    const { walletId } = await seedWalletWithLedgerEntries(3);
    const repo = new WalletLedgerEntryRepository(em.fork());

    const page = await repo.findByWalletId(walletId);
    expect(page).toHaveLength(3);
  });
});
