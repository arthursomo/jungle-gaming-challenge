import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  fetchMetricsText,
  openWallet,
  reconcileWallet,
  submitWagerTransaction,
  type SubmitBetCommand,
} from './lib/http-client';
import { diffSnapshots, parsePrometheusText, sampleValue, sumAcrossInstances, type MetricSample } from './lib/metrics';
import { summarizeLatencies } from './lib/stats';
import { renderMarkdownReport, type LoadTestReportData, type PhaseReport } from './lib/report';

/**
 * Diferencial opcional da seção 14 do desafio ("teste de carga"). Roda
 * contra a API HTTP real (não chama use cases diretamente) — o mesmo
 * contrato que um provedor de jogo real usaria. Ver o relatório gerado
 * (`test/load/results/*.md`) para metodologia completa e análise.
 *
 * Todo parâmetro é configurável via env var, com defaults pensados para uma
 * execução de ~90s numa máquina de desenvolvimento — não uma configuração
 * "de produção", só o suficiente para um experimento honesto e reprodutível.
 */
function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

const CONFIG = {
  targets: (process.env['LOAD_TEST_TARGETS'] ?? 'http://localhost:3000,http://localhost:3001,http://localhost:3002')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  walletCount: envNumber('LOAD_TEST_WALLET_COUNT', 20),
  walletInitialBalance: process.env['LOAD_TEST_WALLET_BALANCE'] ?? '100000.00',
  hotWalletBalance: process.env['LOAD_TEST_HOTWALLET_BALANCE'] ?? '750.00',
  currency: 'BRL',
  betMinAmount: envNumber('LOAD_TEST_BET_MIN', 1),
  betMaxAmount: envNumber('LOAD_TEST_BET_MAX', 50),
  baselineDurationSeconds: envNumber('LOAD_TEST_BASELINE_SECONDS', 30),
  baselineConcurrency: envNumber('LOAD_TEST_BASELINE_CONCURRENCY', 20),
  baselineReplayFraction: envNumber('LOAD_TEST_REPLAY_FRACTION', 0.05),
  hotWalletDurationSeconds: envNumber('LOAD_TEST_HOTWALLET_SECONDS', 20),
  hotWalletConcurrency: envNumber('LOAD_TEST_HOTWALLET_CONCURRENCY', 30),
  drainWaitSeconds: envNumber('LOAD_TEST_DRAIN_WAIT_SECONDS', 15),
} as const;

const PROVIDER_ID = 'load-test-provider';
const ROUND_ID = 'load-test-round';
const GAME_ID = 'fortune-chimp';

interface Wallet {
  id: string;
  playerId: string;
}

function pick<T>(items: readonly T[]): T {
  const index = Math.floor(Math.random() * items.length);
  // `items` sempre não-vazio nos call sites deste arquivo — o `!` reflete
  // essa invariante do chamador, não uma aposta.
  return items[index]!;
}

function randomAmount(min: number, max: number): string {
  return (min + Math.random() * (max - min)).toFixed(2);
}

async function setupWallets(count: number, balance: string, label: string): Promise<Wallet[]> {
  const wallets: Wallet[] = [];
  for (let i = 0; i < count; i += 1) {
    const playerId = `load-${label}-${i}-${randomUUID()}`;
    const target = pick(CONFIG.targets);
    const result = await openWallet(target, playerId, { amount: balance, currency: CONFIG.currency });
    if (result.status !== 201 || !result.body) {
      throw new Error(
        `Setup falhou ao abrir wallet ${i} em ${target}: status=${result.status} networkError=${result.networkError ?? 'n/a'}`,
      );
    }
    wallets.push({ id: result.body.id, playerId });
  }
  return wallets;
}

interface RawSample {
  latencyMs: number;
  outcome: string;
  isReplayAttempt: boolean;
  replayConfirmed: boolean;
}

function classifyOutcome(status: number, body: { idempotentReplay?: boolean } | undefined): string {
  if (status === 0) return 'network_error';
  if (status === 200) return body?.idempotentReplay ? 'idempotentReplay' : 'processed';
  if (status === 202) return 'pendingReference';
  if (status === 422) return 'rejected';
  if (status === 409) return 'idempotencyConflict';
  if (status === 404) return 'notFound';
  if (status === 400) return 'badRequest';
  return `unexpected_http_${status}`;
}

/**
 * Desfechos que uma pergunta de negócio legítima pode produzir sob carga
 * real (ex.: saldo insuficiente numa wallet sendo esgotada de propósito na
 * fase hotwallet) — NÃO contam como "erro" na taxa de erro do relatório.
 * `idempotencyConflict` conta como inesperado aqui porque o script nunca
 * reenvia a mesma key com um payload DIFERENTE de propósito — se aparecer,
 * é sinal de um bug (na app ou no próprio harness), não de uso legítimo.
 */
