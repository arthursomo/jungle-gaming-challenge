import type { LatencyStats } from './stats';
import type { MoneyDto } from './http-client';

export interface PhaseReport {
  name: string;
  description: string;
  durationSeconds: number;
  concurrency: number;
  walletsInvolved: number;
  totalRequests: number;
  requestsPerSecond: number;
  latency: LatencyStats;
  outcomeCounts: Record<string, number>;
  unexpectedErrorCount: number;
  replayAttempts: number;
  replayConfirmed: number;
  replayMismatched: number;
}

export interface MetricsDeltaReport {
  processedByOutcome: Record<string, number>;
  duplicateRequestsBySource: Record<string, number>;
  retriesByComponent: Record<string, number>;
  dlqMessages: number;
  lockConflictsByContext: Record<string, number>;
  outboxLagAvgSeconds: number | null;
  outboxLagObservations: number;
  /** `2×processed + 1×rejected` (WagerTransactionProcessed+WalletBalanceChanged vs. só WagerTransactionRejected) — o tamanho real do lote que a outbox precisava publicar durante a janela. */
  expectedNewOutboxMessages: number;
  serverProcessingAvgSecondsByOutcome: Record<string, number | null>;
}

export interface ReconciliationReport {
  walletsChecked: number;
  consistentCount: number;
  inconsistentWallets: Array<{ walletId: string; difference: MoneyDto }>;
}

export interface LoadTestReportData {
  startedAt: string;
  finishedAt: string;
  targets: string[];
  config: Record<string, string | number>;
  phases: PhaseReport[];
  metricsDelta: MetricsDeltaReport;
  reconciliation: ReconciliationReport;
}

function ms(value: number): string {
  return Number.isFinite(value) ? `${value.toFixed(1)}ms` : 'n/a';
}

function fmtNum(value: number): string {
  return Number.isFinite(value) ? value.toFixed(2) : 'n/a';
}

function recordTable(title: string, record: Record<string, number>): string {
  const entries = Object.entries(record).filter(([, v]) => v !== 0);
  if (entries.length === 0) return `_${title}: nenhuma ocorrência._\n`;
  const rows = entries.map(([k, v]) => `| ${k} | ${v} |`).join('\n');
  return `| ${title} | Total |\n|---|---|\n${rows}\n`;
}

function renderPhase(phase: PhaseReport): string {
  const errorRate = phase.totalRequests === 0 ? 0 : (phase.unexpectedErrorCount / phase.totalRequests) * 100;
  const replayLine =
    phase.replayAttempts === 0
      ? '_Nenhuma tentativa de replay idempotente nesta fase._'
      : `${phase.replayAttempts} tentativas de replay (mesma Idempotency-Key + payload de uma submissão anterior bem-sucedida): ` +
        `**${phase.replayConfirmed} confirmadas** como \`idempotentReplay: true\` com o mesmo \`transactionId\`` +
        (phase.replayMismatched > 0
          ? `, **${phase.replayMismatched} DIVERGENTES (violação de idempotência sob carga — ver análise)**.`
          : ', 0 divergentes.');

  return `### Fase: ${phase.name}

${phase.description}

- Duração: ${phase.durationSeconds}s · Concorrência: ${phase.concurrency} workers · Wallets envolvidas: ${phase.walletsInvolved}
- Requisições: ${phase.totalRequests} (${fmtNum(phase.requestsPerSecond)} req/s, modelo closed-loop — ver Metodologia)
- Latência ponta a ponta (observada pelo cliente, inclui rede/HTTP): p50 ${ms(phase.latency.p50)} · p95 ${ms(phase.latency.p95)} · p99 ${ms(phase.latency.p99)} · média ${ms(phase.latency.mean)} · min/max ${ms(phase.latency.min)} / ${ms(phase.latency.max)}
- Taxa de erro (falhas de infra/rede/HTTP inesperado — NÃO inclui rejeição de regra de negócio como saldo insuficiente): ${errorRate.toFixed(2)}% (${phase.unexpectedErrorCount}/${phase.totalRequests})
- Idempotência sob carga: ${replayLine}

${recordTable('Desfecho', phase.outcomeCounts)}
`;
}

