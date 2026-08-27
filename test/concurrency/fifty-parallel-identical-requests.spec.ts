import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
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
import { OpenWalletUseCase } from '../../src/application/use-cases/open-wallet.use-case';
import { MetricsService } from '../../src/infrastructure/observability/metrics.service';

/**
 * Seção 13, item 1: "a mesma aposta enviada 50 vezes em paralelo → um único
 * débito". Cada uma das 50 chamadas usa seu PRÓPRIO fork de `EntityManager`
 * (conexão independente do pool) e sua própria instância do use case — o
 * mesmo padrão de "múltiplas instâncias simuladas no mesmo processo" já
 * usado pelos testes de concorrência existentes (`wallet-repository.concurrency.spec.ts`,
 * `outbox-repository.concurrency.spec.ts`). A concorrência no Postgres é
 * genuína (50 conexões reais disputando a mesma linha via a constraint
 * UNIQUE de idempotency_key); só o isolamento de processo do SO é simulado —
 * e isso não muda a garantia sendo testada, que é inteiramente do banco.
 */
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
    pool: { min: 2, max: 60 },
  });
  em = orm.em;
});

afterAll(async () => {
  await orm.close(true);
});

// Instância única de `MetricsService` (não uma nova por chamada de
// `buildUseCase()`) — só precisa existir para satisfazer o construtor do use
// case; nada neste teste lê as métricas produzidas.
const metrics = new MetricsService();

function buildUseCase(): ProcessWagerTransactionUseCase {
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

function buildOpenWalletUseCase(): OpenWalletUseCase {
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

describe('Seção 13.1 — 50 envios paralelos da mesma aposta', () => {
  it('debita a wallet exatamente uma vez, mesmo com 50 tentativas simultâneas idênticas', async () => {
    const playerId = `player-${randomUUID()}`;

    // Abre via o use case real (não uma linha de wallet solta) — isso
    // garante que o saldo inicial já nasce com o crédito de OPENING
    // correspondente no ledger, condição para o invariante final
    // (saldo == saldo reconstruído pelo ledger) valer desde o início.
    const openResult = await buildOpenWalletUseCase().execute({
      playerId,
      initialBalance: Money.from({ amount: '1000.00', currency: 'BRL' }),
      correlationId: randomUUID(),
    });
    if (openResult.outcome !== 'opened') throw new Error('setup failed: wallet not opened');
    const walletId = openResult.wallet.id;

    // externalTransactionId/idempotencyKey únicos POR EXECUÇÃO do teste
    // (randomUUID, não um literal fixo) — lição 6.4: `wager_transactions` é
    // uma tabela real que persiste entre execuções; um valor fixo faria a
    // segunda execução ver a linha commitada pela primeira (com um walletId
    // DIFERENTE, já que a wallet também é recriada a cada execução) e
    // reportar `idempotencyConflict` de verdade — a mesma key, mas payload
    // genuinamente diferente — em vez de exercitar o caminho pretendido.
    const externalTransactionId = `fifty-parallel-bet-${randomUUID()}`;

    // Comando idêntico em TODAS as 50 chamadas — mesmo idempotencyKey, mesmo
    // payloadHash resultante. É isso que faz 49 delas caírem no caminho de
    // idempotência (replay ou a corrida de UNIQUE constraint), não 49 débitos.
    const command: ProcessWagerTransactionCommand = {
      providerId: 'provider-a',
      externalTransactionId,
      idempotencyKey: `provider-a:${externalTransactionId}`,
      playerId,
      walletId,
      roundId: 'round-1',
      gameId: 'fortune-chimp',
      kind: WagerTransactionKind.Bet,
      money: Money.from({ amount: '25.00', currency: 'BRL' }),
      correlationId: randomUUID(),
    };

    const attempts = Array.from({ length: 50 }, () => buildUseCase().execute(command));
    const results = await Promise.all(attempts);

    const processedCount = results.filter((r) => r.outcome === 'processed').length;
    const replayCount = results.filter((r) => r.outcome === 'idempotentReplay').length;
    const otherOutcomes = results.filter((r) => r.outcome !== 'processed' && r.outcome !== 'idempotentReplay');

    // Exatamente uma das 50 tentativas realmente processou; todas as outras
    // reconhecem a mesma operação como já feita (idempotentReplay) — nenhuma
    // rejeição, conflito ou erro de wallet deveria aparecer aqui.
    expect(processedCount).toBe(1);
    expect(replayCount).toBe(49);
    expect(otherOutcomes).toHaveLength(0);

    const verifyEm = em.fork();
    const walletRow = await verifyEm.findOne(WalletOrmEntity, { id: walletId });
    expect(walletRow?.balance).toBe('975.00'); // 1000 - 25, uma única vez
    expect(walletRow?.version).toBe(2); // um único débito incrementou a versão uma vez

    const txRows = await verifyEm.find(WagerTransactionOrmEntity, {
      idempotencyKey: command.idempotencyKey,
    });
    expect(txRows).toHaveLength(1);
    expect(txRows[0]?.status).toBe('PROCESSED');

    // 2 lançamentos no total: o CREDIT de OPENING (setup) + 1 único DEBIT da
    // aposta — nunca 51 (1 OPENING + 50 débitos), que seria o sintoma de a
    // idempotência ter falhado sob concorrência real.
    const ledgerRows = await verifyEm.find(WalletLedgerEntryOrmEntity, { walletId });
    expect(ledgerRows).toHaveLength(2);
    const debitEntries = ledgerRows.filter((entry) => entry.direction === 'DEBIT');
    expect(debitEntries).toHaveLength(1);
    expect(debitEntries[0]?.balanceAfter).toBe('975.00');

    // Invariante final da seção 13: saldo da wallet == saldo reconstruído
    // pelo ledger.
    const reconstructedBalance = ledgerRows.reduce(
      (balance, entry) =>
        entry.direction === 'CREDIT' ? balance + Number(entry.amount) : balance - Number(entry.amount),
      0,
    );
    expect(reconstructedBalance.toFixed(2)).toBe(walletRow!.balance);
  });
});
