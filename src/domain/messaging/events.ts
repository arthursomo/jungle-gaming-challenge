import { LedgerDirection, WalletLedgerEntry } from '../ledger/wallet-ledger-entry';
import { FailureCode } from '../wager-transaction/failure-code';
import { WagerTransaction, WagerTransactionKind } from '../wager-transaction/wager-transaction';
import { MoneyProps } from '../money/money';
import { Wallet } from '../wallet/wallet';
import { EventContext, IntegrationEvent } from './integration-event';
import { EventDataInvariantError } from './messaging.errors';

// ---------------------------------------------------------------------------
// WagerTransactionProcessed — qualquer transação aplicada, inclusive LOSS.
// ---------------------------------------------------------------------------

export interface WagerTransactionProcessedData {
  transactionId: string;
  providerId: string;
  externalTransactionId: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: MoneyProps;
  referenceTransactionId?: string | undefined;
}

export class WagerTransactionProcessed extends IntegrationEvent<WagerTransactionProcessedData> {
  readonly eventType = 'WagerTransactionProcessed';
  readonly version = 1;

  static from(transaction: WagerTransaction, ctx: EventContext): WagerTransactionProcessed {
    if (transaction.processedAt === undefined) {
      throw new EventDataInvariantError(
        'Cannot build WagerTransactionProcessed for a transaction without processedAt — apply markProcessed() first',
      );
    }

    return new WagerTransactionProcessed({
      aggregateId: transaction.walletId,
      correlationId: ctx.correlationId,
      causationId: ctx.causationId,
      occurredAt: transaction.processedAt,
      data: {
        transactionId: transaction.id,
        providerId: transaction.providerId,
        externalTransactionId: transaction.externalTransactionId,
        walletId: transaction.walletId,
        playerId: transaction.playerId,
        roundId: transaction.roundId,
        gameId: transaction.gameId,
        kind: transaction.kind,
        money: transaction.money.toJSON(),
        referenceTransactionId: transaction.referenceTransactionId,
      },
    });
  }
}

// ---------------------------------------------------------------------------
// WagerTransactionRejected — rejeitada por regra de negócio.
// ---------------------------------------------------------------------------

export interface WagerTransactionRejectedData {
  transactionId: string;
  providerId: string;
  externalTransactionId: string;
  walletId: string;
  playerId: string;
  kind: WagerTransactionKind;
  money: MoneyProps;
  failureCode: FailureCode;
}

export class WagerTransactionRejected extends IntegrationEvent<WagerTransactionRejectedData> {
  readonly eventType = 'WagerTransactionRejected';
  readonly version = 1;

  static from(transaction: WagerTransaction, ctx: EventContext): WagerTransactionRejected {
    if (transaction.failureCode === undefined) {
      throw new EventDataInvariantError(
        'Cannot build WagerTransactionRejected for a transaction without failureCode — apply reject() first',
      );
    }

    return new WagerTransactionRejected({
      aggregateId: transaction.walletId,
      correlationId: ctx.correlationId,
      causationId: ctx.causationId,
      occurredAt: transaction.processedAt ?? new Date(),
      data: {
        transactionId: transaction.id,
        providerId: transaction.providerId,
        externalTransactionId: transaction.externalTransactionId,
        walletId: transaction.walletId,
        playerId: transaction.playerId,
        kind: transaction.kind,
        money: transaction.money.toJSON(),
        failureCode: transaction.failureCode,
      },
    });
  }
}

// ---------------------------------------------------------------------------
// WagerTransactionFailed — status FAILED (falha de infraestrutura), nunca
// REJECTED (regra de negócio). Evento distinto de propósito, não reaproveita
// WagerTransactionRejected: um consumidor a jusante (analytics, alerta)
// precisa poder diferenciar "o jogador não tinha saldo" de "algo quebrou do
// nosso lado" sem precisar inspecionar o failureCode pra descobrir qual é.
// ---------------------------------------------------------------------------

export interface WagerTransactionFailedData {
  transactionId: string;
  providerId: string;
  externalTransactionId: string;
  walletId: string;
  playerId: string;
  kind: WagerTransactionKind;
  money: MoneyProps;
  failureCode: FailureCode;
}

