import { Money } from '../../../domain/money/money';
import { FailureCode } from '../../../domain/wager-transaction/failure-code';
import {
  WagerTransaction,
  WagerTransactionKind,
  WagerTransactionState,
  WagerTransactionStatus,
} from '../../../domain/wager-transaction/wager-transaction';
import { WagerTransactionOrmEntity } from '../entities/wager-transaction.orm-entity';
import { parseEnumValue } from './parse-enum';

export class WagerTransactionMapper {
  static toDomain(row: WagerTransactionOrmEntity): WagerTransaction {
    const state: WagerTransactionState = {
      id: row.id,
      providerId: row.providerId,
      externalTransactionId: row.externalTransactionId,
      idempotencyKey: row.idempotencyKey,
      payloadHash: row.payloadHash,
      walletId: row.walletId,
      playerId: row.playerId,
      roundId: row.roundId,
      gameId: row.gameId,
      kind: parseEnumValue(WagerTransactionKind, row.kind, 'wager_transactions.kind'),
      money: Money.fromDecimal(row.amount, row.currency),
      // `?? undefined`: colunas NULLABLE do Postgres voltam como `null` do
      // driver, nunca como chave ausente — é exatamente o padrão que
      // justificou aceitar `| undefined` explícito nesses campos do
      // WagerTransactionState (ver o comentário lá, no domínio).
      referenceExternalTransactionId: row.referenceExternalTransactionId ?? undefined,
      createdAt: row.createdAt,
      status: parseEnumValue(WagerTransactionStatus, row.status, 'wager_transactions.status'),
      referenceTransactionId: row.referenceTransactionId ?? undefined,
      failureCode: row.failureCode
        ? parseEnumValue(FailureCode, row.failureCode, 'wager_transactions.failure_code')
        : undefined,
      processedAt: row.processedAt ?? undefined,
    };
    return WagerTransaction.rehydrate(state);
  }

  static toOrmEntity(
    transaction: WagerTransaction,
    existing?: WagerTransactionOrmEntity,
  ): WagerTransactionOrmEntity {
    const row = existing ?? new WagerTransactionOrmEntity();
    const money = transaction.money.toJSON();

    row.id = transaction.id;
    row.providerId = transaction.providerId;
    row.externalTransactionId = transaction.externalTransactionId;
    row.idempotencyKey = transaction.idempotencyKey;
    row.payloadHash = transaction.payloadHash;
    row.walletId = transaction.walletId;
    row.playerId = transaction.playerId;
    row.roundId = transaction.roundId;
    row.gameId = transaction.gameId;
    row.kind = transaction.kind;
    row.amount = money.amount;
    row.currency = money.currency;
    row.referenceExternalTransactionId = transaction.referenceExternalTransactionId ?? null;
    row.createdAt = transaction.createdAt;
    row.status = transaction.status;
    row.referenceTransactionId = transaction.referenceTransactionId ?? null;
    row.failureCode = transaction.failureCode ?? null;
    row.processedAt = transaction.processedAt ?? null;
    return row;
  }
}
