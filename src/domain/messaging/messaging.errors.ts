import { InvariantViolationError } from '../shared/domain-error';

/**
 * markProcessed() chamado numa InboxMessage já processada. Isso é sempre bug
 * de quem orquestra: o padrão correto é checar `isProcessed()` (ou a
 * constraint unique de (consumerName, messageId) no banco) ANTES de
 * reprocessar — nunca marcar como processada duas vezes.
 */
export class InboxMessageAlreadyProcessedError extends InvariantViolationError {
  readonly code = 'INBOX.ALREADY_PROCESSED';

  constructor() {
    super('Inbox message has already been processed');
  }
}

export class OutboxMessageAlreadyPublishedError extends InvariantViolationError {
  readonly code = 'OUTBOX.ALREADY_PUBLISHED';

  constructor() {
    super('Outbox message has already been published');
  }
}

/**
 * Uma fábrica de evento (`XxxEvent.from(...)`) foi chamada com um agregado
 * num estado que não sustenta os dados exigidos pelo evento — ex.:
 * `WagerTransactionRejected.from()` chamado numa transação sem
 * `failureCode`. Isso só acontece se o use case construir o evento fora de
 * ordem (antes de aplicar a transição de estado correspondente).
 */
export class EventDataInvariantError extends InvariantViolationError {
  readonly code = 'EVENT.DATA_INVARIANT_VIOLATION';

  constructor(message: string) {
    super(message);
  }
}
