import { Inject, Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { EntityManager, RequestContext, UniqueConstraintViolationException } from '@mikro-orm/postgresql';
import {
  DeleteMessageCommand,
  Message,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import { Money } from '../../domain/money/money';
import { DomainError } from '../../domain/shared/domain-error';
import { InboxMessage } from '../../domain/messaging/inbox-message';
import { computeCanonicalPayloadHash } from '../../domain/wager-transaction/payload-hash';
import { INBOX_MESSAGE_REPOSITORY } from '../../application/ports/inbox-message-repository.port';
import type { InboxMessageRepositoryPort } from '../../application/ports/inbox-message-repository.port';
import {
  ProcessWagerTransactionCommand,
  ProcessWagerTransactionUseCase,
} from '../../application/use-cases/process-wager-transaction.use-case';
import { SQS_CLIENT } from './sqs-client.provider';
import { MetricsService } from '../observability/metrics.service';
import {
  MalformedWagerTransactionMessageError,
  parseWagerTransactionRequestedEnvelope,
  WagerTransactionRequestedEnvelope,
} from './wager-transaction-requested.envelope';

const CONSUMER_NAME = 'wager-transactions-consumer';

/**
 * `WaitTimeSeconds` (long polling) É o backoff entre lotes vazios — não
 * precisamos de um `sleep` manual quando não há mensagens: o próprio
 * `ReceiveMessageCommand` já bloqueia até esse tanto esperando algo chegar
 * antes de devolver uma lista vazia. 5s (não os 20s máximos permitidos pelo
 * SQS) é uma escolha deliberada — ver o comentário em `onApplicationShutdown()`
 * sobre por que não cancelamos um poll em andamento via `AbortController`:
 * sem cancelamento, este valor É o teto de quanto tempo um shutdown pode
 * ficar esperando um poll vazio terminar.
 */
const RECEIVE_WAIT_TIME_SECONDS = 5;
const RECEIVE_MAX_MESSAGES = 10;
const VISIBILITY_TIMEOUT_SECONDS = 30;
const POLL_ERROR_BACKOFF_MS = 5_000;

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
 * Campos de correlação exigidos pela seção 12 (`messageId`, `walletId`,
 * `providerId`, `correlationId`) — extraídos uma vez por envelope e passados
 * como primeiro argumento (objeto) para o logger, nunca o payload inteiro
 * (`envelope.data` inclui `money`, que não deve ir para os logs). `messageId`
 * dobra como `correlationId` aqui pelo mesmo motivo já documentado em
 * `toProcessWagerTransactionCommand()`: é o id de negócio que amarra esta
 * entrega ao restante do fluxo, sem depender do `MessageId` de transporte do
 * SQS.
 */
function logContext(envelope: WagerTransactionRequestedEnvelope): Record<string, string> {
  return {
    correlationId: envelope.messageId,
    messageId: envelope.messageId,
    walletId: envelope.data.walletId,
    providerId: envelope.data.providerId,
  };
}

function toProcessWagerTransactionCommand(envelope: WagerTransactionRequestedEnvelope): ProcessWagerTransactionCommand {
  const { data } = envelope;
  return {
    providerId: data.providerId,
    externalTransactionId: data.externalTransactionId,
    idempotencyKey: data.idempotencyKey,
    playerId: data.playerId,
    walletId: data.walletId,
    roundId: data.roundId,
    gameId: data.gameId,
    kind: data.kind,
    money: Money.from(data.money),
    referenceExternalTransactionId: data.referenceExternalTransactionId,
    // O messageId de negócio (não o MessageId de transporte do SQS) amarra
    // logs/eventos a esta entrega específica — mesmo papel que o
    // correlationId cumpre na entrada HTTP.
    correlationId: envelope.messageId,
  };
}

/**
 * Consumer de `wager-transactions.fifo` (seção 10). Reusa o MESMO
 * `ProcessWagerTransactionUseCase` da entrada HTTP (exigência explícita da
 * seção 10) — nenhuma lógica de negócio vive aqui, só orquestração de
 * mensageria: parse, dedup por inbox, classificação de erro, ack/DLQ.
 *
 * Uma única goroutine de polling por instância do processo — a
 * paralelização real vem de rodar 3+ réplicas da aplicação (seção 8), não de
 * múltiplas threads de consumo dentro do mesmo processo. Mensagens de um
 * mesmo lote são processadas SEQUENCIALMENTE (não `Promise.allSettled` em
 * paralelo): a fila é FIFO de propósito, e processar um lote em paralelo
 * poderia violar a ordem pretendida entre mensagens do mesmo grupo (ex.:
 * um REFUND sendo tentado antes do BET que ele referencia só por causa do
 * agendamento de promises, quando a fila já garantiu a ordem certa).
 */
@Injectable()
export class WagerTransactionsConsumer implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(WagerTransactionsConsumer.name);
  private stopped = false;
  private pollingLoop: Promise<void> = Promise.resolve();

  constructor(
    @Inject(SQS_CLIENT) private readonly sqs: SQSClient,
    private readonly processWagerTransactionUseCase: ProcessWagerTransactionUseCase,
    @Inject(INBOX_MESSAGE_REPOSITORY) private readonly inboxRepository: InboxMessageRepositoryPort,
    private readonly em: EntityManager,
    private readonly metrics: MetricsService,
  ) {}

  onApplicationBootstrap(): void {
    this.pollingLoop = this.runPollingLoop().catch((error) => {
      this.logger.error('Wager transactions consumer polling loop crashed', error instanceof Error ? error.stack : String(error));
    });
  }

  /**
   * `OnApplicationShutdown` só dispara se `app.enableShutdownHooks()` for
   * chamado em `main.ts` — sem isso, o Nest nunca escuta SIGTERM/SIGINT para
   * repassar aos providers. "Concluir mensagens em andamento" (seção 10): só
   * paramos de pegar LOTES NOVOS (`this.stopped = true`) e esperamos o lote
   * atual terminar de processar — não devolvemos a visibilidade das
   * mensagens em andamento à força, porque terminar o processamento é mais
   * simples e, graças à idempotência por idempotencyKey, tão seguro quanto.
   *
   * Tentei inicialmente cancelar um `ReceiveMessageCommand` em andamento via
   * `AbortController`/`abortSignal` para não esperar o long poll vazio
   * terminar sozinho — descartado depois de reproduzir, com um teste real
   * (`wager-transactions.consumer.spec.ts`), um bug de baixo nível na
   * interação SDK-da-AWS/Node: uma vez abortado, o socket HTTP fica num
   * estado que faz QUALQUER request seguinte no mesmo processo (mesmo com
   * `SQSClient.destroy()` chamado depois) parar de receber respostas, sem
   * erro nenhum. Em vez de perseguir esse bug, `RECEIVE_WAIT_TIME_SECONDS`
   * foi reduzido para 5s — o shutdown, no pior caso, espera no máximo esse
   * tanto por um poll vazio em andamento antes de checar `this.stopped` de
   * novo, o que cabe folgado em qualquer grace period típico de
   * orquestrador (Kubernetes usa 30s por padrão).
   */
  async onApplicationShutdown(signal?: string): Promise<void> {
    this.logger.log(`Stopping wager transactions consumer (signal=${signal ?? 'n/a'})`);
    this.stopped = true;
    await this.pollingLoop;
  }

  private async runPollingLoop(): Promise<void> {
    const queueUrl = requireEnv('SQS_WAGER_TRANSACTIONS_QUEUE_URL');

    while (!this.stopped) {
      let messages: Message[];
      try {
        const response = await this.sqs.send(
          new ReceiveMessageCommand({
            QueueUrl: queueUrl,
            MaxNumberOfMessages: RECEIVE_MAX_MESSAGES,
            WaitTimeSeconds: RECEIVE_WAIT_TIME_SECONDS,
            VisibilityTimeout: VISIBILITY_TIMEOUT_SECONDS,
          }),
        );
        messages = response.Messages ?? [];
      } catch (error) {
        if (this.stopped) {
          break;
        }
        this.logger.error('Failed to poll SQS — backing off', error instanceof Error ? error.stack : String(error));
        await sleep(POLL_ERROR_BACKOFF_MS);
        continue;
      }

      for (const message of messages) {
        // Fora do ciclo de requisição HTTP não existe o middleware de
        // `RequestContext` que `MikroOrmModule.forRoot()` registra
        // automaticamente (`persistence.module.ts`) — sem ele, a
        // `EntityManager` injetada (a instância global/raiz) recusa
        // qualquer operação com `ValidationError: Using global EntityManager
        // instance methods... is disallowed` (descoberto rodando o consumer
        // de verdade contra o LocalStack, não em teste unitário). Cada
        // mensagem processada abre seu próprio `RequestContext.create()`,
        // equivalente ao que o middleware faz por requisição HTTP.
        await RequestContext.create(this.em, () => this.handleMessage(message, queueUrl));
      }
    }
  }

  private async handleMessage(message: Message, queueUrl: string): Promise<void> {
    const receiptHandle = message.ReceiptHandle;
    if (!receiptHandle || message.Body === undefined) {
      // Sem ReceiptHandle não há como sequer confirmar (ack) ou mover pra
      // DLQ — só registrar e deixar o VisibilityTimeout expirar sozinho.
      this.logger.error('Received an SQS message without ReceiptHandle/Body — skipping');
      return;
    }

    let envelope: WagerTransactionRequestedEnvelope;
    try {
      envelope = parseWagerTransactionRequestedEnvelope(message.Body);
    } catch (error) {
      this.logger.error(
        `Malformed message body — routing directly to DLQ instead of retrying: ${error instanceof Error ? error.message : String(error)}`,
      );
      await this.moveToDlq(message.Body, queueUrl, receiptHandle);
      return;
    }

    try {
      await this.processEnvelope(envelope);
      await this.ack(queueUrl, receiptHandle);
    } catch (error) {
      if (this.isPermanentFailure(error)) {
        this.logger.error(logContext(envelope), `Permanent failure processing message — routing to DLQ: ${this.describeError(error)}`);
        await this.moveToDlq(message.Body, queueUrl, receiptHandle);
      } else {
        // Transitório: NÃO fazemos ack. O VisibilityTimeout expira, o SQS
        // reentrega, e o RedrivePolicy da fila (maxReceiveCount=5, script de
        // init do LocalStack) manda pra DLQ sozinho se continuar falhando —
        // não reimplementamos contagem de tentativas nem backoff aqui, o
        // próprio SQS já resolve isso.
        this.logger.warn(logContext(envelope), `Transient failure processing message — leaving for redelivery: ${this.describeError(error)}`);
      }
    }
  }

  private async processEnvelope(envelope: WagerTransactionRequestedEnvelope): Promise<void> {
    const existingInboxMessage = await this.inboxRepository.findByConsumerAndMessageId(
      CONSUMER_NAME,
      envelope.messageId,
    );

    if (existingInboxMessage?.isProcessed()) {
      // Redelivery de uma mensagem que já concluiu da última vez — não
      // reprocessa (nem precisaria: o idempotencyKey da WagerTransaction já
      // tornaria isso seguro, mas o inbox evita até a leitura/tentativa de
      // escrita à toa no caminho de negócio).
      this.metrics.incrementDuplicate('inbox');
      this.logger.log(logContext(envelope), "Message already processed — skipping and ack'ing redelivery");
      return;
    }

    // Sem registro de inbox, OU um registro existente ainda não marcado como
    // processado (uma tentativa anterior morreu entre processar e marcar) —
    // nos dois casos, (re)processamos: o use case é idempotente pelo próprio
    // idempotencyKey do payload, então repetir isso é seguro.
    await this.processWagerTransactionUseCase.execute(toProcessWagerTransactionCommand(envelope));

    // Bookkeeping do inbox numa transação PRÓPRIA, separada da transação do
    // use case (que já commitou o efeito de negócio acima) — de propósito:
    // o use case não expõe sua fronteira transacional para fora de si mesmo
    // (ele é atômico e autocontido por design), então não há como fazer os
    // dois na mesma transação SQL sem violar esse encapsulamento. A garantia
    // real de "não duplica efeito" continua sendo o idempotencyKey; isto
    // aqui é só o registro de "esta entrega específica foi tratada".
    try {
      await this.em.transactional(
        async (trxEm) => {
          const inboxMessage =
            existingInboxMessage ??
            InboxMessage.receive({
              messageId: envelope.messageId,
              consumerName: CONSUMER_NAME,
              payloadHash: computeCanonicalPayloadHash(envelope.data),
            });
          if (!inboxMessage.isProcessed()) {
            inboxMessage.markProcessed();
          }
          await this.inboxRepository.save(trxEm, inboxMessage);
        },
        { clear: true },
      );
    } catch (error) {
      if (!(error instanceof UniqueConstraintViolationException)) {
        throw error;
      }
      this.metrics.incrementLockConflict('inbox');
      // Duas réplicas receberam a mesma mensagem quase ao mesmo tempo (raro,
      // mas o SQS é at-least-once de propósito — seção 3): a OUTRA já
      // inseriu a linha de inbox para este (consumerName, messageId) entre
      // nosso `findByConsumerAndMessageId` e este INSERT. O efeito de
      // negócio já está seguro de qualquer forma (resolvido pelo
      // idempotencyKey dentro do use case); não é um erro de verdade, só a
      // corrida esperada — segue para o ack normalmente.
      this.logger.log(
        logContext(envelope),
        'Inbox row was already inserted by another instance — treating as success',
      );
    }
  }

  /**
   * `DomainError` (qualquer uma das 3 categorias — seção 4) escapando de
   * `execute()` significa payload estruturalmente inválido, violação de
   * regra que o use case deveria ter convertido num resultado (nunca
   * deveria escapar como exceção) ou um bug de invariante — nenhum dos três
   * se corrige sozinho com um retry. Qualquer OUTRA coisa (timeout de rede,
   * conexão derrubada, erro do driver do Postgres que não seja a
   * `UniqueConstraintViolationException` — essa já é tratada dentro do
   * próprio use case) é tratada como transitória.
   */
  private isPermanentFailure(error: unknown): boolean {
    return error instanceof DomainError || error instanceof MalformedWagerTransactionMessageError;
  }

  private describeError(error: unknown): string {
    return error instanceof Error ? (error.stack ?? error.message) : String(error);
  }

  private async ack(queueUrl: string, receiptHandle: string): Promise<void> {
    await this.sqs.send(new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: receiptHandle }));
  }

  private async moveToDlq(body: string, sourceQueueUrl: string, receiptHandle: string): Promise<void> {
    this.metrics.incrementDlqMessage();
    const dlqUrl = requireEnv('SQS_WAGER_TRANSACTIONS_DLQ_URL');
    await this.sqs.send(
      new SendMessageCommand({
        QueueUrl: dlqUrl,
        MessageBody: body,
        // Fila FIFO exige MessageGroupId — um valor fixo é suficiente aqui:
        // a DLQ é só um destino de retenção para inspeção manual, não algo
        // que precise preservar a ordem original entre grupos.
        MessageGroupId: 'wager-transactions-dlq',
      }),
    );
    await this.sqs.send(new DeleteMessageCommand({ QueueUrl: sourceQueueUrl, ReceiptHandle: receiptHandle }));
  }
}

