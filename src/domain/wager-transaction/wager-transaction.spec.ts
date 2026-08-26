import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'bun:test';
import { LedgerDirection } from '../ledger/wallet-ledger-entry';
import { Money } from '../money/money';
import { FailureCode } from './failure-code';
import { WagerTransaction, WagerTransactionKind, WagerTransactionStatus } from './wager-transaction';
import {
  InvalidTransactionStateError,
  MissingReferenceError,
  MissingReferenceForRollbackDirectionError,
  OpeningKindNotAllowedExternallyError,
  UnexpectedReferenceError,
} from './wager-transaction.errors';

const brl = (amount: string) => Money.from({ amount, currency: 'BRL' });

const baseProps = () => ({
  providerId: 'provider-a',
  externalTransactionId: 'transaction-123',
  idempotencyKey: 'provider-a:transaction-123',
  payloadHash: 'hash-abc',
  walletId: 'wallet-1',
  playerId: 'player-1',
  roundId: 'round-987',
  gameId: 'fortune-chimp',
  money: brl('25.00'),
});

describe('WagerTransaction', () => {
  describe('create()', () => {
    it('nasce em PENDING para um BET válido', () => {
      const tx = WagerTransaction.create({ ...baseProps(), kind: WagerTransactionKind.Bet });
      expect(tx.status).toBe(WagerTransactionStatus.Pending);
      expect(tx.isTerminal()).toBe(false);
    });

    it('rejeita OPENING via create() — só createOpening() pode produzir esse kind', () => {
      expect(() =>
        WagerTransaction.create({ ...baseProps(), kind: WagerTransactionKind.Opening }),
      ).toThrow(OpeningKindNotAllowedExternallyError);
    });

    it('exige referenceExternalTransactionId para REFUND', () => {
      expect(() =>
        WagerTransaction.create({ ...baseProps(), kind: WagerTransactionKind.Refund }),
      ).toThrow(MissingReferenceError);
    });

    it('exige referenceExternalTransactionId para ROLLBACK', () => {
      expect(() =>
        WagerTransaction.create({ ...baseProps(), kind: WagerTransactionKind.Rollback }),
      ).toThrow(MissingReferenceError);
    });

    it('aceita REFUND com referência', () => {
      const tx = WagerTransaction.create({
        ...baseProps(),
        kind: WagerTransactionKind.Refund,
        referenceExternalTransactionId: 'transaction-100',
      });
      expect(tx.requiresReference()).toBe(true);
    });

    it('rejeita referência em kinds que não a exigem (ex.: BET)', () => {
      expect(() =>
        WagerTransaction.create({
          ...baseProps(),
          kind: WagerTransactionKind.Bet,
          referenceExternalTransactionId: 'transaction-100',
        }),
      ).toThrow(UnexpectedReferenceError);
    });
  });

  describe('createOpening()', () => {
    it('nasce em PENDING com kind OPENING e sem referência', () => {
      const tx = WagerTransaction.createOpening({
        walletId: 'wallet-1',
        playerId: 'player-1',
        roundId: 'x',
        gameId: 'x',
        money: brl('1000.00'),
      });
      expect(tx.kind).toBe(WagerTransactionKind.Opening);
      expect(tx.status).toBe(WagerTransactionStatus.Pending);
      expect(tx.requiresReference()).toBe(false);
    });

    it('usa round/game internos fixos quando roundId/gameId são omitidos', () => {
      const tx = WagerTransaction.createOpening({
        walletId: 'wallet-1',
        playerId: 'player-1',
        money: brl('1000.00'),
      });
      expect(tx.roundId).toBe('internal-wallet-opening');
      expect(tx.gameId).toBe('internal');
    });
  });

  describe('transições de estado', () => {
    it('markProcessed() move para PROCESSED e registra processedAt', () => {
      const tx = WagerTransaction.create({ ...baseProps(), kind: WagerTransactionKind.Bet });
      const at = new Date('2026-01-01T00:00:00.000Z');
      tx.markProcessed(undefined, at);
      expect(tx.status).toBe(WagerTransactionStatus.Processed);
      expect(tx.processedAt).toEqual(at);
      expect(tx.isTerminal()).toBe(true);
    });

    it('markProcessed() registra a referência resolvida quando houver', () => {
      const tx = WagerTransaction.create({
        ...baseProps(),
        kind: WagerTransactionKind.Refund,
        referenceExternalTransactionId: 'transaction-100',
      });
      const referenceId = randomUUID();
      tx.markProcessed(referenceId);
      expect(tx.referenceTransactionId).toBe(referenceId);
    });

    it('markPendingReference() é idempotente entre PENDING e PENDING_REFERENCE', () => {
      const tx = WagerTransaction.create({
        ...baseProps(),
        kind: WagerTransactionKind.Refund,
        referenceExternalTransactionId: 'transaction-100',
      });
      tx.markPendingReference();
      expect(tx.status).toBe(WagerTransactionStatus.PendingReference);
      // Uma segunda tentativa do worker de reprocessamento não deve lançar.
      expect(() => tx.markPendingReference()).not.toThrow();
      expect(tx.status).toBe(WagerTransactionStatus.PendingReference);
    });

    it('reject() move para REJECTED com failureCode', () => {
      const tx = WagerTransaction.create({ ...baseProps(), kind: WagerTransactionKind.Bet });
      tx.reject(FailureCode.InsufficientBalance);
      expect(tx.status).toBe(WagerTransactionStatus.Rejected);
      expect(tx.failureCode).toBe(FailureCode.InsufficientBalance);
      expect(tx.isTerminal()).toBe(true);
    });

    it('fail() move para FAILED com failureCode', () => {
      const tx = WagerTransaction.create({ ...baseProps(), kind: WagerTransactionKind.Bet });
      tx.fail(FailureCode.InfrastructurePermanentFailure);
      expect(tx.status).toBe(WagerTransactionStatus.Failed);
      expect(tx.isTerminal()).toBe(true);
    });

    it('qualquer transição a partir de um estado terminal lança InvalidTransactionStateError', () => {
      const tx = WagerTransaction.create({ ...baseProps(), kind: WagerTransactionKind.Bet });
      tx.markProcessed(undefined);

      expect(() => tx.markProcessed(undefined)).toThrow(InvalidTransactionStateError);
      expect(() => tx.reject(FailureCode.InsufficientBalance)).toThrow(
        InvalidTransactionStateError,
      );
      expect(() => tx.fail(FailureCode.InfrastructurePermanentFailure)).toThrow(
        InvalidTransactionStateError,
      );
      expect(() => tx.markPendingReference()).toThrow(InvalidTransactionStateError);
    });
  });

  describe('affectsBalance()', () => {
    it('é false apenas para LOSS', () => {
      const kinds = [
        WagerTransactionKind.Bet,
        WagerTransactionKind.Win,
        WagerTransactionKind.Refund,
        WagerTransactionKind.Rollback,
      ];
      for (const kind of kinds) {
        const tx = WagerTransaction.create({
          ...baseProps(),
          kind,
          referenceExternalTransactionId:
            kind === WagerTransactionKind.Refund || kind === WagerTransactionKind.Rollback
              ? 'ref-1'
              : undefined,
        });
        expect(tx.affectsBalance()).toBe(true);
      }

      const loss = WagerTransaction.create({ ...baseProps(), kind: WagerTransactionKind.Loss });
      expect(loss.affectsBalance()).toBe(false);
    });
  });

  describe('matchesPayload()', () => {
    it('compara contra o payloadHash armazenado', () => {
      const tx = WagerTransaction.create({ ...baseProps(), kind: WagerTransactionKind.Bet });
      expect(tx.matchesPayload('hash-abc')).toBe(true);
      expect(tx.matchesPayload('hash-diferente')).toBe(false);
    });
  });

  describe('ledgerDirectionFor()', () => {
    it('BET é DEBIT', () => {
      const tx = WagerTransaction.create({ ...baseProps(), kind: WagerTransactionKind.Bet });
      expect(tx.ledgerDirectionFor()).toBe(LedgerDirection.Debit);
    });

    it('WIN e REFUND são CREDIT', () => {
      const win = WagerTransaction.create({ ...baseProps(), kind: WagerTransactionKind.Win });
      expect(win.ledgerDirectionFor()).toBe(LedgerDirection.Credit);

      const refund = WagerTransaction.create({
        ...baseProps(),
        kind: WagerTransactionKind.Refund,
        referenceExternalTransactionId: 'transaction-100',
      });
      expect(refund.ledgerDirectionFor()).toBe(LedgerDirection.Credit);
    });

    it('ROLLBACK de um BET (débito original) produz CREDIT', () => {
      const bet = WagerTransaction.create({ ...baseProps(), kind: WagerTransactionKind.Bet });
      const rollback = WagerTransaction.create({
        ...baseProps(),
        kind: WagerTransactionKind.Rollback,
        referenceExternalTransactionId: bet.externalTransactionId,
      });
      expect(rollback.ledgerDirectionFor(bet)).toBe(LedgerDirection.Credit);
    });

    it('ROLLBACK de um WIN (crédito original) produz DEBIT', () => {
      const win = WagerTransaction.create({ ...baseProps(), kind: WagerTransactionKind.Win });
      const rollback = WagerTransaction.create({
        ...baseProps(),
        kind: WagerTransactionKind.Rollback,
        referenceExternalTransactionId: win.externalTransactionId,
      });
      expect(rollback.ledgerDirectionFor(win)).toBe(LedgerDirection.Debit);
    });

    it('ROLLBACK de um REFUND (crédito original) produz DEBIT', () => {
      const refund = WagerTransaction.create({
        ...baseProps(),
        kind: WagerTransactionKind.Refund,
        referenceExternalTransactionId: 'transaction-100',
      });
      const rollback = WagerTransaction.create({
        ...baseProps(),
        kind: WagerTransactionKind.Rollback,
        referenceExternalTransactionId: refund.externalTransactionId,
      });
      expect(rollback.ledgerDirectionFor(refund)).toBe(LedgerDirection.Debit);
    });

    it('ROLLBACK sem a referência resolvida lança erro explícito', () => {
      const rollback = WagerTransaction.create({
        ...baseProps(),
        kind: WagerTransactionKind.Rollback,
        referenceExternalTransactionId: 'transaction-100',
      });
      expect(() => rollback.ledgerDirectionFor()).toThrow(
        MissingReferenceForRollbackDirectionError,
      );
    });
  });

  describe('rehydrate()', () => {
    it('reconstrói o estado exatamente como persistido, sem revalidar', () => {
      const now = new Date('2026-01-01T00:00:00.000Z');
      const tx = WagerTransaction.rehydrate({
        id: 'tx-1',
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
        createdAt: now,
        status: WagerTransactionStatus.Processed,
        processedAt: now,
      });
      expect(tx.status).toBe(WagerTransactionStatus.Processed);
      expect(tx.isTerminal()).toBe(true);
    });
  });
});
