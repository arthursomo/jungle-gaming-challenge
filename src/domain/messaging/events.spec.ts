import { describe, expect, it } from 'bun:test';
import { LedgerDirection } from '../ledger/wallet-ledger-entry';
import { Money } from '../money/money';
import { Wallet } from '../wallet/wallet';
import { FailureCode } from '../wager-transaction/failure-code';
import { WagerTransaction, WagerTransactionKind } from '../wager-transaction/wager-transaction';
import {
  WagerTransactionPendingReference,
  WagerTransactionProcessed,
  WagerTransactionRejected,
  WalletBalanceChanged,
} from './events';
import { EventDataInvariantError } from './messaging.errors';

const brl = (amount: string) => Money.from({ amount, currency: 'BRL' });

const betProps = () => ({
  providerId: 'provider-a',
  externalTransactionId: 'transaction-123',
  idempotencyKey: 'provider-a:transaction-123',
  payloadHash: 'hash-abc',
  walletId: 'wallet-1',
  playerId: 'player-1',
  roundId: 'round-987',
  gameId: 'fortune-chimp',
  kind: WagerTransactionKind.Bet,
  money: brl('25.00'),
});

describe('WagerTransactionProcessed', () => {
  it('mapeia os campos da transação processada', () => {
    const tx = WagerTransaction.create(betProps());
    tx.markProcessed(undefined, new Date('2026-01-01T00:00:00.000Z'));

    const event = WagerTransactionProcessed.from(tx, { correlationId: 'corr-1' });

    expect(event.eventType).toBe('WagerTransactionProcessed');
    expect(event.aggregateId).toBe('wallet-1');
    expect(event.data.transactionId).toBe(tx.id);
    expect(event.data.money).toEqual({ amount: '25.00', currency: 'BRL' });
  });

  it('lança se a transação ainda não foi marcada como processada', () => {
    const tx = WagerTransaction.create(betProps());
    expect(() => WagerTransactionProcessed.from(tx, { correlationId: 'corr-1' })).toThrow(
      EventDataInvariantError,
    );
  });
});

describe('WagerTransactionRejected', () => {
  it('mapeia o failureCode da rejeição', () => {
    const tx = WagerTransaction.create(betProps());
    tx.reject(FailureCode.InsufficientBalance);

    const event = WagerTransactionRejected.from(tx, { correlationId: 'corr-1' });
    expect(event.data.failureCode).toBe(FailureCode.InsufficientBalance);
  });

  it('lança se a transação não tem failureCode', () => {
    const tx = WagerTransaction.create(betProps());
    expect(() => WagerTransactionRejected.from(tx, { correlationId: 'corr-1' })).toThrow(
      EventDataInvariantError,
    );
  });
});

describe('WalletBalanceChanged', () => {
  it('mapeia o lançamento e a versão pós-operação da wallet', () => {
    const wallet = Wallet.rehydrate({
      id: 'wallet-1',
      playerId: 'player-1',
      currency: 'BRL',
      balance: brl('100.00'),
      version: 1,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    });
    const entry = wallet.debit(brl('80.00'), 'tx-1');

    const event = WalletBalanceChanged.from(wallet, entry, { correlationId: 'corr-1' });

    expect(event.data.direction).toBe(LedgerDirection.Debit);
    expect(event.data.balanceBefore).toEqual({ amount: '100.00', currency: 'BRL' });
    expect(event.data.balanceAfter).toEqual({ amount: '20.00', currency: 'BRL' });
    expect(event.data.walletVersion).toBe(2);
  });
});

describe('WagerTransactionPendingReference', () => {
  it('mapeia a referência externa aguardada', () => {
    const tx = WagerTransaction.create({
      ...betProps(),
      kind: WagerTransactionKind.Refund,
      referenceExternalTransactionId: 'transaction-100',
    });
    tx.markPendingReference();

    const event = WagerTransactionPendingReference.from(tx, { correlationId: 'corr-1' });
    expect(event.data.referenceExternalTransactionId).toBe('transaction-100');
  });
});
