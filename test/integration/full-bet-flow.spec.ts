import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { EntityManager, MikroORM } from '@mikro-orm/postgresql';
import { WalletOrmEntity } from '../../src/infrastructure/persistence/entities/wallet.orm-entity';
import { WagerTransactionOrmEntity } from '../../src/infrastructure/persistence/entities/wager-transaction.orm-entity';
import { WalletLedgerEntryOrmEntity } from '../../src/infrastructure/persistence/entities/wallet-ledger-entry.orm-entity';
import { OutboxMessageOrmEntity } from '../../src/infrastructure/persistence/entities/outbox-message.orm-entity';
import { WalletRepository } from '../../src/infrastructure/persistence/repositories/wallet.repository';
import { WalletLedgerEntryRepository } from '../../src/infrastructure/persistence/repositories/wallet-ledger-entry.repository';
import { WagerTransactionRepository } from '../../src/infrastructure/persistence/repositories/wager-transaction.repository';
import { OutboxMessageRepository } from '../../src/infrastructure/persistence/repositories/outbox-message.repository';
import { Money } from '../../src/domain/money/money';
import { WagerTransaction, WagerTransactionKind } from '../../src/domain/wager-transaction/wager-transaction';
import { computeCanonicalPayloadHash } from '../../src/domain/wager-transaction/payload-hash';
import { WagerTransactionProcessed, WalletBalanceChanged } from '../../src/domain/messaging/events';
import { OutboxMessage } from '../../src/domain/messaging/outbox-message';

const TEST_DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgres://wagering_runtime:runtime_dev_only@localhost:5432/jungle_gaming';

let orm: MikroORM;
let em: EntityManager;

beforeAll(async () => {
  orm = await MikroORM.init<import('@mikro-orm/postgresql').PostgreSqlDriver>({
    clientUrl: TEST_DATABASE_URL,
    entities: [
      WalletOrmEntity,
      WagerTransactionOrmEntity,
      WalletLedgerEntryOrmEntity,
      OutboxMessageOrmEntity,
    ],
    discovery: { warnWhenNoEntities: false },
    debug: false,
  });
  em = orm.em;
});

afterAll(async () => {
  await orm.close(true);
});

describe('Fluxo completo de uma BET processada (ensaio pré-use-case)', () => {
  it('persiste wallet, wager_transaction, ledger entry e 2 outbox messages atomicamente', async () => {
    const forkedEm = em.fork({ clear: true });
    const walletRepo = new WalletRepository(forkedEm);
    const ledgerRepo = new WalletLedgerEntryRepository(forkedEm);
    const txRepo = new WagerTransactionRepository(forkedEm);
    const outboxRepo = new OutboxMessageRepository();

    // --- Setup: uma wallet já existente com 100.00, num flush separado
    // (mesma lição do teste de concorrência: não misturar no mesmo batch
    // que a WagerTransaction que vai referenciá-la). ---
    const walletId = randomUUID();
    const playerId = `player-full-flow-${randomUUID()}`;
    const now = new Date();

    const setupEm = em.fork();
    const walletRow = new WalletOrmEntity();
    walletRow.id = walletId;
    walletRow.playerId = playerId;
    walletRow.currency = 'BRL';
    walletRow.balance = '100.00';
    walletRow.version = 1;
    walletRow.createdAt = now;
    walletRow.updatedAt = now;
    setupEm.persist(walletRow);
    await setupEm.flush();

    // --- O "use case", por enquanto escrito inline aqui mesmo: ---
    const correlationId = randomUUID();
    const betMoney = Money.from({ amount: '30.00', currency: 'BRL' });

    const payload = {
      providerId: 'provider-a',
      externalTransactionId: `bet-${randomUUID()}`,
      playerId,
      walletId,
      roundId: 'round-1',
      gameId: 'fortune-chimp',
      kind: WagerTransactionKind.Bet,
      money: betMoney.toJSON(),
    };
    const payloadHash = computeCanonicalPayloadHash(payload);

    let finalBalance: string | undefined;

    await forkedEm.transactional(async (trxEm) => {
      const wallet = await walletRepo.findByIdForUpdate(trxEm, walletId);
      if (!wallet) throw new Error('wallet not found');

      const transaction = WagerTransaction.create({
        providerId: payload.providerId,
        externalTransactionId: payload.externalTransactionId,
        idempotencyKey: `${payload.providerId}:${payload.externalTransactionId}`,
        payloadHash,
        walletId,
        playerId,
        roundId: payload.roundId,
        gameId: payload.gameId,
        kind: WagerTransactionKind.Bet,
        money: betMoney,
      });

      const entry = wallet.debit(betMoney, transaction.id);
      transaction.markProcessed(undefined);

      await walletRepo.save(trxEm, wallet);
      await ledgerRepo.insert(trxEm, entry);
      await txRepo.save(trxEm, transaction);

      const processedEvent = WagerTransactionProcessed.from(transaction, { correlationId });
      const balanceChangedEvent = WalletBalanceChanged.from(wallet, entry, { correlationId });
      await outboxRepo.insert(trxEm, OutboxMessage.enqueue(processedEvent));
      await outboxRepo.insert(trxEm, OutboxMessage.enqueue(balanceChangedEvent));

      finalBalance = wallet.balance.toJSON().amount;
    });

    expect(finalBalance).toBe('70.00');

    // --- Verificação: tudo que deveria ter sido persistido, foi. ---
    const verifyEm = em.fork();

    const finalWallet = await verifyEm.findOne(WalletOrmEntity, { id: walletId });
    expect(finalWallet?.balance).toBe('70.00');
    expect(finalWallet?.version).toBe(2);

    const txRow = await verifyEm.findOne(WagerTransactionOrmEntity, {
      externalTransactionId: payload.externalTransactionId,
    });
    expect(txRow?.status).toBe('PROCESSED');
    expect(txRow?.processedAt).toBeTruthy();

    const ledgerRows = await verifyEm.find(WalletLedgerEntryOrmEntity, { walletId });
    expect(ledgerRows).toHaveLength(1);
    expect(ledgerRows[0]?.balanceAfter).toBe('70.00');

    const outboxRows = await verifyEm.find(OutboxMessageOrmEntity, { aggregateId: walletId });
    expect(outboxRows).toHaveLength(2);
    const eventTypes = outboxRows.map((r) => r.eventType).sort();
    expect(eventTypes).toEqual(['WagerTransactionProcessed', 'WalletBalanceChanged']);
    for (const row of outboxRows) {
      expect(row.publishedAt).toBeNull();
      expect(row.attempts).toBe(0);
    }
  });
});
