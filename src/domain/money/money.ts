import { Decimal as DecimalJs } from 'decimal.js';
import {
  CurrencyMismatchError,
  InvalidCurrencyError,
  InvalidMoneyAmountError,
  NegativeAmountNotAllowedError,
} from './money.errors';

/**
 * Clonamos o construtor Decimal em vez de usar o `Decimal` global do pacote.
 * Motivo: `decimal.js` exporta um objeto de configuração *mutável e global*
 * (Decimal.set(...) afeta todo mundo que importa o pacote no processo). Se
 * qualquer outra parte da aplicação — ou uma lib de terceiros — mudar essa
 * configuração global, o comportamento de arredondamento do dinheiro muda
 * silenciosamente em produção. Clonando, o domínio financeiro tem sua própria
 * configuração isolada, imune ao que o resto do processo fizer com decimal.js.
 */
const Decimal = DecimalJs.clone({
  precision: 28,
  // ROUND_DOWN nunca é de fato exercitado no caminho normal (a regex abaixo,
  // em from(), rejeita entradas com mais de 2 casas em vez de arredondar),
  // mas fixamos explicitamente para que qualquer operação futura que
  // dependa de arredondamento tenha um modo determinístico e auditável por
  // padrão, em vez de herdar o default do decimal.js (ROUND_HALF_UP, que
  // "inventa" centavos).
  rounding: DecimalJs.ROUND_DOWN,
});

const MONEY_SCALE = 2;

// Sinal de menos opcional + dígitos + ponto + 2 casas. Isso, sozinho, já
// rejeita por construção: NaN, Infinity, notação científica (1e10), string
// vazia, sinal de mais, mais de 2 casas decimais e qualquer whitespace
// disfarçado. Preferimos uma regex estrita de entrada a "parsear e depois
// validar", porque delegar o parsing para o Decimal antes de validar o
// formato abriria a porta para tudo que o decimal.js aceita (incluindo
// notação científica).
//
// O sinal de menos É aceito no formato aqui de propósito, mesmo `from()`
// rejeitando negativos: assim "-25,005" cai no erro específico de formato
// inválido (mais de 2 casas), enquanto "-25.00" — formato válido, valor
// negativo — cai no erro específico de negativo não permitido, em vez de os
// dois colapsarem na mesma mensagem genérica de "formato inválido".
const DECIMAL_STRING_PATTERN = /^-?\d+\.\d{2}$/;

// ISO-4217 é sempre 3 letras maiúsculas (BRL, USD, EUR...). Não validamos
// contra a lista real de códigos ISO-4217 (isso é dado de referência externo,
// não regra de domínio) — só o formato.
const CURRENCY_CODE_PATTERN = /^[A-Z]{3}$/;

export interface MoneyProps {
  amount: string;
  currency: string;
}

/**
 * Value object monetário. Imutável — toda operação devolve uma nova instância.
 *
 * Decisão central de correção financeira: o valor interno nunca é `number`.
 * Usamos decimal.js (BigDecimal-like) para eliminar erro de ponto flutuante
 * binário (0.1 + 0.2 !== 0.3 em IEEE-754). Isso é o requisito inviolável #1
 * do desafio, não um detalhe de implementação.
 */
export class Money {
  private constructor(
    private readonly value: DecimalJs,
    public readonly currency: string,
  ) {}

  /**
   * Boundary de contrato: parseia um MoneyProps vindo de fora (HTTP, mensagem
   * SQS, linha do banco). Aqui — e só aqui — entradas negativas são rejeitadas,
   * porque contratos de entrada representam "quanto uma operação vale", e
   * apostas/créditos negativos não fazem sentido de negócio. Resultados
   * *internos* de aritmética (ver `subtract`/`negate`) não passam por este
   * método e podem ser negativos — é assim que representamos, por exemplo,
   * a magnitude invertida de um ROLLBACK antes de aplicá-la.
   */
  static from(props: MoneyProps): Money {
    const { amount, currency } = props;

    if (!CURRENCY_CODE_PATTERN.test(currency)) {
      throw new InvalidCurrencyError(currency);
    }

    if (typeof amount !== 'string' || !DECIMAL_STRING_PATTERN.test(amount)) {
      throw new InvalidMoneyAmountError(
        amount,
        'expected a decimal string with exactly 2 decimal places, e.g. "25.00"',
      );
    }

    const value = new Decimal(amount);

    if (value.isNegative()) {
      throw new NegativeAmountNotAllowedError();
    }

    return new Money(value, currency);
  }

  static zero(currency: string): Money {
    if (!CURRENCY_CODE_PATTERN.test(currency)) {
      throw new InvalidCurrencyError(currency);
    }
    return new Money(new Decimal(0), currency);
  }

  /**
   * Reconstrução direta a partir de valor+moeda já confiáveis (linha do banco,
   * já validada na escrita). Não repassa pela regex de string — evita
   * reformatar/reparsear em todo `SELECT`, e permite reidratar valores
   * internos negativos (ex.: uma coluna auxiliar de "delta" em auditoria).
   * Uso interno da camada de persistência, não do domínio de fora.
   */
  static fromDecimal(value: DecimalJs | number | string, currency: string): Money {
    if (!CURRENCY_CODE_PATTERN.test(currency)) {
      throw new InvalidCurrencyError(currency);
    }
    return new Money(new Decimal(value).toDecimalPlaces(MONEY_SCALE), currency);
  }

  private assertSameCurrency(other: Money): void {
    if (this.currency !== other.currency) {
      throw new CurrencyMismatchError(this.currency, other.currency);
    }
  }

  add(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.value.plus(other.value), this.currency);
  }

  subtract(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.value.minus(other.value), this.currency);
  }

  /** Inverte o sinal. Base para ROLLBACK: "aplicar o oposto do que a referência fez". */
  negate(): Money {
    return new Money(this.value.negated(), this.currency);
  }

  isZero(): boolean {
    return this.value.isZero();
  }

  isPositive(): boolean {
    // Deliberadamente estrito (> 0, não >= 0) — zero não é "positivo" aqui.
    return this.value.isPositive() && !this.value.isZero();
  }

  isNegative(): boolean {
    return this.value.isNegative() && !this.value.isZero();
  }

  isLessThan(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.value.lessThan(other.value);
  }

  equals(other: Money): boolean {
    return this.currency === other.currency && this.value.equals(other.value);
  }

  toJSON(): MoneyProps {
    return {
      amount: this.value.toFixed(MONEY_SCALE),
      currency: this.currency,
    };
  }

  toString(): string {
    return `${this.value.toFixed(MONEY_SCALE)} ${this.currency}`;
  }
}
