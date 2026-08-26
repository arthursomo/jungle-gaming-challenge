import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'bun:test';
import { LedgerDirection } from '../ledger/wallet-ledger-entry';
import { Money } from '../money/money';
import { Wallet } from './wallet';
import {
  InsufficientBalanceError,
  InvalidWalletOperationAmountError,
  WalletCurrencyMismatchError,
} from './wallet.errors';

const brl = (amount: string) => Money.from({ amount, currency: 'BRL' });

/**
 * Fixture para "uma wallet que já existe com tal saldo", usando rehydrate() —
 * não open(). open() representa especificamente o fluxo de criação (que já
 * tem seu próprio describe() abaixo); usá-lo como atalho genérico de setup
 * misturaria dois comportamentos sendo testados em um teste só, e desde a
 * introdução de openingTransactionId como obrigatório para saldo inicial > 0,
 * open() deixou de ser um construtor de conveniência.
 */
const existingWallet = (balanceAmount: string, version = 1): Wallet =>
  Wallet.rehydrate({
    id: randomUUID(),
    playerId: 'player-1',
    currency: 'BRL',
    balance: brl(balanceAmount),
    version,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
  });

describe('Wallet', () => {
  describe('open()', () => {
    it('cria com saldo zero, versão 1, sem lançamento de abertura', () => {
      const { wallet, openingLedgerEntry } = Wallet.open({
        playerId: 'player-1',
        initialBalance: Money.zero('BRL'),
      });

      expect(wallet.balance.isZero()).toBe(true);
      expect(wallet.version).toBe(1);
      expect(openingLedgerEntry).toBeUndefined();
    });

    it('cria com saldo inicial > 0 em versão 1 (genesis, não incremento)', () => {
      const openingTransactionId = randomUUID();
      const { wallet, openingLedgerEntry } = Wallet.open({
        playerId: 'player-1',
        initialBalance: brl('1000.00'),
        openingTransactionId,
      });

      // O ponto chave: mesmo com saldo inicial positivo, version é 1 — não 2.
      expect(wallet.version).toBe(1);
      expect(wallet.balance.toJSON().amount).toBe('1000.00');
      expect(openingLedgerEntry).toBeDefined();
      expect(openingLedgerEntry?.direction).toBe(LedgerDirection.Credit);
      expect(openingLedgerEntry?.balanceBefore.isZero()).toBe(true);
      expect(openingLedgerEntry?.balanceAfter.toJSON().amount).toBe('1000.00');
      expect(openingLedgerEntry?.transactionId).toBe(openingTransactionId);
    });

    it('exige openingTransactionId quando o saldo inicial é > 0', () => {
      expect(() =>
        Wallet.open({ playerId: 'player-1', initialBalance: brl('10.00') }),
      ).toThrow(InvalidWalletOperationAmountError);
    });
  });

  describe('debit()', () => {
    it('reduz o saldo, incrementa a versão e devolve um lançamento balanceado', () => {
      const wallet = existingWallet('100.00');
      const transactionId = randomUUID();

      const entry = wallet.debit(brl('80.00'), transactionId);

      expect(wallet.balance.toJSON().amount).toBe('20.00');
      expect(wallet.version).toBe(2);
      expect(entry.direction).toBe(LedgerDirection.Debit);
      expect(entry.balanceBefore.toJSON().amount).toBe('100.00');
      expect(entry.balanceAfter.toJSON().amount).toBe('20.00');
      expect(entry.isBalanced()).toBe(true);
    });

    it('rejeita débito maior que o saldo (cenário obrigatório da seção 8, em memória)', () => {
      const wallet = existingWallet('100.00');
      wallet.debit(brl('80.00'), randomUUID());

      // Restam 20.00 — uma segunda aposta de 80.00 deve ser rejeitada.
      expect(() => wallet.debit(brl('80.00'), randomUUID())).toThrow(InsufficientBalanceError);
      // E o saldo permanece intocado após a rejeição.
      expect(wallet.balance.toJSON().amount).toBe('20.00');
      expect(wallet.version).toBe(2);
    });

    it('permite débito que zera exatamente o saldo', () => {
      const wallet = existingWallet('50.00');
      wallet.debit(brl('50.00'), randomUUID());
      expect(wallet.balance.isZero()).toBe(true);
    });

    it('rejeita débito com moeda diferente da wallet', () => {
      const wallet = existingWallet('100.00');
      const usd = Money.from({ amount: '10.00', currency: 'USD' });
      expect(() => wallet.debit(usd, randomUUID())).toThrow(WalletCurrencyMismatchError);
    });

    it('rejeita débito de valor zero — erro de programação, não de negócio', () => {
      const wallet = existingWallet('100.00');
      expect(() => wallet.debit(Money.zero('BRL'), randomUUID())).toThrow(
        InvalidWalletOperationAmountError,
      );
    });
  });

  describe('credit()', () => {
    it('aumenta o saldo e incrementa a versão', () => {
      const wallet = existingWallet('20.00');
      const entry = wallet.credit(brl('80.00'), randomUUID());

      expect(wallet.balance.toJSON().amount).toBe('100.00');
      expect(wallet.version).toBe(2);
      expect(entry.direction).toBe(LedgerDirection.Credit);
    });

    it('nunca falha por causa do saldo', () => {
      const { wallet } = Wallet.open({ playerId: 'player-1', initialBalance: Money.zero('BRL') });
      expect(() => wallet.credit(brl('1000000.00'), randomUUID())).not.toThrow();
    });
  });

  describe('sequência de operações — invariante saldo == ledger reconstruído', () => {
    it('mantém a wallet e a soma dos lançamentos sincronizados após várias operações', () => {
      const wallet = existingWallet('100.00');
      const entries = [
        wallet.debit(brl('30.00'), randomUUID()), // 70.00
        wallet.credit(brl('30.00'), randomUUID()), // 100.00 (WIN)
        wallet.debit(brl('100.00'), randomUUID()), // 0.00
      ];

      const reconstructed = entries.reduce(
        (acc, entry) => (entry.direction === LedgerDirection.Debit ? acc - Number(entry.money.toJSON().amount) : acc + Number(entry.money.toJSON().amount)),
        100,
      );

      expect(wallet.balance.toJSON().amount).toBe(reconstructed.toFixed(2));
      expect(wallet.version).toBe(4); // 1 (genesis) + 3 operações
    });
  });

  describe('rehydrate()', () => {
    it('reconstrói o estado exatamente como persistido, sem revalidar', () => {
      const now = new Date('2026-01-01T00:00:00.000Z');
      const wallet = Wallet.rehydrate({
        id: 'wallet-1',
        playerId: 'player-1',
        currency: 'BRL',
        balance: brl('42.00'),
        version: 7,
        createdAt: now,
        updatedAt: now,
      });

      expect(wallet.balance.toJSON().amount).toBe('42.00');
      expect(wallet.version).toBe(7);
    });
  });
});
