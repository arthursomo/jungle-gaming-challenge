import { LedgerDirection, WalletLedgerEntry } from '../../../domain/ledger/wallet-ledger-entry';
import { Money } from '../../../domain/money/money';
import { WalletLedgerEntryOrmEntity } from '../entities/wallet-ledger-entry.orm-entity';
import { parseEnumValue } from './parse-enum';

export class WalletLedgerEntryMapper {
  static toDomain(row: WalletLedgerEntryOrmEntity): WalletLedgerEntry {
    return WalletLedgerEntry.rehydrate({
      id: row.id,
      walletId: row.walletId,
      transactionId: row.transactionId,
      direction: parseEnumValue(LedgerDirection, row.direction, 'wallet_ledger_entries.direction'),
      money: Money.fromDecimal(row.amount, row.currency),
      balanceBefore: Money.fromDecimal(row.balanceBefore, row.currency),
      balanceAfter: Money.fromDecimal(row.balanceAfter, row.currency),
      createdAt: row.createdAt,
    });
  }

  /**
   * Sem parâmetro `existing`, diferente dos outros mappers: um
   * `WalletLedgerEntry` nunca é atualizado depois de criado (é o próprio
   * ponto da tabela ser append-only — reforçado pelos GRANTs da migration
   * 0006). Este mapper só sabe produzir linhas NOVAS.
   */
  static toOrmEntity(entry: WalletLedgerEntry): WalletLedgerEntryOrmEntity {
    const row = new WalletLedgerEntryOrmEntity();
    row.id = entry.id;
    row.walletId = entry.walletId;
    row.transactionId = entry.transactionId;
    row.direction = entry.direction;
    row.amount = entry.money.toJSON().amount;
    row.currency = entry.money.toJSON().currency;
    row.balanceBefore = entry.balanceBefore.toJSON().amount;
    row.balanceAfter = entry.balanceAfter.toJSON().amount;
    row.createdAt = entry.createdAt;
    return row;
  }
}
