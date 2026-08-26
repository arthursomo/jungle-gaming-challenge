import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { EntityManager, MikroORM } from '@mikro-orm/postgresql';
import { WalletOrmEntity } from '../../src/infrastructure/persistence/entities/wallet.orm-entity';
import { WagerTransactionOrmEntity } from '../../src/infrastructure/persistence/entities/wager-transaction.orm-entity';
import { WalletLedgerEntryOrmEntity } from '../../src/infrastructure/persistence/entities/wallet-ledger-entry.orm-entity';
import { WalletRepository } from '../../src/infrastructure/persistence/repositories/wallet.repository';
import { WalletLedgerEntryRepository } from '../../src/infrastructure/persistence/repositories/wallet-ledger-entry.repository';
import { Money } from '../../src/domain/money/money';
import { InsufficientBalanceError } from '../../src/domain/wallet/wallet.errors';

/**
 * Conecta como `wagering_runtime` — o mesmo role restrito que a aplicação
 * usa em produção, não o superuser das migrations. Isso testa, de brinde,
 * que os GRANTs da migration 0006 são suficientes para o fluxo real
 * (SELECT/UPDATE em wallets, SELECT/INSERT em wallet_ledger_entries).
 */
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

/** Monta uma WagerTransaction PENDING mínima só para satisfazer a FK do ledger — não passa pelo domínio de propósito, é infraestrutura de teste. */
function buildPendingBetRow(id: string, walletId: string, now: Date): WagerTransactionOrmEntity {
  const row = new WagerTransactionOrmEntity();
  row.id = id;
  row.providerId = 'provider-test';
  row.externalTransactionId = id;
  row.idempotencyKey = id;
  row.payloadHash = 'hash';
  row.walletId = walletId;
  row.playerId = 'player-concurrency-test';
  row.roundId = 'round-1';
  row.gameId = 'game-1';
  row.kind = 'BET';
  row.amount = '80.00';
  row.currency = 'BRL';
  row.createdAt = now;
  row.status = 'PENDING';
  return row;
}

