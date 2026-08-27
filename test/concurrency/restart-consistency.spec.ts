import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'bun:test';
import { EntityManager, MikroORM } from '@mikro-orm/postgresql';
import { WalletOrmEntity } from '../../src/infrastructure/persistence/entities/wallet.orm-entity';
import { WagerTransactionOrmEntity } from '../../src/infrastructure/persistence/entities/wager-transaction.orm-entity';
import { WalletLedgerEntryOrmEntity } from '../../src/infrastructure/persistence/entities/wallet-ledger-entry.orm-entity';
import { OutboxMessageOrmEntity } from '../../src/infrastructure/persistence/entities/outbox-message.orm-entity';
import { WalletRepository } from '../../src/infrastructure/persistence/repositories/wallet.repository';
import { WagerTransactionRepository } from '../../src/infrastructure/persistence/repositories/wager-transaction.repository';
import { WalletLedgerEntryRepository } from '../../src/infrastructure/persistence/repositories/wallet-ledger-entry.repository';
import { OutboxMessageRepository } from '../../src/infrastructure/persistence/repositories/outbox-message.repository';
import { OpenWalletUseCase } from '../../src/application/use-cases/open-wallet.use-case';
import {
  ProcessWagerTransactionCommand,
  ProcessWagerTransactionUseCase,
} from '../../src/application/use-cases/process-wager-transaction.use-case';
import { ReconcileWalletUseCase } from '../../src/application/use-cases/reconcile-wallet.use-case';
import { PendingReferenceReprocessorWorker } from '../../src/infrastructure/workers/pending-reference-reprocessor.worker';
import { MetricsService } from '../../src/infrastructure/observability/metrics.service';
import { Money } from '../../src/domain/money/money';
import { WagerTransactionKind } from '../../src/domain/wager-transaction/wager-transaction';

const TEST_DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgres://wagering_runtime:runtime_dev_only@localhost:5432/jungle_gaming';

/**
 * Seção 13, item 8: "reinício do serviço com comprovação da consistência
 * final". Simula o reinício fechando a instância de MikroORM inteira
 * (`orm.close(true)` — derruba o pool de conexões, descarta qualquer estado
 * em memória) e abrindo uma instância NOVA do zero, sem nenhuma referência
 * compartilhada com a anterior. Isso prova exatamente a propriedade que
 * importa: nada que o sistema precisa para ficar consistente depende de
 * estado em memória de um processo específico — tudo vive no Postgres.
 */
function openOrm(): Promise<MikroORM> {
  return MikroORM.init<import('@mikro-orm/postgresql').PostgreSqlDriver>({
    clientUrl: TEST_DATABASE_URL,
    entities: [WalletOrmEntity, WagerTransactionOrmEntity, WalletLedgerEntryOrmEntity, OutboxMessageOrmEntity],
    discovery: { warnWhenNoEntities: false },
    debug: false,
  });
}

// Instância única, sobrevivendo ao "reinício" simulado (`ormBefore.close()`
// + `ormAfter` novo) — métricas não são um dos estados que o reinício testa
// (isso é sobre o pool de conexões/EntityManager, não sobre contadores em
// memória), só precisa existir para satisfazer o construtor do use case.
const metrics = new MetricsService();

function buildOpenWalletUseCase(em: EntityManager): OpenWalletUseCase {
  const forkedEm = em.fork({ clear: true });
  return new OpenWalletUseCase(
    forkedEm,
    new WalletRepository(forkedEm),
    new WagerTransactionRepository(forkedEm),
    new WalletLedgerEntryRepository(forkedEm),
    new OutboxMessageRepository(),
    metrics,
  );
}

function buildProcessUseCase(em: EntityManager): ProcessWagerTransactionUseCase {
  const forkedEm = em.fork({ clear: true });
  return new ProcessWagerTransactionUseCase(
    forkedEm,
    new WalletRepository(forkedEm),
    new WagerTransactionRepository(forkedEm),
    new WalletLedgerEntryRepository(forkedEm),
    new OutboxMessageRepository(),
    metrics,
  );
}

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 15_000, intervalMs = 300): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`waitUntil: condition not met within ${timeoutMs}ms`);
}

