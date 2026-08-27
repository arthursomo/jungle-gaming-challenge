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
import { WagerTransactionKind } from '../../src/domain/wager-transaction/wager-transaction';
import { FailureCode } from '../../src/domain/wager-transaction/failure-code';
import {
  ExternallySubmittableWagerTransactionKind,
  ProcessWagerTransactionCommand,
  ProcessWagerTransactionUseCase,
} from '../../src/application/use-cases/process-wager-transaction.use-case';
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

/** Cria uma wallet já existente direto via ORM entity — o use case nunca abre wallets, só as encontra. */
async function createWallet(balance: string, currency = 'BRL'): Promise<{ walletId: string; playerId: string }> {
  const walletId = randomUUID();
  const playerId = `player-${randomUUID()}`;
  const now = new Date();
  const setupEm = em.fork();
  const row = new WalletOrmEntity();
  row.id = walletId;
  row.playerId = playerId;
  row.currency = currency;
  row.balance = balance;
  row.version = 1;
  row.createdAt = now;
  row.updatedAt = now;
  setupEm.persist(row);
  await setupEm.flush();
  return { walletId, playerId };
}

/**
 * Cada teste que executa o use case pega seu próprio fork — mesmo padrão de
 * `full-bet-flow.spec.ts`. Não usamos DI do Nest aqui (os decorators no use
 * case não exigem um container: `new` funciona igual).
 */
function buildUseCase(forkedEm: EntityManager): ProcessWagerTransactionUseCase {
  return new ProcessWagerTransactionUseCase(
    forkedEm,
    new WalletRepository(forkedEm),
    new WagerTransactionRepository(forkedEm),
    new WalletLedgerEntryRepository(forkedEm),
    new OutboxMessageRepository(),
    new MetricsService(),
  );
}

function buildCommand(params: {
  walletId: string;
  playerId: string;
  kind?: ExternallySubmittableWagerTransactionKind;
  amount?: string;
  currency?: string;
  externalTransactionId?: string;
  idempotencyKey?: string;
  referenceExternalTransactionId?: string;
  roundId?: string;
  gameId?: string;
}): ProcessWagerTransactionCommand {
  const externalTransactionId = params.externalTransactionId ?? `ext-${randomUUID()}`;
  return {
    providerId: 'provider-a',
    externalTransactionId,
    idempotencyKey: params.idempotencyKey ?? `provider-a:${externalTransactionId}`,
    playerId: params.playerId,
    walletId: params.walletId,
    roundId: params.roundId ?? 'round-1',
    gameId: params.gameId ?? 'fortune-chimp',
    kind: params.kind ?? WagerTransactionKind.Bet,
    money: Money.from({ amount: params.amount ?? '10.00', currency: params.currency ?? 'BRL' }),
    referenceExternalTransactionId: params.referenceExternalTransactionId,
    correlationId: randomUUID(),
  };
}