describe('WalletRepository — concorrência real (Postgres)', () => {
  it('duas apostas concorrentes de 80.00 contra saldo de 100.00: exatamente uma processa (seção 8)', async () => {
    const walletId = randomUUID();
    // player_id precisa variar por execução — wallets tem UNIQUE(player_id,
    // currency) (migration 0001), então um valor fixo faria o teste passar
    // uma vez e falhar em todo re-run subsequente contra o mesmo banco.
    const playerId = `player-concurrency-test-${randomUUID()}`;
    const now = new Date();

    const walletRow = new WalletOrmEntity();
    walletRow.id = walletId;
    walletRow.playerId = playerId;
    walletRow.currency = 'BRL';
    walletRow.balance = '100.00';
    walletRow.version = 1;
    walletRow.createdAt = now;
    walletRow.updatedAt = now;

    const transactionAId = randomUUID();
    const transactionBId = randomUUID();

    // Dois flush() distintos, não um só — de propósito. O MikroORM ordena os
    // INSERTs de um mesmo flush() pelo grafo de RELAÇÕES declaradas
    // (@ManyToOne/@OneToMany); como wallet_id em WagerTransactionOrmEntity é
    // um ID puro (decisão deliberada — ver o comentário na entidade), o UoW
    // não tem como saber que essa linha depende da wallet existir primeiro,
    // e pode ordenar o INSERT dela antes da wallet no mesmo batch, violando
    // a FK. A correção não é reintroduzir uma relação navegável — é ser
    // explícito sobre a ordem quando duas linhas de agregados diferentes são
    // criadas juntas pela primeira vez (o mesmo vai valer no fluxo real de
    // abertura de wallet, Wallet + WagerTransaction OPENING novos juntos).
    const setupEm = em.fork();
    setupEm.persist(walletRow);
    await setupEm.flush();
    setupEm.persist([
      buildPendingBetRow(transactionAId, walletId, now),
      buildPendingBetRow(transactionBId, walletId, now),
    ]);
    await setupEm.flush();

    // Cada "tentativa" simula o que o use case fará: um fork PRÓPRIO do EM
    // (isolamento entre as duas — é exatamente o `clear: true` recomendado
    // pela documentação do MikroORM para transações concorrentes vindas de
    // um EM compartilhado via DI), travando a wallet, debitando no domínio,
    // e persistindo wallet + lançamento na mesma transação SQL.
    const attemptBet = async (transactionId: string): Promise<void> => {
      const forkedEm = em.fork({ clear: true });
      const walletRepo = new WalletRepository(forkedEm);
      const ledgerRepo = new WalletLedgerEntryRepository(forkedEm);

      await forkedEm.transactional(async (trxEm) => {
        const wallet = await walletRepo.findByIdForUpdate(trxEm, walletId);
        if (!wallet) {
          throw new Error('wallet not found in test setup');
        }
        const entry = wallet.debit(Money.from({ amount: '80.00', currency: 'BRL' }), transactionId);
        await walletRepo.save(trxEm, wallet);
        await ledgerRepo.insert(trxEm, entry);
      });
    };

    const results = await Promise.allSettled([
      attemptBet(transactionAId),
      attemptBet(transactionBId),
    ]);

    const succeeded = results.filter((r): r is PromiseFulfilledResult<void> => r.status === 'fulfilled');
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');

    // O ponto central do teste: sob concorrência real (duas transações SQL
    // de verdade, não simulada em memória), exatamente UMA aposta processa.
    expect(succeeded.length).toBe(1);
    expect(failed.length).toBe(1);
    expect(failed[0]?.reason).toBeInstanceOf(InsufficientBalanceError);

    const verifyEm = em.fork();
    const finalWallet = await verifyEm.findOne(WalletOrmEntity, { id: walletId });
    expect(finalWallet?.balance).toBe('20.00');
    // version: 1 (genesis) + 1 (o único débito que passou) = 2.
    expect(finalWallet?.version).toBe(2);

    const ledgerEntries = await verifyEm.find(WalletLedgerEntryOrmEntity, { walletId });
    expect(ledgerEntries).toHaveLength(1);
    expect(ledgerEntries[0]?.balanceAfter).toBe('20.00');
  });

  it('wallets diferentes processam em paralelo sem se bloquearem (seção 8)', async () => {
    const now = new Date();
    const walletAId = randomUUID();
    const walletBId = randomUUID();

    const makeWalletRow = (id: string): WalletOrmEntity => {
      const row = new WalletOrmEntity();
      row.id = id;
      row.playerId = `player-${id}`;
      row.currency = 'BRL';
      row.balance = '100.00';
      row.version = 1;
      row.createdAt = now;
      row.updatedAt = now;
      return row;
    };

    const txAId = randomUUID();
    const txBId = randomUUID();

    const setupEm = em.fork();
    setupEm.persist([makeWalletRow(walletAId), makeWalletRow(walletBId)]);
    await setupEm.flush();
    setupEm.persist([
      buildPendingBetRow(txAId, walletAId, now),
      buildPendingBetRow(txBId, walletBId, now),
    ]);
    await setupEm.flush();

    const start = Date.now();

    const debitWallet = async (walletId: string, transactionId: string): Promise<void> => {
      const forkedEm = em.fork({ clear: true });
      const walletRepo = new WalletRepository(forkedEm);
      const ledgerRepo = new WalletLedgerEntryRepository(forkedEm);
      await forkedEm.transactional(async (trxEm) => {
        const wallet = await walletRepo.findByIdForUpdate(trxEm, walletId);
        if (!wallet) throw new Error('wallet not found');
        const entry = wallet.debit(Money.from({ amount: '80.00', currency: 'BRL' }), transactionId);
        await walletRepo.save(trxEm, wallet);
        await ledgerRepo.insert(trxEm, entry);
      });
    };

    await Promise.all([debitWallet(walletAId, txAId), debitWallet(walletBId, txBId)]);
    const elapsedMs = Date.now() - start;

    const verifyEm = em.fork();
    const walletA = await verifyEm.findOne(WalletOrmEntity, { id: walletAId });
    const walletB = await verifyEm.findOne(WalletOrmEntity, { id: walletBId });
    expect(walletA?.balance).toBe('20.00');
    expect(walletB?.balance).toBe('20.00');

    // Não é uma prova formal de ausência de serialização, mas um teste de
    // sanidade: se o lock estivesse (por bug) travando algo mais amplo que a
    // linha da própria wallet, duas operações independentes ainda deveriam
    // completar rápido — a asserção de tempo é generosa de propósito.
    expect(elapsedMs).toBeLessThan(2000);
  });
});
