import { Inject, Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { EntityManager, RequestContext } from '@mikro-orm/postgresql';
import { EventContext } from '../../domain/messaging/integration-event';
import { WALLET_REPOSITORY } from '../../application/ports/wallet-repository.port';
import type { WalletRepositoryPort } from '../../application/ports/wallet-repository.port';
import { WAGER_TRANSACTION_REPOSITORY } from '../../application/ports/wager-transaction-repository.port';
import type { WagerTransactionRepositoryPort } from '../../application/ports/wager-transaction-repository.port';
import { ProcessWagerTransactionUseCase } from '../../application/use-cases/process-wager-transaction.use-case';
import { MetricsService } from '../observability/metrics.service';

const BATCH_SIZE = 20;

/**
 * Só reivindica transações `PENDING_REFERENCE` criadas há pelo menos esse
 * tanto — evita bater na MESMA transação a cada ciclo do worker antes que a
 * referência tenha qualquer chance real de ter chegado (a própria mensagem
 * que a criaria pode estar a segundos de distância, fora de ordem só por
 * causa de latência normal de rede/fila).
 */
const RETRY_BACKOFF_MS = 30_000;

/**
 * TTL, não contagem de tentativas (seção 7.1 permite qualquer um dos dois,
 * desde que justificado): mais simples de implementar sem precisar de uma
 * coluna nova em `wager_transactions` só para contar tentativas, e o
 * `createdAt` que já existe é suficiente para a decisão "espera-se
 * demais, desista". 15 minutos é uma folga generosa para uma mensagem
 * genuinamente fora de ordem (rede, retry do provedor) chegar, sem deixar
 * uma referência inexistente pendurada indefinidamente.
 */
const REFERENCE_TTL_MS = 15 * 60 * 1000;

const POLL_INTERVAL_MS = 5_000;
const SLEEP_STEP_MS = 500;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Worker de reprocessamento de PENDING_REFERENCE (seção 7.1) — reusa o MESMO
 * `ProcessWagerTransactionUseCase` (via `retryPendingReference()`) que a
 * entrada HTTP/SQS usa para o caminho normal. Nenhuma regra de negócio vive
 * aqui, só a orquestração de "reivindicar, tentar de novo, ou desistir".
 *
 * Uma instância por processo (mesma decisão do `WagerTransactionsConsumer`)
 * — a paralelização real entre réplicas vem do `FOR UPDATE SKIP LOCKED` de
 * `claimDuePendingReferences`, não de múltiplas threads dentro do mesmo
 * processo.
 */
@Injectable()
export class PendingReferenceReprocessorWorker implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(PendingReferenceReprocessorWorker.name);
  private stopped = false;
  private loop: Promise<void> = Promise.resolve();

  constructor(
    private readonly em: EntityManager,
    @Inject(WALLET_REPOSITORY) private readonly walletRepository: WalletRepositoryPort,
    @Inject(WAGER_TRANSACTION_REPOSITORY)
    private readonly wagerTransactionRepository: WagerTransactionRepositoryPort,
    private readonly processWagerTransactionUseCase: ProcessWagerTransactionUseCase,
    private readonly metrics: MetricsService,
  ) {}

  onApplicationBootstrap(): void {
    this.loop = this.runLoop().catch((error) => {
      this.logger.error(
        'Pending-reference reprocessor loop crashed',
        error instanceof Error ? error.stack : String(error),
      );
    });
  }

  async onApplicationShutdown(signal?: string): Promise<void> {
    this.logger.log(`Stopping pending-reference reprocessor (signal=${signal ?? 'n/a'})`);
    this.stopped = true;
    await this.loop;
  }

  private async runLoop(): Promise<void> {
    while (!this.stopped) {
      try {
        // Fora do ciclo de requisição HTTP não existe o middleware de
        // `RequestContext` (mesma lição do `WagerTransactionsConsumer`,
        // CLAUDE.md 6.9) — cada ciclo do worker abre o seu.
        await RequestContext.create(this.em, () => this.runOnce());
      } catch (error) {
        this.logger.error(
          'Pending-reference reprocessing batch failed',
          error instanceof Error ? error.stack : String(error),
        );
      }
      await this.interruptibleSleep(POLL_INTERVAL_MS);
    }
  }

  /**
   * Sleep em passos pequenos, checando `this.stopped` entre eles — não um
   * `AbortController` cancelando um `setTimeout` (não há nada de rede aqui
   * pra cancelar, então não se aplica a lição 6.10 sobre o SQS consumer;
   * isto é só evitar que o shutdown espere até `POLL_INTERVAL_MS` inteiro
   * por nada).
   */
  private async interruptibleSleep(totalMs: number): Promise<void> {
    let waited = 0;
    while (waited < totalMs && !this.stopped) {
      const step = Math.min(SLEEP_STEP_MS, totalMs - waited);
      await sleep(step);
      waited += step;
    }
  }

  private async runOnce(): Promise<void> {
    const now = new Date();
    const olderThan = new Date(now.getTime() - RETRY_BACKOFF_MS);

    const processedCount = await this.em.transactional(
      async (trxEm) => {
        // `FOR UPDATE SKIP LOCKED` — múltiplas réplicas deste worker dividem
        // o trabalho pendente sem duplicar nem se bloquear (seção 7.1 +
        // seção 8). A tentativa de resolução acontece DENTRO desta mesma
        // transação, não numa nova: ver o comentário em
        // `ProcessWagerTransactionUseCase.retryPendingReference()`.
        const pendingTransactions = await this.wagerTransactionRepository.claimDuePendingReferences(
          trxEm,
          BATCH_SIZE,
          olderThan,
        );

        for (const transaction of pendingTransactions) {
          const wallet = await this.walletRepository.findByIdForUpdate(trxEm, transaction.walletId);
          if (!wallet) {
            // Não deveria acontecer — `wallet_id` é FK NOT NULL. Se acontecer,
            // é um bug real; pula esta transação em vez de derrubar o lote
            // inteiro (as outras linhas reivindicadas continuam válidas).
            this.logger.error(
              { walletId: transaction.walletId, transactionId: transaction.id, providerId: transaction.providerId },
              'Invariant violation: wallet not found while reprocessing pending reference',
            );
            continue;
          }

          const expired = now.getTime() - transaction.createdAt.getTime() > REFERENCE_TTL_MS;
          const eventContext: EventContext = { correlationId: transaction.id };
          const logContext = {
            correlationId: transaction.id,
            transactionId: transaction.id,
            walletId: transaction.walletId,
            providerId: transaction.providerId,
          };

          this.metrics.incrementRetry('pending_reference_reprocessor');
          const result = await this.processWagerTransactionUseCase.retryPendingReference(
            trxEm,
            wallet,
            transaction,
            eventContext,
            { expired },
          );

          // Igual ao `logOutcome` de `ProcessWagerTransactionUseCase.execute()`:
          // só os desfechos que mudam de estado valem uma linha própria.
          // `pendingReference` de novo (referência ainda não apareceu)
          // não é notícia — é só mais uma tentativa que vai se repetir no
          // próximo ciclo, sem sinal novo para quem lê o log.
          if (result.outcome === 'rejected') {
            this.logger.warn({ ...logContext, failureCode: result.failureCode }, 'Pending-reference retry rejected');
          } else if (result.outcome === 'processed') {
            this.logger.log(logContext, 'Pending-reference retry resolved and processed');
          } else if (result.outcome === 'failed') {
            // Erro inesperado (não regra de negócio) durante o retry — já
            // persistido como FAILED por `resolveAndApply()`; aqui é só o
            // sinal de que ESTE ciclo do worker encontrou isso, pro operador
            // não precisar caçar entre milhares de linhas de "Reprocessed N".
            this.logger.error({ ...logContext, failureCode: result.failureCode }, 'Pending-reference retry failed unexpectedly');
          }
        }

        return pendingTransactions.length;
      },
      { clear: true },
    );

    if (processedCount > 0) {
      this.logger.log(`Reprocessed ${processedCount} pending-reference transaction(s)`);
    }
  }
}
