import { InboxMessageAlreadyProcessedError } from './messaging.errors';

export interface ReceiveInboxProps {
  messageId: string;
  consumerName: string;
  payloadHash: string;
  receivedAt?: Date;
}

export interface InboxMessageState {
  messageId: string;
  consumerName: string;
  payloadHash: string;
  receivedAt: Date;
  processedAt?: Date | undefined;
}

/**
 * Registro de dedup para mensagens consumidas de fila. A chave de dedup é o
 * PAR `(consumerName, messageId)` — não só `messageId` — porque o mesmo
 * `messageId` do SQS pode, em tese, ser relevante para mais de um consumidor
 * lógico dentro do processo (hoje só temos um consumer de
 * `wager-transactions.fifo`, mas modelar a chave composta desde já evita uma
 * migration dolorosa se um segundo consumer aparecer).
 *
 * A garantia real de "não processar duas vezes" NÃO vem desta classe — vem
 * de uma constraint UNIQUE em `(consumer_name, message_id)` no Postgres (seção
 * 5, restrição 2: nada de cache em memória como garantia de idempotência).
 * Esta classe é o objeto de domínio que representa uma linha dessa tabela;
 * quem insere e trata a violação de unicidade é o repositório/use case.
 */
export class InboxMessage {
  private constructor(
    public readonly messageId: string,
    public readonly consumerName: string,
    public readonly payloadHash: string,
    public readonly receivedAt: Date,
    private _processedAt?: Date | undefined,
  ) {}

  static receive(props: ReceiveInboxProps): InboxMessage {
    return new InboxMessage(
      props.messageId,
      props.consumerName,
      props.payloadHash,
      props.receivedAt ?? new Date(),
    );
  }

  static rehydrate(state: InboxMessageState): InboxMessage {
    return new InboxMessage(
      state.messageId,
      state.consumerName,
      state.payloadHash,
      state.receivedAt,
      state.processedAt,
    );
  }

  get processedAt(): Date | undefined {
    return this._processedAt;
  }

  isProcessed(): boolean {
    return this._processedAt !== undefined;
  }

  markProcessed(at: Date = new Date()): void {
    if (this.isProcessed()) {
      throw new InboxMessageAlreadyProcessedError();
    }
    this._processedAt = at;
  }
}
