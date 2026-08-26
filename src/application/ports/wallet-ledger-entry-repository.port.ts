import type { EntityManager } from '@mikro-orm/postgresql';
import { WalletLedgerEntry } from '../../domain/ledger/wallet-ledger-entry';

export interface WalletLedgerEntryRepositoryPort {
  /** Único método de escrita — não existe update()/delete() aqui de propósito (ver migration 0006). */
  insert(em: EntityManager, entry: WalletLedgerEntry): Promise<void>;

  findByWalletId(walletId: string, limit?: number): Promise<WalletLedgerEntry[]>;
}

export const WALLET_LEDGER_ENTRY_REPOSITORY = Symbol('WALLET_LEDGER_ENTRY_REPOSITORY');
