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
import { OpenWalletCommand, OpenWalletUseCase } from '../../src/application/use-cases/open-wallet.use-case';
import { MetricsService } from '../../src/infrastructure/observability/metrics.service';

const TEST_DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgres://wagering_runtime:runtime_dev_only@localhost:5432/jungle_gaming';

let orm: MikroORM;
let em: EntityManager;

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

function buildUseCase(forkedEm: EntityManager): OpenWalletUseCase {
  return new OpenWalletUseCase(
    forkedEm,
    new WalletRepository(forkedEm),
    new WagerTransactionRepository(forkedEm),
    new WalletLedgerEntryRepository(forkedEm),
    new OutboxMessageRepository(),
    new MetricsService(),
  );
}

function buildCommand(overrides: Partial<OpenWalletCommand> & { playerId: string }): OpenWalletCommand {
  return {
    initialBalance: Money.zero('BRL'),
    correlationId: randomUUID(),
    ...overrides,
  };
}

describe('OpenWalletUseCase', () => {
  it('abre uma wallet com saldo inicial zero, sem WagerTransaction nem ledger', async () => {
    const playerId = `player-${randomUUID()}`;
    const forkedEm = em.fork({ clear: true });

    const result = await buildUseCase(forkedEm).execute(buildCommand({ playerId }));

    expect(result.outcome).toBe('opened');
    if (result.outcome !== 'opened') throw new Error('unreachable');
    expect(result.wallet.balance.toJSON()).toEqual({ amount: '0.00', currency: 'BRL' });
    expect(result.wallet.version).toBe(1);

    const verifyEm = em.fork();
    const walletRow = await verifyEm.findOne(WalletOrmEntity, { id: result.wallet.id });
    expect(walletRow?.balance).toBe('0.00');

    const txRows = await verifyEm.find(WagerTransactionOrmEntity, { walletId: result.wallet.id });
    expect(txRows).toHaveLength(0);

    const ledgerRows = await verifyEm.find(WalletLedgerEntryOrmEntity, { walletId: result.wallet.id });
    expect(ledgerRows).toHaveLength(0);

    const outboxRows = await verifyEm.find(OutboxMessageOrmEntity, { aggregateId: result.wallet.id });
    expect(outboxRows).toHaveLength(0);
  });

  it('abre uma wallet com saldo inicial > 0, com OPENING processada e 1 lançamento CREDIT', async () => {
    const playerId = `player-${randomUUID()}`;
    const forkedEm = em.fork({ clear: true });

    const result = await buildUseCase(forkedEm).execute(
      buildCommand({ playerId, initialBalance: Money.from({ amount: '1000.00', currency: 'BRL' }) }),
    );

    expect(result.outcome).toBe('opened');
    if (result.outcome !== 'opened') throw new Error('unreachable');
    const walletId = result.wallet.id;
    expect(result.wallet.balance.toJSON()).toEqual({ amount: '1000.00', currency: 'BRL' });

    const verifyEm = em.fork();
    const walletRow = await verifyEm.findOne(WalletOrmEntity, { id: walletId });
    expect(walletRow?.balance).toBe('1000.00');
    expect(walletRow?.version).toBe(1);

    const txRows = await verifyEm.find(WagerTransactionOrmEntity, { walletId });
    expect(txRows).toHaveLength(1);
    expect(txRows[0]?.kind).toBe('OPENING');
    expect(txRows[0]?.status).toBe('PROCESSED');
    expect(txRows[0]?.processedAt).toBeTruthy();

    const ledgerRows = await verifyEm.find(WalletLedgerEntryOrmEntity, { walletId });
    expect(ledgerRows).toHaveLength(1);
    expect(ledgerRows[0]?.direction).toBe('CREDIT');
    expect(ledgerRows[0]?.balanceBefore).toBe('0.00');
    expect(ledgerRows[0]?.balanceAfter).toBe('1000.00');
    expect(ledgerRows[0]?.transactionId).toBe(txRows[0]?.id);

    const outboxRows = await verifyEm.find(OutboxMessageOrmEntity, { aggregateId: walletId });
    expect(outboxRows.map((row) => row.eventType).sort()).toEqual([
      'WagerTransactionProcessed',
      'WalletBalanceChanged',
    ]);
  });

  it('devolve alreadyExists para o mesmo (playerId, currency) sem criar uma segunda wallet', async () => {
    const playerId = `player-${randomUUID()}`;
    const command = buildCommand({ playerId, initialBalance: Money.from({ amount: '50.00', currency: 'BRL' }) });

    const first = await buildUseCase(em.fork({ clear: true })).execute(command);
    expect(first.outcome).toBe('opened');

    const second = await buildUseCase(em.fork({ clear: true })).execute(command);
    expect(second.outcome).toBe('alreadyExists');

    const verifyEm = em.fork();
    const walletRows = await verifyEm.find(WalletOrmEntity, { playerId, currency: 'BRL' });
    expect(walletRows).toHaveLength(1);
  });

  it('a mesma wallet em moedas diferentes não conflita', async () => {
    const playerId = `player-${randomUUID()}`;

    const brl = await buildUseCase(em.fork({ clear: true })).execute(
      buildCommand({ playerId, initialBalance: Money.from({ amount: '10.00', currency: 'BRL' }) }),
    );
    const usd = await buildUseCase(em.fork({ clear: true })).execute(
      buildCommand({ playerId, initialBalance: Money.from({ amount: '10.00', currency: 'USD' }) }),
    );

    expect(brl.outcome).toBe('opened');
    expect(usd.outcome).toBe('opened');
  });
});