describe('ProcessWagerTransactionUseCase', () => {
  describe('BET', () => {
    it('processa um débito com saldo suficiente e publica os 2 eventos esperados', async () => {
      const { walletId, playerId } = await createWallet('100.00');
      const forkedEm = em.fork({ clear: true });

      const result = await buildUseCase(forkedEm).execute(
        buildCommand({ walletId, playerId, amount: '30.00' }),
      );

      expect(result.outcome).toBe('processed');

      const verifyEm = em.fork();
      const walletRow = await verifyEm.findOne(WalletOrmEntity, { id: walletId });
      expect(walletRow?.balance).toBe('70.00');
      expect(walletRow?.version).toBe(2);

      const ledgerRows = await verifyEm.find(WalletLedgerEntryOrmEntity, { walletId });
      expect(ledgerRows).toHaveLength(1);
      expect(ledgerRows[0]?.direction).toBe('DEBIT');
      expect(ledgerRows[0]?.balanceAfter).toBe('70.00');

      const outboxRows = await verifyEm.find(OutboxMessageOrmEntity, { aggregateId: walletId });
      expect(outboxRows.map((row) => row.eventType).sort()).toEqual([
        'WagerTransactionProcessed',
        'WalletBalanceChanged',
      ]);
    });

    it('rejeita por saldo insuficiente sem alterar saldo, versão ou ledger', async () => {
      const { walletId, playerId } = await createWallet('50.00');
      const forkedEm = em.fork({ clear: true });

      const result = await buildUseCase(forkedEm).execute(
        buildCommand({ walletId, playerId, amount: '80.00' }),
      );

      expect(result.outcome).toBe('rejected');
      if (result.outcome === 'rejected') {
        expect(result.failureCode).toBe(FailureCode.InsufficientBalance);
      }

      const verifyEm = em.fork();
      const walletRow = await verifyEm.findOne(WalletOrmEntity, { id: walletId });
      expect(walletRow?.balance).toBe('50.00');
      expect(walletRow?.version).toBe(1);

      const ledgerRows = await verifyEm.find(WalletLedgerEntryOrmEntity, { walletId });
      expect(ledgerRows).toHaveLength(0);

      const outboxRows = await verifyEm.find(OutboxMessageOrmEntity, { aggregateId: walletId });
      expect(outboxRows.map((row) => row.eventType)).toEqual(['WagerTransactionRejected']);
    });
  });

  describe('LOSS', () => {
    it('registra o resultado sem mover saldo nem gerar lançamento de ledger', async () => {
      const { walletId, playerId } = await createWallet('100.00');
      const forkedEm = em.fork({ clear: true });

      const result = await buildUseCase(forkedEm).execute(
        buildCommand({ walletId, playerId, kind: WagerTransactionKind.Loss, amount: '20.00' }),
      );

      expect(result.outcome).toBe('processed');

      const verifyEm = em.fork();
      const walletRow = await verifyEm.findOne(WalletOrmEntity, { id: walletId });
      expect(walletRow?.balance).toBe('100.00');
      expect(walletRow?.version).toBe(1);

      const ledgerRows = await verifyEm.find(WalletLedgerEntryOrmEntity, { walletId });
      expect(ledgerRows).toHaveLength(0);

      // Só WagerTransactionProcessed — sem WalletBalanceChanged, porque o saldo não mudou.
      const outboxRows = await verifyEm.find(OutboxMessageOrmEntity, { aggregateId: walletId });
      expect(outboxRows.map((row) => row.eventType)).toEqual(['WagerTransactionProcessed']);
    });
  });

  describe('REFUND', () => {
    it('reverte uma BET PROCESSED e devolve o saldo (regras 1-5, caminho feliz)', async () => {
      const { walletId, playerId } = await createWallet('100.00');
      const betCommand = buildCommand({ walletId, playerId, amount: '40.00' });
      const betResult = await buildUseCase(em.fork({ clear: true })).execute(betCommand);
      expect(betResult.outcome).toBe('processed');

      const refundResult = await buildUseCase(em.fork({ clear: true })).execute(
        buildCommand({
          walletId,
          playerId,
          kind: WagerTransactionKind.Refund,
          amount: '40.00',
          referenceExternalTransactionId: betCommand.externalTransactionId,
        }),
      );

      expect(refundResult.outcome).toBe('processed');

      const verifyEm = em.fork();
      const walletRow = await verifyEm.findOne(WalletOrmEntity, { id: walletId });
      expect(walletRow?.balance).toBe('100.00');
      expect(walletRow?.version).toBe(3);

      const ledgerRows = await verifyEm.find(
        WalletLedgerEntryOrmEntity,
        { walletId },
        { orderBy: { createdAt: 'asc' } },
      );
      expect(ledgerRows).toHaveLength(2);
      expect(ledgerRows[0]?.direction).toBe('DEBIT');
      expect(ledgerRows[1]?.direction).toBe('CREDIT');
      expect(ledgerRows[1]?.balanceAfter).toBe('100.00');
    });

    it('referência ausente vira PENDING_REFERENCE sem tocar o saldo (seção 7.1)', async () => {
      const { walletId, playerId } = await createWallet('100.00');
      const forkedEm = em.fork({ clear: true });

      const result = await buildUseCase(forkedEm).execute(
        buildCommand({
          walletId,
          playerId,
          kind: WagerTransactionKind.Refund,
          amount: '40.00',
          referenceExternalTransactionId: `nonexistent-${randomUUID()}`,
        }),
      );

      expect(result.outcome).toBe('pendingReference');

      const verifyEm = em.fork();
      const walletRow = await verifyEm.findOne(WalletOrmEntity, { id: walletId });
      expect(walletRow?.balance).toBe('100.00');
      expect(walletRow?.version).toBe(1);

      const txRow = await verifyEm.findOne(WagerTransactionOrmEntity, { walletId, kind: 'REFUND' });
      expect(txRow?.status).toBe('PENDING_REFERENCE');

      const outboxRows = await verifyEm.find(OutboxMessageOrmEntity, { aggregateId: walletId });
      expect(outboxRows.map((row) => row.eventType)).toEqual(['WagerTransactionPendingReference']);
    });

    it('rejeita um segundo REFUND sobre a mesma referência (regra 4)', async () => {
      const { walletId, playerId } = await createWallet('100.00');
      const betCommand = buildCommand({ walletId, playerId, amount: '40.00' });
      await buildUseCase(em.fork({ clear: true })).execute(betCommand);

      const firstRefund = await buildUseCase(em.fork({ clear: true })).execute(
        buildCommand({
          walletId,
          playerId,
          kind: WagerTransactionKind.Refund,
          amount: '40.00',
          referenceExternalTransactionId: betCommand.externalTransactionId,
        }),
      );
      expect(firstRefund.outcome).toBe('processed');

      const secondRefund = await buildUseCase(em.fork({ clear: true })).execute(
        buildCommand({
          walletId,
          playerId,
          kind: WagerTransactionKind.Refund,
          amount: '40.00',
          referenceExternalTransactionId: betCommand.externalTransactionId,
        }),
      );

      expect(secondRefund.outcome).toBe('rejected');
      if (secondRefund.outcome === 'rejected') {
        expect(secondRefund.failureCode).toBe(FailureCode.ReferenceAlreadyReversed);
      }
    });
  });

  describe('Idempotência (seção 9)', () => {
    it('replay com o mesmo payload devolve o resultado original sem reaplicar o débito', async () => {
      const { walletId, playerId } = await createWallet('100.00');
      const command = buildCommand({ walletId, playerId, amount: '30.00' });

      const first = await buildUseCase(em.fork({ clear: true })).execute(command);
      expect(first.outcome).toBe('processed');

      const second = await buildUseCase(em.fork({ clear: true })).execute(command);
      expect(second.outcome).toBe('idempotentReplay');
      if (second.outcome === 'idempotentReplay' && first.outcome === 'processed') {
        expect(second.transaction.id).toBe(first.transaction.id);
      }

      const verifyEm = em.fork();
      const walletRow = await verifyEm.findOne(WalletOrmEntity, { id: walletId });
      // Saldo debitado uma única vez, não duas.
      expect(walletRow?.balance).toBe('70.00');
      expect(walletRow?.version).toBe(2);
    });

    it('mesma idempotency key com payload diferente gera idempotencyConflict', async () => {
      const { walletId, playerId } = await createWallet('100.00');
      const idempotencyKey = `provider-a:conflict-${randomUUID()}`;

      const first = await buildUseCase(em.fork({ clear: true })).execute(
        buildCommand({ walletId, playerId, amount: '30.00', idempotencyKey }),
      );
      expect(first.outcome).toBe('processed');

      const conflicting = await buildUseCase(em.fork({ clear: true })).execute(
        buildCommand({ walletId, playerId, amount: '50.00', idempotencyKey }),
      );

      expect(conflicting.outcome).toBe('idempotencyConflict');
    });
  });

  describe('FAILED — erro inesperado (não regra de negócio)', () => {
    it('erro inesperado na resolução de referência marca a transação como FAILED, sem tocar o saldo', async () => {
      const { walletId, playerId } = await createWallet('100.00');
      const forkedEm = em.fork({ clear: true });

      // Monkey-patch de propósito, não um mock de biblioteca de mock — mesmo
      // padrão já usado em `worker-killed-before-ack.spec.ts` (sobrescrever
      // `ack()`). Simula uma falha de infraestrutura genuína (não
      // `InsufficientBalanceError`/`WalletCurrencyMismatchError`, que já têm
      // seu próprio caminho de tradução) no meio do processamento de um
      // REFUND — exatamente o tipo de erro que antes desta funcionalidade
      // simplesmente propagava sem deixar nenhum registro.
      const wagerTransactionRepository = new WagerTransactionRepository(forkedEm);
      wagerTransactionRepository.findByProviderAndExternalId = async () => {
        throw new Error('simulated infrastructure failure');
      };

      const useCase = new ProcessWagerTransactionUseCase(
        forkedEm,
        new WalletRepository(forkedEm),
        wagerTransactionRepository,
        new WalletLedgerEntryRepository(forkedEm),
        new OutboxMessageRepository(),
        new MetricsService(),
      );

      const result = await useCase.execute(
        buildCommand({
          walletId,
          playerId,
          kind: WagerTransactionKind.Refund,
          amount: '40.00',
          referenceExternalTransactionId: `ref-${randomUUID()}`,
        }),
      );

      expect(result.outcome).toBe('failed');
      if (result.outcome === 'failed') {
        expect(result.failureCode).toBe(FailureCode.InfrastructurePermanentFailure);
      }

      const verifyEm = em.fork();
      // Saldo intocado — o erro aconteceu ANTES de qualquer débito/crédito.
      const walletRow = await verifyEm.findOne(WalletOrmEntity, { id: walletId });
      expect(walletRow?.balance).toBe('100.00');
      expect(walletRow?.version).toBe(1);

      const txRow = await verifyEm.findOne(WagerTransactionOrmEntity, { walletId });
      expect(txRow?.status).toBe('FAILED');
      expect(txRow?.failureCode).toBe(FailureCode.InfrastructurePermanentFailure);

      const outboxRows = await verifyEm.find(OutboxMessageOrmEntity, { aggregateId: walletId });
      expect(outboxRows.map((row) => row.eventType)).toEqual(['WagerTransactionFailed']);
    });

    it('erro inesperado DEPOIS de markProcessed() propaga o erro original, não mascara como transição de estado inválida', async () => {
      const { walletId, playerId } = await createWallet('100.00');
      const forkedEm = em.fork({ clear: true });

      // `outboxRepository.insert()` só é chamado DEPOIS de
      // `transaction.markProcessed()` no fluxo de BET — força exatamente o
      // caso extremo que `persistFailed()` precisa detectar via
      // `transaction.isTerminal()`: o agregado em memória já reivindicou um
      // status terminal (PROCESSED) quando o erro acontece, então chamar
      // `fail()` lançaria `InvalidTransactionStateError` em vez de gravar
      // graciosamente — o comportamento correto é deixar o erro ORIGINAL
      // propagar (rollback normal), não mascará-lo.
      const outboxRepository = new OutboxMessageRepository();
      outboxRepository.insert = async () => {
        throw new Error('simulated infrastructure failure after markProcessed()');
      };

      const useCase = new ProcessWagerTransactionUseCase(
        forkedEm,
        new WalletRepository(forkedEm),
        new WagerTransactionRepository(forkedEm),
        new WalletLedgerEntryRepository(forkedEm),
        outboxRepository,
        new MetricsService(),
      );

      // `try/catch` manual, não `expect(promise).rejects` — lição 6.13 do
      // `CLAUDE.md`: o matcher `.rejects` já travou o processo Bun de forma
      // determinística neste ambiente (Bun 1.3.14, Windows) sobre uma
      // rejeição vinda de I/O real; mais seguro evitar por completo aqui.
      let caughtError: unknown;
      try {
        await useCase.execute(buildCommand({ walletId, playerId, amount: '30.00' }));
      } catch (error) {
        caughtError = error;
      }
      expect(caughtError).toBeInstanceOf(Error);
      expect((caughtError as Error).message).toBe('simulated infrastructure failure after markProcessed()');

      // A transação SQL inteira deu rollback — nem a WagerTransaction, nem
      // o débito, nem o ledger persistiram. Não há "meio termo" possível
      // aqui (é exatamente a limitação "best effort" documentada em
      // `resolveAndApply()`).
      const verifyEm = em.fork();
      const walletRow = await verifyEm.findOne(WalletOrmEntity, { id: walletId });
      expect(walletRow?.balance).toBe('100.00');
      expect(walletRow?.version).toBe(1);

      const txRows = await verifyEm.find(WagerTransactionOrmEntity, { walletId });
      expect(txRows).toHaveLength(0);
    });
  });

  describe('Validação de wallet', () => {
    it('devolve walletNotFound sem criar nenhuma WagerTransaction', async () => {
      const walletId = randomUUID();
      const playerId = `player-${randomUUID()}`;
      const forkedEm = em.fork({ clear: true });

      const result = await buildUseCase(forkedEm).execute(buildCommand({ walletId, playerId }));

      expect(result.outcome).toBe('walletNotFound');

      const verifyEm = em.fork();
      const txRows = await verifyEm.find(WagerTransactionOrmEntity, { walletId });
      expect(txRows).toHaveLength(0);
    });

    it('devolve walletPlayerMismatch quando o playerId não pertence à wallet', async () => {
      const { walletId } = await createWallet('100.00');
      const forkedEm = em.fork({ clear: true });

      const result = await buildUseCase(forkedEm).execute(
        buildCommand({ walletId, playerId: `someone-else-${randomUUID()}` }),
      );

      expect(result.outcome).toBe('walletPlayerMismatch');
    });
  });
});