const EXPECTED_OUTCOMES = new Set(['processed', 'idempotentReplay', 'rejected', 'pendingReference']);

async function runPhase(params: {
  name: string;
  description: string;
  durationSeconds: number;
  concurrency: number;
  wallets: readonly Wallet[];
  replayFraction: number;
}): Promise<PhaseReport> {
  const deadline = Date.now() + params.durationSeconds * 1000;
  const samples: RawSample[] = [];
  const recentSuccesses: Array<{ idempotencyKey: string; command: SubmitBetCommand; transactionId: string }> = [];
  const MAX_RECENT = 200;

  async function worker(): Promise<void> {
    while (Date.now() < deadline) {
      const target = pick(CONFIG.targets);
      const attemptReplay = params.replayFraction > 0 && recentSuccesses.length > 0 && Math.random() < params.replayFraction;

      let idempotencyKey: string;
      let command: SubmitBetCommand;
      let replaySource: (typeof recentSuccesses)[number] | undefined;

      if (attemptReplay) {
        replaySource = pick(recentSuccesses);
        idempotencyKey = replaySource.idempotencyKey;
        command = replaySource.command;
      } else {
        const wallet = pick(params.wallets);
        const externalTransactionId = `load-${randomUUID()}`;
        idempotencyKey = `${PROVIDER_ID}:${externalTransactionId}`;
        command = {
          providerId: PROVIDER_ID,
          externalTransactionId,
          playerId: wallet.playerId,
          walletId: wallet.id,
          roundId: ROUND_ID,
          gameId: GAME_ID,
          kind: 'BET',
          money: { amount: randomAmount(CONFIG.betMinAmount, CONFIG.betMaxAmount), currency: CONFIG.currency },
        };
      }

      const result = await submitWagerTransaction(target, idempotencyKey, command);
      const outcome = classifyOutcome(result.status, result.body);

      if (attemptReplay && replaySource) {
        const replayConfirmed = outcome === 'idempotentReplay' && result.body?.transactionId === replaySource.transactionId;
        samples.push({ latencyMs: result.latencyMs, outcome, isReplayAttempt: true, replayConfirmed });
      } else {
        if (outcome === 'processed' && result.body?.transactionId) {
          recentSuccesses.push({ idempotencyKey, command, transactionId: result.body.transactionId });
          if (recentSuccesses.length > MAX_RECENT) recentSuccesses.shift();
        }
        samples.push({ latencyMs: result.latencyMs, outcome, isReplayAttempt: false, replayConfirmed: false });
      }
    }
  }

  const startedAt = Date.now();
  await Promise.all(Array.from({ length: params.concurrency }, () => worker()));
  const elapsedSeconds = (Date.now() - startedAt) / 1000;

  const outcomeCounts: Record<string, number> = {};
  let unexpectedErrorCount = 0;
  let replayAttempts = 0;
  let replayConfirmed = 0;
  const latencies: number[] = [];

  for (const sample of samples) {
    outcomeCounts[sample.outcome] = (outcomeCounts[sample.outcome] ?? 0) + 1;
    if (!EXPECTED_OUTCOMES.has(sample.outcome)) unexpectedErrorCount += 1;
    if (sample.isReplayAttempt) {
      replayAttempts += 1;
      if (sample.replayConfirmed) replayConfirmed += 1;
    }
    latencies.push(sample.latencyMs);
  }

  return {
    name: params.name,
    description: params.description,
    durationSeconds: params.durationSeconds,
    concurrency: params.concurrency,
    walletsInvolved: params.wallets.length,
    totalRequests: samples.length,
    requestsPerSecond: elapsedSeconds > 0 ? samples.length / elapsedSeconds : 0,
    latency: summarizeLatencies(latencies),
    outcomeCounts,
    unexpectedErrorCount,
    replayAttempts,
    replayConfirmed,
    replayMismatched: replayAttempts - replayConfirmed,
  };
}

async function snapshotMetrics(): Promise<Map<string, MetricSample>> {
  const perInstance: MetricSample[][] = [];
  for (const target of CONFIG.targets) {
    const result = await fetchMetricsText(target);
    if (result.status === 200 && result.body) {
      perInstance.push(parsePrometheusText(result.body));
    } else {
      // Uma réplica fora do ar não deveria derrubar o relatório inteiro —
      // registra como uma série vazia (soma não é afetada) e segue.
      // eslint-disable-next-line no-console
      console.warn(`Aviso: não consegui ler /metrics de ${target} (status=${result.status})`);
      perInstance.push([]);
    }
  }
  return sumAcrossInstances(perInstance);
}