export function renderMarkdownReport(data: LoadTestReportData): string {
  const configLines = Object.entries(data.config)
    .map(([k, v]) => `| \`${k}\` | ${v} |`)
    .join('\n');

  const reconsistentPct =
    data.reconciliation.walletsChecked === 0
      ? 'n/a'
      : `${((data.reconciliation.consistentCount / data.reconciliation.walletsChecked) * 100).toFixed(1)}%`;

  const inconsistentSection =
    data.reconciliation.inconsistentWallets.length === 0
      ? '**Nenhuma divergência.** `wallet.balance` bateu com o saldo recalculado a partir do ledger em 100% das wallets verificadas.'
      : [
          `**${data.reconciliation.inconsistentWallets.length} wallet(s) com divergência — investigar:**`,
          '',
          '| walletId | diferença |',
          '|---|---|',
          ...data.reconciliation.inconsistentWallets.map(
            (w) => `| ${w.walletId} | ${w.difference.amount} ${w.difference.currency} |`,
          ),
        ].join('\n');

  const backlogGap = data.metricsDelta.expectedNewOutboxMessages - data.metricsDelta.outboxLagObservations;
  const backlogNote =
    backlogGap <= 0
      ? '— a outbox drenou tudo que foi gerado durante a carga dentro da janela de espera.'
      : `— **${backlogGap} mensagens geradas durante a carga AINDA ESTAVAM na fila** quando a janela de dreno acabou ` +
        '(publicadas depois, fora da medição). Isso não é uma falha de correção — nenhum evento se perde, o publicador ' +
        'continua tentando indefinidamente (ver `ARCHITECTURE.md`) — é um sinal real de capacidade: o lote fixo do ' +
        'publicador (20 mensagens/ciclo/réplica, a cada 5s) não acompanha o pico de geração de eventos desta carga, e a ' +
        'média abaixo só reflete as mensagens que chegaram a ser publicadas dentro da janela — provavelmente as de MENOR ' +
        'lag da distribuição real, não uma amostra representativa dela.';

  const outboxLagLine =
    data.metricsDelta.outboxLagAvgSeconds === null
      ? '_Nenhuma mensagem de outbox publicada durante a janela medida (`outbox_publish_lag_seconds_count` não mudou)._'
      : `Média: **${data.metricsDelta.outboxLagAvgSeconds.toFixed(3)}s** (${data.metricsDelta.outboxLagObservations}/` +
        `${data.metricsDelta.expectedNewOutboxMessages} mensagens geradas nesta carga já publicadas — ` +
        `\`outbox_publish_lag_seconds_sum / outbox_publish_lag_seconds_count\`, agregado das ${data.targets.length} réplicas) ` +
        `${backlogNote}`;

  const serverProcessingLines = Object.entries(data.metricsDelta.serverProcessingAvgSecondsByOutcome)
    .filter(([, v]) => v !== null)
    .map(([outcome, avg]) => `| ${outcome} | ${((avg ?? 0) * 1000).toFixed(1)}ms |`)
    .join('\n');

  return `# Relatório de teste de carga

Gerado automaticamente por \`test/load/run.ts\` (\`bun run test:load\`) — não editado manualmente após a execução.

- Início: ${data.startedAt}
- Fim: ${data.finishedAt}
- Alvos: ${data.targets.join(', ')}

## Ambiente

Executado em uma máquina de desenvolvimento (Docker Desktop, Windows), contra
o \`docker-compose.yml\` do próprio repositório — 3 réplicas da aplicação
(\`app\`/\`app-2\`/\`app-3\`), 1 Postgres, 1 LocalStack (SQS), todos em containers
na mesma máquina que gera a carga. **Isso significa que a carga e o alvo
competem pelos mesmos núcleos de CPU e pela mesma rede local** — os números
absolutos de throughput/latência abaixo refletem essa limitação, não a
capacidade real de um ambiente de produção dedicado. O enunciado do desafio é
explícito que não há meta de RPS e que a qualidade do experimento importa mais
que o número bruto — é assim que este relatório deve ser lido.

## Metodologia

- Modelo de carga **closed-loop**: cada worker envia uma requisição, espera a
  resposta, e imediatamente envia a próxima — sem taxa alvo fixa. O
  "throughput" reportado é o máximo alcançável NA CONCORRÊNCIA configurada
  para aquela fase, não uma taxa imposta de fora.
- Duas fases deliberadamente diferentes, não uma carga uniforme:
  1. **baseline** — requisições \`BET\` espalhadas uniformemente por um pool de
     wallets com saldo alto, para medir throughput/latência sem contenção de
     lock artificial. Uma fração das requisições reenvia deliberadamente a
     MESMA \`Idempotency-Key\` + payload de uma submissão anterior bem-sucedida,
     para provar que a idempotência se sustenta sob concorrência real, não só
     nos testes de integração.
  2. **hotwallet** — o cenário obrigatório da seção 8 do desafio, escalado
     para HTTP real: dezenas de workers concorrentes batendo na MESMA wallet
     (saldo baixo o suficiente para esgotar de verdade), para observar o
     lock pessimista serializando escritas sob carga e o saldo nunca ficando
     negativo.
- Escopo deliberadamente limitado a \`BET\`: \`WIN\`/\`LOSS\`/\`REFUND\`/\`ROLLBACK\`
  já têm cobertura funcional exaustiva em unit/integration/concorrência —
  o papel deste experimento é medir volume e timing sob HTTP real, não
  reprovar cobertura funcional que já existe em outro lugar.
- Depois da carga, uma janela de espera (\`drainWaitSeconds\`) deixa o worker de
  outbox e o reprocessador de \`PENDING_REFERENCE\` esvaziarem qualquer backlog
  antes da leitura final de \`/metrics\` e da reconciliação.
- Cada réplica da app tem sua PRÓPRIA \`Registry\` do \`prom-client\` (processos
  Node distintos, nada compartilhado) — os números de \`/metrics\` abaixo são a
  SOMA das ${data.targets.length} réplicas, lidas antes e depois da carga e
  subtraídas (delta), não um valor absoluto de uma réplica só.

### Configuração usada nesta execução

| Parâmetro | Valor |
|---|---|
${configLines}

## Resultados por fase

${data.phases.map(renderPhase).join('\n')}

## Métricas do servidor durante a janela de carga (delta agregado das ${data.targets.length} réplicas)

**Duplicatas detectadas** (idempotência resolvida pela constraint UNIQUE/pelo inbox, não por replay explícito do script):

${recordTable('Origem', data.metricsDelta.duplicateRequestsBySource)}

**Conflitos de lock** (corrida de \`UniqueConstraintViolationException\` capturada e resolvida — a corrida esperada de idempotência, não um erro):

${recordTable('Contexto', data.metricsDelta.lockConflictsByContext)}

**Retries agendados**:

${recordTable('Componente', data.metricsDelta.retriesByComponent)}

**Mensagens roteadas para DLQ**: ${data.metricsDelta.dlqMessages}

**Outbox lag** (tempo entre o evento ocorrer e ser publicado no SQS): ${outboxLagLine}

**Duração de processamento no servidor** (\`wager_transaction_processing_duration_seconds\`, média — não inclui rede/HTTP, complementa a latência ponta a ponta reportada por fase acima):

| Desfecho | Média |
|---|---|
${serverProcessingLines || '| _sem dados_ | — |'}

## Reconciliação financeira pós-carga

\`POST /wallets/:walletId/reconciliation\` chamado para todas as
${data.reconciliation.walletsChecked} wallets envolvidas no experimento,
depois da janela de dreno — recalcula o saldo a partir do ledger inteiro e
compara com \`wallet.balance\`.

**${data.reconciliation.consistentCount}/${data.reconciliation.walletsChecked} consistentes (${reconsistentPct})**

${inconsistentSection}

## Como interpretar isto

Este experimento não persegue um número de RPS — persegue uma resposta a uma
pergunta específica: **o sistema continua financeiramente correto e
idempotente quando exposto a HTTP real, concorrência real, e múltiplas
réplicas reais, não só nos testes automatizados?** As duas seções acima
(idempotência sob carga, por fase, e reconciliação financeira pós-carga) são
a resposta. Os números de throughput/latência são um retrato honesto do
ambiente onde rodou (ver "Ambiente"), não uma alegação de capacidade.
`;
}
