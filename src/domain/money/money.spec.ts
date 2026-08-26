import { describe, expect, it } from 'bun:test';
import { Money } from './money';
import {
  CurrencyMismatchError,
  InvalidCurrencyError,
  InvalidMoneyAmountError,
  NegativeAmountNotAllowedError,
} from './money.errors';

describe('Money', () => {
  describe('from() — boundary de contrato', () => {
    it('aceita um decimal string válido com 2 casas', () => {
      const money = Money.from({ amount: '25.00', currency: 'BRL' });
      expect(money.toJSON()).toEqual({ amount: '25.00', currency: 'BRL' });
    });

    it('rejeita mais de 2 casas decimais em vez de arredondar', () => {
      // Deliberado: silenciosamente arredondar "25.005" esconderia perda de
      // precisão do chamador. Preferimos falhar alto a inventar centavos.
      expect(() => Money.from({ amount: '25.005', currency: 'BRL' })).toThrow(
        InvalidMoneyAmountError,
      );
    });

    it('rejeita menos de 2 casas decimais (sem normalização implícita)', () => {
      expect(() => Money.from({ amount: '25.5', currency: 'BRL' })).toThrow(
        InvalidMoneyAmountError,
      );
    });

    it('rejeita string sem parte decimal', () => {
      expect(() => Money.from({ amount: '25', currency: 'BRL' })).toThrow(
        InvalidMoneyAmountError,
      );
    });

    it('rejeita NaN', () => {
      expect(() => Money.from({ amount: 'NaN', currency: 'BRL' })).toThrow(
        InvalidMoneyAmountError,
      );
    });

    it('rejeita Infinity', () => {
      expect(() => Money.from({ amount: 'Infinity', currency: 'BRL' })).toThrow(
        InvalidMoneyAmountError,
      );
    });

    it('rejeita notação científica', () => {
      expect(() => Money.from({ amount: '2.5e1', currency: 'BRL' })).toThrow(
        InvalidMoneyAmountError,
      );
    });

    it('rejeita string vazia', () => {
      expect(() => Money.from({ amount: '', currency: 'BRL' })).toThrow(
        InvalidMoneyAmountError,
      );
    });

    it('rejeita valores negativos em contratos de entrada', () => {
      expect(() => Money.from({ amount: '-25.00', currency: 'BRL' })).toThrow(
        NegativeAmountNotAllowedError,
      );
    });

    it('aceita zero explícito', () => {
      const money = Money.from({ amount: '0.00', currency: 'BRL' });
      expect(money.isZero()).toBe(true);
    });

    it('rejeita código de moeda fora do padrão ISO-4217 (3 letras maiúsculas)', () => {
      expect(() => Money.from({ amount: '25.00', currency: 'brl' })).toThrow(
        InvalidCurrencyError,
      );
      expect(() => Money.from({ amount: '25.00', currency: 'BRLX' })).toThrow(
        InvalidCurrencyError,
      );
    });
  });

  describe('zero()', () => {
    it('cria valor zero na moeda informada', () => {
      const money = Money.zero('BRL');
      expect(money.isZero()).toBe(true);
      expect(money.currency).toBe('BRL');
    });
  });

  describe('aritmética', () => {
    it('add() soma valores da mesma moeda sem erro de ponto flutuante', () => {
      // Caso clássico que quebra com IEEE-754: 0.1 + 0.2 !== 0.3 em binário.
      const a = Money.from({ amount: '0.10', currency: 'BRL' });
      const b = Money.from({ amount: '0.20', currency: 'BRL' });
      expect(a.add(b).toJSON().amount).toBe('0.30');
    });

    it('subtract() calcula a diferença exata', () => {
      const a = Money.from({ amount: '100.00', currency: 'BRL' });
      const b = Money.from({ amount: '80.00', currency: 'BRL' });
      expect(a.subtract(b).toJSON().amount).toBe('20.00');
    });

    it('subtract() pode produzir um valor negativo internamente', () => {
      // Diferente de Money.from(), operações aritméticas não rejeitam negativo —
      // é assim que a reconciliação (seção 9) reporta uma divergência com sinal.
      const a = Money.from({ amount: '80.00', currency: 'BRL' });
      const b = Money.from({ amount: '100.00', currency: 'BRL' });
      const result = a.subtract(b);
      expect(result.isNegative()).toBe(true);
      expect(result.toJSON().amount).toBe('-20.00');
    });

    it('negate() inverte o sinal — base da semântica de ROLLBACK', () => {
      const credit = Money.from({ amount: '25.00', currency: 'BRL' });
      const inverted = credit.negate();
      expect(inverted.toJSON().amount).toBe('-25.00');
      expect(inverted.negate().equals(credit)).toBe(true);
    });

    it('add()/subtract() entre moedas diferentes lançam CurrencyMismatchError', () => {
      const brl = Money.from({ amount: '10.00', currency: 'BRL' });
      const usd = Money.from({ amount: '10.00', currency: 'USD' });
      expect(() => brl.add(usd)).toThrow(CurrencyMismatchError);
      expect(() => brl.subtract(usd)).toThrow(CurrencyMismatchError);
    });
  });

  describe('comparações', () => {
    it('isLessThan() compara magnitudes corretamente', () => {
      const a = Money.from({ amount: '19.99', currency: 'BRL' });
      const b = Money.from({ amount: '20.00', currency: 'BRL' });
      expect(a.isLessThan(b)).toBe(true);
      expect(b.isLessThan(a)).toBe(false);
    });

    it('equals() exige mesmo valor e mesma moeda', () => {
      const a = Money.from({ amount: '10.00', currency: 'BRL' });
      const b = Money.from({ amount: '10.00', currency: 'BRL' });
      const c = Money.from({ amount: '10.00', currency: 'USD' });
      expect(a.equals(b)).toBe(true);
      expect(a.equals(c)).toBe(false);
    });

    it('isPositive() é estrito: zero não é positivo', () => {
      expect(Money.zero('BRL').isPositive()).toBe(false);
    });

    it('isNegative() é estrito: zero não é negativo', () => {
      expect(Money.zero('BRL').isNegative()).toBe(false);
    });
  });

  describe('imutabilidade', () => {
    it('operações não alteram a instância original', () => {
      const original = Money.from({ amount: '50.00', currency: 'BRL' });
      const ten = Money.from({ amount: '10.00', currency: 'BRL' });
      original.add(ten);
      original.subtract(ten);
      expect(original.toJSON().amount).toBe('50.00');
    });
  });
});
