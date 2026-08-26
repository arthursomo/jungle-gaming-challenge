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

/**
 * Uma reversão (REFUND/ROLLBACK) que produziria saldo negativo. Deliberadamente
 * um código DIFERENTE de InsufficientBalanceError (seção 7, regra 9): saldo
 * insuficiente numa aposta nova é "o jogador não tem dinheiro"; saldo
 * insuficiente numa reversão é "o saldo já mudou desde a operação original" —
 * são situações operacionalmente diferentes para quem decide o que fazer a
 * seguir.
 */
export class ReversalWouldCauseNegativeBalanceError extends BusinessRuleViolationError {
  readonly code = 'WALLET.REVERSAL_WOULD_CAUSE_NEGATIVE_BALANCE';

  constructor() {
    super('Applying this reversal would cause the wallet balance to go negative');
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
 * zero ou negativo diretamente na wallet. As regras de sinal (negate() para
 * ROLLBACK, etc.) são resolvidas ANTES de chegar aqui, na camada de aplicação
 * que decide a direção — a Wallet nunca deveria receber uma magnitude inválida.
 */
export class InvalidWalletOperationAmountError extends InvariantViolationError {
  readonly code = 'WALLET.INVALID_OPERATION_AMOUNT';

  constructor() {
    super('Wallet debit/credit operations require a strictly positive amount');
  }
}
