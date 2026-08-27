import { Inject, Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { EntityManager, RequestContext } from '@mikro-orm/postgresql';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { OUTBOX_MESSAGE_REPOSITORY } from '../../application/ports/outbox-message-repository.port';
import type { OutboxMessageRepositoryPort } from '../../application/ports/outbox-message-repository.port';
import { SQS_CLIENT } from '../messaging/sqs-client.provider';
import { MetricsService } from '../observability/metrics.service';

const BATCH_SIZE = 20;
const POLL_INTERVAL_MS = 5_000;
const SLEEP_STEP_MS = 500;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable "${name}"`);
  }
  return value;
}

/**
 * Worker de publicação da outbox (seção 11) — lê `outbox_messages` pendentes
 * e devidas (`isDue()`, respeitando o backoff já calculado por
 * `scheduleRetry()`) e publica cada uma em `integration-events.fifo`. Sem
 * limite de tentativas nem DLQ própria aqui, ao contrário do consumer de
 * entrada (`WagerTransactionsConsumer`): a diferença é de propósito — lá a
 * mensagem vem de um provedor EXTERNO, então "desistir" (DLQ) depois de N
 * tentativas é uma decisão de negócio válida; aqui o evento é NOSSO, e
 * publicá-lo eventualmente é uma garantia que este componente se
 * responsabiliza por cumprir — backoff exponencial (já modelado em
 * `OutboxMessage.scheduleRetry()`, teto de 5 minutos) para sempre, não
 * "desiste depois de X".
 */
@Injectable()
export class OutboxPublisherWorker implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(OutboxPublisherWorker.name);
  private stopped = false;
  private loop: Promise<void> = Promise.resolve();

  constructor(
    private readonly em: EntityManager,
    @Inject(OUTBOX_MESSAGE_REPOSITORY) private readonly outboxRepository: OutboxMessageRepositoryPort,
    @Inject(SQS_CLIENT) private readonly sqs: SQSClient,
    private readonly metrics: MetricsService,
  ) {}

  onApplicationBootstrap(): void {
    this.loop = this.runLoop().catch((error) => {
      this.logger.error('Outbox publisher loop crashed', error instanceof Error ? error.stack : String(error));
    });
  }

  async onApplicationShutdown(signal?: string): Promise<void> {
    this.logger.log(`Stopping outbox publisher (signal=${signal ?? 'n/a'})`);
    this.stopped = true;
    await this.loop;
  }

  private async runLoop(): Promise<void> {
    const queueUrl = requireEnv('SQS_INTEGRATION_EVENTS_QUEUE_URL');

    while (!this.stopped) {
      try {
        await RequestContext.create(this.em, () => this.runOnce(queueUrl));
      } catch (error) {
        this.logger.error('Outbox publishing batch failed', error instanceof Error ? error.stack : String(error));
      }
      await this.interruptibleSleep(POLL_INTERVAL_MS);
    }
  }

  private async interruptibleSleep(totalMs: number): Promise<void> {
    let waited = 0;
    while (waited < totalMs && !this.stopped) {
      const step = Math.min(SLEEP_STEP_MS, totalMs - waited);
      await sleep(step);
      waited += step;
    }
  }

  private async runOnce(queueUrl: string): Promise<void> {
    const now = new Date();

    const { published, failed } = await this.em.transactional(
      async (trxEm) => {
        // `FOR UPDATE SKIP LOCKED` — múltiplos publishers concorrentes
        // (várias réplicas da app) nunca pegam a mesma linha (seção 11,
        // testado em `outbox-repository.concurrency.spec.ts`).
        const dueMessages = await this.outboxRepository.claimDue(trxEm, BATCH_SIZE, now);

        let publishedCount = 0;
        let failedCount = 0;

        for (const message of dueMessages) {
          try {
            await this.sqs.send(
              new SendMessageCommand({
                QueueUrl: queueUrl,
                MessageBody: JSON.stringify(message.payload),
                // Agrupa por agregado (walletId) — preserva a ordem dos
                // eventos de uma mesma wallet, que é a unidade de
                // concorrência do sistema inteiro (seção 8).
                MessageGroupId: message.aggregateId,
              }),
            );
            message.markPublished(now);
            publishedCount += 1;
            // Lag = tempo entre o evento ter ocorrido (na transação de
            // negócio original) e ser efetivamente publicado agora — inclui
            // qualquer tempo de espera no backoff de tentativas anteriores.
            this.metrics.observeOutboxPublishLagSeconds((now.getTime() - message.occurredAt.getTime()) / 1000);
          } catch (error) {
            this.logger.warn(
              // `aggregateId` é o `walletId` (comentário acima) — seção 12
              // pede `walletId` correlacionado, não um campo novo por baixo.
              { walletId: message.aggregateId },
              `Failed to publish outbox message "${message.id}" (event ${message.eventType}, attempt ${
                message.attempts + 1
              }) — scheduling retry: ${error instanceof Error ? error.message : String(error)}`,
            );
            message.scheduleRetry(now);
            failedCount += 1;
            this.metrics.incrementRetry('outbox_publisher');
          }
          await this.outboxRepository.save(trxEm, message);
        }

        return { published: publishedCount, failed: failedCount };
      },
      { clear: true },
    );

    if (published > 0 || failed > 0) {
      this.logger.log(`Outbox batch: ${published} published, ${failed} scheduled for retry`);
    }
  }
}
