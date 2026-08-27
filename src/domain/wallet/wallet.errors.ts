import { BusinessRuleViolationError, InvariantViolationError } from '../shared/domain-error';

/**
 * Saldo insuficiente para um débito (BET). Business rule violation, não
 * invariante — é uma rejeição de negócio esperada e frequente, não um bug.
 */
export class InsufficientBalanceError extends BusinessRuleViolationError {
  readonly code = 'WALLET.INSUFFICIENT_BALANCE';

  constructor() {
    super('Wallet does not have sufficient balance for this debit');
  }
}

export class WalletCurrencyMismatchError extends BusinessRuleViolationError {
  readonly code = 'WALLET.CURRENCY_MISMATCH';

  constructor(walletCurrency: string, operationCurrency: string) {
    super(
      `Operation currency "${operationCurrency}" does not match wallet currency "${walletCurrency}"`,
    );
  }
}

/**
 * Erro de programação, não de negócio: alguém tentou debitar/creditar um valor
 * zero ou negativo diretamente na wallet. A direção (débito ou crédito) já foi
 * decidida ANTES de chegar aqui — por `WagerTransaction.ledgerDirectionFor()`,
 * que escolhe entre chamar `wallet.debit()` ou `wallet.credit()` (nunca uma
 * magnitude negativa) — a Wallet nunca deveria receber um valor inválido.
 */
export class InvalidWalletOperationAmountError extends InvariantViolationError {
  readonly code = 'WALLET.INVALID_OPERATION_AMOUNT';

  constructor() {
    super('Wallet debit/credit operations require a strictly positive amount');
  }
}
