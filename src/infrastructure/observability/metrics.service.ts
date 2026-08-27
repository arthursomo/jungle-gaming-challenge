import { Injectable } from '@nestjs/common';
import { Counter, Histogram, Registry } from 'prom-client';

/**
 * Seção 12 do desafio (`CHALLENGE-README.md`) exige, no mínimo: transações
 * por status, duplicatas detectadas, retries, mensagens em DLQ, conflitos de
 * lock, outbox lag e latência de processamento. Cada método abaixo cobre
 * exatamente uma dessas categorias — nomes e labels escolhidos para bater
 * com a nomenclatura já usada no domínio (`outcome`, `kind`, `FailureCode`),
 * não inventados à parte.
 *
 * Usa uma `Registry` PRÓPRIA desta instância, não o `register` global que o
 * `prom-client` expõe por padrão (`node_modules/prom-client/lib/metric.js`
 * confirma: sem `registers` explícito no construtor de cada métrica, ela
 * cai no `Registry.globalRegistry`, um singleton do MÓDULO, compartilhado
 * por qualquer código no mesmo processo que importe `prom-client`). Isso
 * importa especialmente aqui porque o Nest recria providers a cada
 * `Test.createTestingModule()`/instanciação manual em teste (mesmo padrão já
 * usado nos testes de concorrência deste projeto, que instanciam várias
 * cópias de use cases/workers no mesmo processo) — com o registry global,
 * uma segunda instância de `MetricsService` no mesmo processo bun explodiria
 * com "A metric with the name ... has already been registered". Uma
 * `Registry` de instância evita a colisão sem precisar de nenhuma limpeza
 * manual entre testes.
 */
@Injectable()
export class MetricsService {
  readonly registry = new Registry();

  private readonly wagerTransactionsProcessedTotal = new Counter({
    name: 'wager_transactions_processed_total',
    help: 'Total de WagerTransaction processadas, por desfecho e tipo de operação.',
    labelNames: ['outcome', 'kind'] as const,
    registers: [this.registry],
  });

  private readonly duplicateRequestsTotal = new Counter({
    name: 'duplicate_requests_total',
    help: 'Total de requisições/mensagens reconhecidas como duplicata, por mecanismo de dedup.',
    labelNames: ['source'] as const,
    registers: [this.registry],
  });

  private readonly retriesTotal = new Counter({
    name: 'retries_total',
    help: 'Total de tentativas de reenvio/reprocessamento agendadas, por componente.',
    labelNames: ['component'] as const,
    registers: [this.registry],
  });

  private readonly sqsDlqMessagesTotal = new Counter({
    name: 'sqs_dlq_messages_total',
    help: 'Total de mensagens roteadas para a DLQ de wager-transactions.',
    registers: [this.registry],
  });

  private readonly concurrentWriteConflictsTotal = new Counter({
    name: 'concurrent_write_conflicts_total',
    help: 'Total de violações de UNIQUE constraint (a corrida esperada de idempotência) capturadas e resolvidas, por contexto.',
    labelNames: ['context'] as const,
    registers: [this.registry],
  });

  // Buckets em segundos, alinhados ao backoff exponencial de OutboxMessage
  // (teto de 5 minutos = 300s) — a cauda importa mais aqui do que a
  // granularidade no início.
  private readonly outboxPublishLagSeconds = new Histogram({
    name: 'outbox_publish_lag_seconds',
    help: 'Tempo entre o evento ter ocorrido (occurredAt) e ser efetivamente publicado no SQS.',
    buckets: [0.1, 0.5, 1, 2, 5, 10, 30, 60, 120, 300],
    registers: [this.registry],
  });

  private readonly wagerTransactionProcessingDurationSeconds = new Histogram({
    name: 'wager_transaction_processing_duration_seconds',
    help: 'Duração de ProcessWagerTransactionUseCase.execute(), por desfecho.',
    labelNames: ['outcome'] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
    registers: [this.registry],
  });

  incrementProcessed(outcome: string, kind: string): void {
    this.wagerTransactionsProcessedTotal.inc({ outcome, kind });
  }

  incrementDuplicate(source: 'idempotency_key' | 'inbox'): void {
    this.duplicateRequestsTotal.inc({ source });
  }

  incrementRetry(component: 'outbox_publisher' | 'pending_reference_reprocessor'): void {
    this.retriesTotal.inc({ component });
  }

  incrementDlqMessage(): void {
    this.sqsDlqMessagesTotal.inc();
  }

  incrementLockConflict(context: 'wager_transaction' | 'wallet_open' | 'inbox'): void {
    this.concurrentWriteConflictsTotal.inc({ context });
  }

  observeOutboxPublishLagSeconds(seconds: number): void {
    this.outboxPublishLagSeconds.observe(seconds);
  }

  observeProcessingDurationSeconds(outcome: string, seconds: number): void {
    this.wagerTransactionProcessingDurationSeconds.observe({ outcome }, seconds);
  }

  metrics(): Promise<string> {
    return this.registry.metrics();
  }

  get contentType(): string {
    return this.registry.contentType;
  }
}