function avgOrNull(sum: number, count: number): number | null {
  return count > 0 ? sum / count : null;
}

async function main(): Promise<void> {
  const startedAt = new Date();
  // eslint-disable-next-line no-console
  console.log(`[load-test] alvos: ${CONFIG.targets.join(', ')}`);
  // eslint-disable-next-line no-console
  console.log('[load-test] abrindo wallets de baseline...');
  const baselineWallets = await setupWallets(CONFIG.walletCount, CONFIG.walletInitialBalance, 'baseline');

  // eslint-disable-next-line no-console
  console.log('[load-test] abrindo a hot wallet...');
  const hotWallets = await setupWallets(1, CONFIG.hotWalletBalance, 'hotwallet');

  const metricsBefore = await snapshotMetrics();

  // eslint-disable-next-line no-console
  console.log(`[load-test] fase baseline: ${CONFIG.baselineDurationSeconds}s @ concorrência ${CONFIG.baselineConcurrency}...`);
  const baselinePhase = await runPhase({
    name: 'baseline',
    description:
      `BET espalhado uniformemente por ${baselineWallets.length} wallets (saldo alto, sem contenção artificial de lock), ` +
      `com ${(CONFIG.baselineReplayFraction * 100).toFixed(0)}% das requisições reenviando deliberadamente uma Idempotency-Key + payload já usados.`,
    durationSeconds: CONFIG.baselineDurationSeconds,
    concurrency: CONFIG.baselineConcurrency,
    wallets: baselineWallets,
    replayFraction: CONFIG.baselineReplayFraction,
  });

  // eslint-disable-next-line no-console
  console.log(`[load-test] fase hotwallet: ${CONFIG.hotWalletDurationSeconds}s @ concorrência ${CONFIG.hotWalletConcurrency}...`);
  const hotWalletPhase = await runPhase({
    name: 'hotwallet',
    description:
      `Cenário obrigatório da seção 8, escalado para HTTP real: ${CONFIG.hotWalletConcurrency} workers concorrentes batendo na MESMA wallet ` +
      `(saldo inicial ${CONFIG.hotWalletBalance} ${CONFIG.currency}, deliberadamente baixo o suficiente para esgotar sob carga).`,
    durationSeconds: CONFIG.hotWalletDurationSeconds,
    concurrency: CONFIG.hotWalletConcurrency,
    wallets: hotWallets,
    replayFraction: 0,
  });

  // eslint-disable-next-line no-console
  console.log(`[load-test] esperando ${CONFIG.drainWaitSeconds}s para a outbox/reprocessador drenarem...`);
  await new Promise((resolve) => setTimeout(resolve, CONFIG.drainWaitSeconds * 1000));

  const metricsAfter = await snapshotMetrics();
  const delta = diffSnapshots(metricsBefore, metricsAfter);

  // eslint-disable-next-line no-console
  console.log('[load-test] reconciliando todas as wallets envolvidas...');
  const allWallets = [...baselineWallets, ...hotWallets];
  const inconsistentWallets: LoadTestReportData['reconciliation']['inconsistentWallets'] = [];
  let consistentCount = 0;
  for (const wallet of allWallets) {
    const target = pick(CONFIG.targets);
    const result = await reconcileWallet(target, wallet.id);
    if (result.status === 200 && result.body?.consistent) {
      consistentCount += 1;
    } else if (result.body) {
      inconsistentWallets.push({ walletId: wallet.id, difference: result.body.difference });
    } else {
      inconsistentWallets.push({
        walletId: wallet.id,
        difference: { amount: 'n/a (reconciliação falhou)', currency: '' },
      });
    }
  }

  const outboxLagSum = sampleValue(delta, 'outbox_publish_lag_seconds_sum');
  const outboxLagCount = sampleValue(delta, 'outbox_publish_lag_seconds_count');

  const serverProcessingByOutcome: Record<string, number | null> = {};
  for (const outcome of ['processed', 'rejected', 'pendingReference', 'idempotentReplay', 'idempotencyConflict', 'walletNotFound', 'walletPlayerMismatch']) {
    const sum = sampleValue(delta, 'wager_transaction_processing_duration_seconds_sum', { outcome });
    const count = sampleValue(delta, 'wager_transaction_processing_duration_seconds_count', { outcome });
    serverProcessingByOutcome[outcome] = avgOrNull(sum, count);
  }

  const duplicateRequestsBySource: Record<string, number> = {
    idempotency_key: sampleValue(delta, 'duplicate_requests_total', { source: 'idempotency_key' }),
    inbox: sampleValue(delta, 'duplicate_requests_total', { source: 'inbox' }),
  };
  const lockConflictsByContext: Record<string, number> = {
    wager_transaction: sampleValue(delta, 'concurrent_write_conflicts_total', { context: 'wager_transaction' }),
    wallet_open: sampleValue(delta, 'concurrent_write_conflicts_total', { context: 'wallet_open' }),
    inbox: sampleValue(delta, 'concurrent_write_conflicts_total', { context: 'inbox' }),
  };
  const retriesByComponent: Record<string, number> = {
    outbox_publisher: sampleValue(delta, 'retries_total', { component: 'outbox_publisher' }),
    pending_reference_reprocessor: sampleValue(delta, 'retries_total', { component: 'pending_reference_reprocessor' }),
  };
  const processedByOutcome: Record<string, number> = {};
  for (const sample of delta.values()) {
    if (sample.name === 'wager_transactions_processed_total') {
      const key = `${sample.labels['outcome'] ?? '?'}/${sample.labels['kind'] ?? '?'}`;
      processedByOutcome[key] = (processedByOutcome[key] ?? 0) + sample.value;
    }
  }

  // Este script só envia BET: `processed` sempre afeta saldo (2 eventos —
  // WagerTransactionProcessed + WalletBalanceChanged), `rejected` só emite
  // WagerTransactionRejected (1). `idempotentReplay` não cria nada novo na
  // outbox. É o tamanho real do lote que o publicador precisava escoar
  // durante a janela medida — comparado com quantas mensagens de fato saíram
  // (`outboxLagObservations`), expõe se sobrou backlog no fim da carga.
  const expectedNewOutboxMessages = 2 * (processedByOutcome['processed/BET'] ?? 0) + 1 * (processedByOutcome['rejected/BET'] ?? 0);

  const finishedAt = new Date();

  const reportData: LoadTestReportData = {
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    targets: CONFIG.targets,
    config: {
      walletCount: CONFIG.walletCount,
      walletInitialBalance: `${CONFIG.walletInitialBalance} ${CONFIG.currency}`,
      hotWalletBalance: `${CONFIG.hotWalletBalance} ${CONFIG.currency}`,
      betAmountRange: `${CONFIG.betMinAmount}-${CONFIG.betMaxAmount} ${CONFIG.currency}`,
      baselineDurationSeconds: CONFIG.baselineDurationSeconds,
      baselineConcurrency: CONFIG.baselineConcurrency,
      baselineReplayFraction: CONFIG.baselineReplayFraction,
      hotWalletDurationSeconds: CONFIG.hotWalletDurationSeconds,
      hotWalletConcurrency: CONFIG.hotWalletConcurrency,
      drainWaitSeconds: CONFIG.drainWaitSeconds,
    },
    phases: [baselinePhase, hotWalletPhase],
    metricsDelta: {
      processedByOutcome,
      duplicateRequestsBySource,
      retriesByComponent,
      dlqMessages: sampleValue(delta, 'sqs_dlq_messages_total'),
      lockConflictsByContext,
      outboxLagAvgSeconds: avgOrNull(outboxLagSum, outboxLagCount),
      outboxLagObservations: outboxLagCount,
      expectedNewOutboxMessages,
      serverProcessingAvgSecondsByOutcome: serverProcessingByOutcome,
    },
    reconciliation: {
      walletsChecked: allWallets.length,
      consistentCount,
      inconsistentWallets,
    },
  };

  const markdown = renderMarkdownReport(reportData);
  const resultsDir = path.join(__dirname, 'results');
  await mkdir(resultsDir, { recursive: true });
  const fileName = `${startedAt.toISOString().replace(/[:.]/g, '-')}.md`;
  const filePath = path.join(resultsDir, fileName);
  await writeFile(filePath, markdown, 'utf-8');

  // eslint-disable-next-line no-console
  console.log(`\n[load-test] relatório escrito em test/load/results/${fileName}\n`);
  // eslint-disable-next-line no-console
  console.log(
    `[load-test] reconciliação: ${consistentCount}/${allWallets.length} consistentes; ` +
      `replay confirmado: ${baselinePhase.replayConfirmed}/${baselinePhase.replayAttempts}; ` +
      `erros inesperados: baseline=${baselinePhase.unexpectedErrorCount} hotwallet=${hotWalletPhase.unexpectedErrorCount}`,
  );

  if (inconsistentWallets.length > 0 || baselinePhase.replayMismatched > 0) {
    // eslint-disable-next-line no-console
    console.error('[load-test] ATENÇÃO: divergência financeira ou de idempotência detectada — ver relatório.');
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  // eslint-disable-next-line no-console
  console.error('[load-test] falhou:', error);
  process.exit(1);
});
