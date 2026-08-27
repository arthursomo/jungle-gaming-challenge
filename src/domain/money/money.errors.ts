import { DomainValidationError, InvariantViolationError } from '../shared/domain-error';

export class InvalidMoneyAmountError extends DomainValidationError {
  readonly code = 'MONEY.INVALID_AMOUNT';

  constructor(rawAmount: string, reason: string) {
    // O valor bruto entra na mensagem só para debug local — quem loga isso em
    // produção deve tratar como payload potencialmente sensível (ver seção 12,
    // "sem payloads financeiros completos nos logs").
    super(`Invalid money amount "${rawAmount}": ${reason}`);
  }
}

export class InvalidCurrencyError extends DomainValidationError {
  readonly code = 'MONEY.INVALID_CURRENCY';

  constructor(rawCurrency: string) {
    super(`Invalid ISO-4217 currency code: "${rawCurrency}"`);
  }
}

export class NegativeAmountNotAllowedError extends DomainValidationError {
  readonly code = 'MONEY.NEGATIVE_AMOUNT_NOT_ALLOWED';

  constructor() {
    // Só é lançado no boundary de contrato (Money.from). Um resultado interno
    // de `subtract()` pode ser negativo (ex.: para calcular uma diferença em
    // `ReconcileWalletUseCase`) sem passar por essa validação — é legítimo,
    // porque não é um valor de ENTRADA, é o resultado de uma operação.
    super('Negative amounts are not allowed in input contracts');
  }
}

/**
 * Currency mismatch é tratado como violação de invariante, não erro de validação:
 * o valor em si é válido, mas operar Money de moedas diferentes é uma operação
 * que nunca deveria ser tentada por código correto — é a mesma categoria de "bug
 * de chamador" que uma transição de estado inválida.
 */
export class CurrencyMismatchError extends InvariantViolationError {
  readonly code = 'MONEY.CURRENCY_MISMATCH';

  constructor(left: string, right: string) {
    super(`Cannot operate on Money with different currencies: "${left}" vs "${right}"`);
  }
}
