import { Injectable } from '@nestjs/common';
import { EntityManager } from '@mikro-orm/postgresql';
import { WalletLedgerEntry } from '../../../domain/ledger/wallet-ledger-entry';
import { WalletLedgerEntryRepositoryPort } from '../../../application/ports/wallet-ledger-entry-repository.port';
import { WalletLedgerEntryOrmEntity } from '../entities/wallet-ledger-entry.orm-entity';
import { WalletLedgerEntryMapper } from '../mappers/wallet-ledger-entry.mapper';

@Injectable()
export class WalletLedgerEntryRepository implements WalletLedgerEntryRepositoryPort {
  // Ver o comentário equivalente em WalletRepository sobre por que a
  // injeção é direta pela classe, sem @InjectEntityManager().
  constructor(private readonly em: EntityManager) {}

  async insert(em: EntityManager, entry: WalletLedgerEntry): Promise<void> {
    em.persist(WalletLedgerEntryMapper.toOrmEntity(entry));
  }

  async findByWalletId(walletId: string, limit = 100): Promise<WalletLedgerEntry[]> {
    const rows = await this.em.find(
      WalletLedgerEntryOrmEntity,
      { walletId },
      { orderBy: { createdAt: 'asc' }, limit },
    );
    return rows.map((row) => WalletLedgerEntryMapper.toDomain(row));
  }
}