export class WagerTransactionFailed extends IntegrationEvent<WagerTransactionFailedData> {
  readonly eventType = 'WagerTransactionFailed';
  readonly version = 1;

  static from(transaction: WagerTransaction, ctx: EventContext): WagerTransactionFailed {
    if (transaction.failureCode === undefined) {
      throw new EventDataInvariantError(
        'Cannot build WagerTransactionFailed for a transaction without failureCode — apply fail() first',
      );
    }

    return new WagerTransactionFailed({
      aggregateId: transaction.walletId,
      correlationId: ctx.correlationId,
      causationId: ctx.causationId,
      occurredAt: transaction.processedAt ?? new Date(),
      data: {
        transactionId: transaction.id,
        providerId: transaction.providerId,
        externalTransactionId: transaction.externalTransactionId,
        walletId: transaction.walletId,
        playerId: transaction.playerId,
        kind: transaction.kind,
        money: transaction.money.toJSON(),
        failureCode: transaction.failureCode,
      },
    });
  }
}

// ---------------------------------------------------------------------------
// WalletBalanceChanged — SOMENTE quando o saldo muda.
// ---------------------------------------------------------------------------

export interface WalletBalanceChangedData {
  walletId: string;
  transactionId: string;
  direction: LedgerDirection;
  money: MoneyProps;
  balanceBefore: MoneyProps;
  balanceAfter: MoneyProps;
  walletVersion: number;
}

export class WalletBalanceChanged extends IntegrationEvent<WalletBalanceChangedData> {
  readonly eventType = 'WalletBalanceChanged';
  readonly version = 1;

  /**
   * Recebe a `Wallet` já mutada e o `WalletLedgerEntry` que `debit()`/`credit()`
   * devolveram — não recalcula nada, só empacota o resultado de uma operação
   * que já aconteceu. `entry.transactionId` amarra este evento à
   * WagerTransaction que o causou, então `aggregateId` aqui é o `walletId`
   * (é o agregado Wallet que mudou), enquanto a rastreabilidade da transação
   * fica no próprio `data`.
   */
  static from(wallet: Wallet, entry: WalletLedgerEntry, ctx: EventContext): WalletBalanceChanged {
    return new WalletBalanceChanged({
      aggregateId: wallet.id,
      correlationId: ctx.correlationId,
      causationId: ctx.causationId,
      occurredAt: wallet.updatedAt,
      data: {
        walletId: wallet.id,
        transactionId: entry.transactionId,
        direction: entry.direction,
        money: entry.money.toJSON(),
        balanceBefore: entry.balanceBefore.toJSON(),
        balanceAfter: entry.balanceAfter.toJSON(),
        walletVersion: wallet.version,
      },
    });
  }
}

// ---------------------------------------------------------------------------
// WagerTransactionPendingReference — referência ausente (seção 7.1).
// ---------------------------------------------------------------------------

export interface WagerTransactionPendingReferenceData {
  transactionId: string;
  providerId: string;
  externalTransactionId: string;
  walletId: string;
  playerId: string;
  kind: WagerTransactionKind;
  referenceExternalTransactionId: string;
}

export class WagerTransactionPendingReference extends IntegrationEvent<WagerTransactionPendingReferenceData> {
  readonly eventType = 'WagerTransactionPendingReference';
  readonly version = 1;

  static from(transaction: WagerTransaction, ctx: EventContext): WagerTransactionPendingReference {
    if (transaction.referenceExternalTransactionId === undefined) {
      throw new EventDataInvariantError(
        'Cannot build WagerTransactionPendingReference without a referenceExternalTransactionId',
      );
    }

    return new WagerTransactionPendingReference({
      aggregateId: transaction.walletId,
      correlationId: ctx.correlationId,
      causationId: ctx.causationId,
      data: {
        transactionId: transaction.id,
        providerId: transaction.providerId,
        externalTransactionId: transaction.externalTransactionId,
        walletId: transaction.walletId,
        playerId: transaction.playerId,
        kind: transaction.kind,
        referenceExternalTransactionId: transaction.referenceExternalTransactionId,
      },
    });
  }
}