describe('Seção 13.8 — reinício do serviço com prova de consistência final', () => {
  it('mantém wallet.balance == saldo reconstruído pelo ledger, e resolve trabalho pendente, depois de um reinício completo', async () => {
    // --- "Antes do reinício": abre a wallet, processa um BET e deixa um
    // REFUND preso em PENDING_REFERENCE (referência ainda não existe). ---
    const ormBefore = await openOrm();
    const playerId = `player-${randomUUID()}`;

    const openResult = await buildOpenWalletUseCase(ormBefore.em).execute({
      playerId,
      initialBalance: Money.from({ amount: '200.00', currency: 'BRL' }),
      correlationId: randomUUID(),
    });
    if (openResult.outcome !== 'opened') throw new Error('setup failed: wallet not opened');
    const walletId = openResult.wallet.id;

    const betExternalId = `restart-bet-${randomUUID()}`;
    const betCommand: ProcessWagerTransactionCommand = {
      providerId: 'provider-a',
      externalTransactionId: betExternalId,
      idempotencyKey: `provider-a:${betExternalId}`,
      playerId,
      walletId,
      roundId: 'round-1',
      gameId: 'fortune-chimp',
      kind: WagerTransactionKind.Bet,
      money: Money.from({ amount: '50.00', currency: 'BRL' }),
      correlationId: randomUUID(),
    };
    const betResult = await buildProcessUseCase(ormBefore.em).execute(betCommand);
    expect(betResult.outcome).toBe('processed');

    // REFUND cuja referência (a BET acima) só será resolvida DEPOIS do
    // reinício — a referência já existe de verdade neste caso (ao contrário
    // do teste do worker de reprocessamento, que testa o TTL), então o que
    // este teste prova é que o trabalho persistido como PENDING_REFERENCE
    // sobrevive ao reinício e é retomado por uma instância nova do worker.
    const refundExternalId = `restart-refund-${randomUUID()}`;
    const refundCommand: ProcessWagerTransactionCommand = {
      providerId: 'provider-a',
      externalTransactionId: refundExternalId,
      idempotencyKey: `provider-a:${refundExternalId}`,
      playerId,
      walletId,
      roundId: 'round-1',
      gameId: 'fortune-chimp',
      kind: WagerTransactionKind.Refund,
      money: Money.from({ amount: '50.00', currency: 'BRL' }),
      referenceExternalTransactionId: 'a-reference-that-does-not-exist-yet',
      correlationId: randomUUID(),
    };
    const refundResult = await buildProcessUseCase(ormBefore.em).execute(refundCommand);
    expect(refundResult.outcome).toBe('pendingReference');

    const restartedAt = new Date();

    // --- "Reinício": derruba a instância de ORM inteira (pool de conexões
    // fechado, nada compartilhado) e abre uma nova do zero. ---
    await ormBefore.close(true);
    const ormAfter = await openOrm();

    try {
      // A resolução de referência em si (encontrar e validar) já tem seu
      // próprio teste dedicado (`pending-reference-reprocessor.worker.spec.ts`)
      // — o que este teste precisa provar é diferente: que uma linha
      // PENDING_REFERENCE persistida ANTES do reinício é retomada por uma
      // instância do worker criada DEPOIS, sem nenhuma memória do processo
      // anterior. Por isso a referência continua de propósito inexistente.
      const forkedEm = ormAfter.em.fork({ clear: true });
      const worker = new PendingReferenceReprocessorWorker(
        forkedEm,
        new WalletRepository(forkedEm),
        new WagerTransactionRepository(forkedEm),
        buildProcessUseCase(ormAfter.em),
        metrics,
      );
      worker.onApplicationBootstrap();
      try {
        // Prova POSITIVA de retomada, não só "a linha ainda existe" (que
        // seria verdade mesmo se o worker novo nunca a tivesse tocado): uma
        // NOVA mensagem `WagerTransactionPendingReference` na outbox,
        // `occurredAt` posterior ao "reinício" — só aparece se o worker novo
        // reivindicou a linha e reafirmou o PENDING_REFERENCE de novo. O
        // worker só reivindica linhas com `createdAt` mais velho que 30s
        // (RETRY_BACKOFF_MS), então a espera é real, não artificial.
        await waitUntil(async () => {
          const rows = await ormAfter.em.fork().find(OutboxMessageOrmEntity, {
            aggregateId: walletId,
            eventType: 'WagerTransactionPendingReference',
            occurredAt: { $gt: restartedAt },
          });
          return rows.length > 0;
        }, 45_000);
      } finally {
        await worker.onApplicationShutdown('test-cleanup');
      }

      // --- Invariante final da seção 13, com uma instância de use case
      // completamente nova, sem NADA compartilhado com a que processou a
      // BET originalmente: wallet.balance == saldo reconstruído pelo
      // ledger. ---
      const reconcileForkedEm = ormAfter.em.fork({ clear: true });
      const reconcileUseCase = new ReconcileWalletUseCase(
        new WalletRepository(reconcileForkedEm),
        new WalletLedgerEntryRepository(reconcileForkedEm),
      );
      const reconciliation = await reconcileUseCase.execute(walletId);

      expect(reconciliation).not.toBeNull();
      expect(reconciliation!.consistent).toBe(true);
      expect(reconciliation!.storedBalance).toEqual({ amount: '150.00', currency: 'BRL' }); // 200 - 50 (BET), REFUND ainda pendente
      expect(reconciliation!.calculatedBalance).toEqual({ amount: '150.00', currency: 'BRL' });
      expect(reconciliation!.checkedEntries).toBe(2); // OPENING credit + BET debit
    } finally {
      await ormAfter.close(true);
    }
  }, 60_000);
});
