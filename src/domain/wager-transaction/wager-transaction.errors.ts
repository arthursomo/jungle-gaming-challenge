import { DomainValidationError, InvariantViolationError } from '../shared/domain-error';
import { WagerTransactionKind } from './wager-transaction-enums';

export class MissingReferenceError extends DomainValidationError {
  readonly code = 'WAGER_TRANSACTION.MISSING_REFERENCE';

  constructor(kind: WagerTransactionKind) {
    super(`Kind "${kind}" requires referenceExternalTransactionId`);
  }
}

export class UnexpectedReferenceError extends DomainValidationError {
  readonly code = 'WAGER_TRANSACTION.UNEXPECTED_REFERENCE';

  constructor(kind: WagerTransactionKind) {
    super(`Kind "${kind}" does not accept a referenceExternalTransactionId`);
  }
}

/**
 * OPENING só pode nascer via `WagerTransaction.createOpening()` (chamado
 * internamente ao abrir uma wallet), nunca via `create()` — o método usado
 * pelos controllers HTTP e pelo consumer SQS. Ilegal-por-construção em vez de
 * "validação que alguém pode esquecer de chamar".
 */
export class OpeningKindNotAllowedExternallyError extends DomainValidationError {
  readonly code = 'WAGER_TRANSACTION.OPENING_KIND_NOT_ALLOWED_EXTERNALLY';

  constructor() {
    super('OPENING is an internal kind and cannot be submitted via API or queue');
  }
}

/**
 * Tentativa de transicionar uma WagerTransaction que já está em estado
 * terminal (PROCESSED, REJECTED, FAILED). Isso é sempre um bug no use case
 * que chama — o próprio design do sistema (dedup por inbox/idempotency key)
 * deveria impedir que a mesma transação seja processada duas vezes a ponto de
 * tentar uma segunda transição.
 */
export class InvalidTransactionStateError extends InvariantViolationError {
  readonly code = 'WAGER_TRANSACTION.INVALID_STATE_TRANSITION';

  constructor(currentStatus: string, attemptedTransition: string) {
    super(
      `Cannot apply transition "${attemptedTransition}" to a transaction in terminal status "${currentStatus}"`,
    );
  }
}

/**
 * ledgerDirectionFor() foi chamado para um kind que não move saldo (LOSS).
 * Chamar isso é sempre erro de quem orquestra o use case, não algo que o
 * provedor externo possa desencadear.
 */
export class LedgerDirectionNotApplicableError extends InvariantViolationError {
  readonly code = 'WAGER_TRANSACTION.LEDGER_DIRECTION_NOT_APPLICABLE';

  constructor(kind: WagerTransactionKind) {
    super(`Kind "${kind}" does not affect balance and has no ledger direction`);
  }
}

export class MissingReferenceForRollbackDirectionError extends InvariantViolationError {
  readonly code = 'WAGER_TRANSACTION.MISSING_REFERENCE_FOR_ROLLBACK_DIRECTION';

  constructor() {
    super('Computing the ledger direction of a ROLLBACK requires the resolved reference transaction');
  }
}
