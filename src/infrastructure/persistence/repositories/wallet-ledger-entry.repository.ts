import { Injectable } from '@nestjs/common';
import { EntityManager, FilterQuery } from '@mikro-orm/postgresql';
import { WalletLedgerEntry } from '../../../domain/ledger/wallet-ledger-entry';
import {
  FindByWalletIdOptions,
  WalletLedgerEntryRepositoryPort,
} from '../../../application/ports/wallet-ledger-entry-repository.port';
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

  async findByWalletId(walletId: string, options: FindByWalletIdOptions = {}): Promise<WalletLedgerEntry[]> {
    const limit = options.limit ?? 100;

    // Seek pagination pelo par (created_at, id) — não OFFSET. Um OFFSET
    // recalcula a partir do início a cada página (caro em tabelas grandes) e
    // pode pular ou repetir linhas se novos lançamentos forem inseridos entre
    // duas chamadas; a comparação por par direto não sofre disso, e é
    // exatamente o que a migration 0003 indexa (created_at, id implícito).
    const where: FilterQuery<WalletLedgerEntryOrmEntity> = options.after
      ? {
          walletId,
          $or: [
            { createdAt: { $gt: options.after.createdAt } },
            { createdAt: options.after.createdAt, id: { $gt: options.after.id } },
          ],
        }
      : { walletId };

    const rows = await this.em.find(WalletLedgerEntryOrmEntity, where, {
      orderBy: { createdAt: 'asc', id: 'asc' },
      limit,
    });
    return rows.map((row) => WalletLedgerEntryMapper.toDomain(row));
  }
}
