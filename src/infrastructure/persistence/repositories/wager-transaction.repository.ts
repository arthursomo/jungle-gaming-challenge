import { Injectable } from '@nestjs/common';
import { EntityManager, LockMode } from '@mikro-orm/postgresql';
import { WagerTransaction, WagerTransactionKind, WagerTransactionStatus } from '../../../domain/wager-transaction/wager-transaction';
import { WagerTransactionRepositoryPort } from '../../../application/ports/wager-transaction-repository.port';
import { WagerTransactionOrmEntity } from '../entities/wager-transaction.orm-entity';
import { WagerTransactionMapper } from '../mappers/wager-transaction.mapper';

@Injectable()
export class WagerTransactionRepository implements WagerTransactionRepositoryPort {
  // Ver o comentário em WalletRepository sobre injeção direta pela classe.
  constructor(private readonly em: EntityManager) {}

  async findById(id: string): Promise<WagerTransaction | null> {
    const row = await this.em.findOne(WagerTransactionOrmEntity, { id });
    return row ? WagerTransactionMapper.toDomain(row) : null;
  }

  async findByIdempotencyKey(idempotencyKey: string): Promise<WagerTransaction | null> {
    const row = await this.em.findOne(WagerTransactionOrmEntity, { idempotencyKey });
    return row ? WagerTransactionMapper.toDomain(row) : null;
  }

  async findOneByProviderAndExternalId(
    providerId: string,
    externalTransactionId: string,
  ): Promise<WagerTransaction | null> {
    const row = await this.em.findOne(WagerTransactionOrmEntity, { providerId, externalTransactionId });
    return row ? WagerTransactionMapper.toDomain(row) : null;
  }

  async findByProviderAndExternalId(
    em: EntityManager,
    providerId: string,
    externalTransactionId: string,
  ): Promise<WagerTransaction | null> {
    const row = await em.findOne(WagerTransactionOrmEntity, { providerId, externalTransactionId });
    return row ? WagerTransactionMapper.toDomain(row) : null;
  }

  async claimDuePendingReferences(
    em: EntityManager,
    limit: number,
    olderThan: Date,
  ): Promise<WagerTransaction[]> {
    // O índice parcial `wager_transactions_pending_reference_idx` (migration
    // 0002) cobre exatamente este filtro: status = PENDING_REFERENCE,
    // ordenado por created_at. PESSIMISTIC_PARTIAL_WRITE = FOR UPDATE SKIP
    // LOCKED — outra instância do worker rodando em paralelo simplesmente
    // pula estas linhas em vez de bloquear esperando, então N réplicas do
    // worker dividem o trabalho pendente sem duplicar processamento nem se
    // esperar.
    const rows = await em.find(
      WagerTransactionOrmEntity,
      {
        status: WagerTransactionStatus.PendingReference,
        createdAt: { $lte: olderThan },
      },
      {
        limit,
        orderBy: { createdAt: 'asc' },
        lockMode: LockMode.PESSIMISTIC_PARTIAL_WRITE,
      },
    );
    return rows.map((row) => WagerTransactionMapper.toDomain(row));
  }

  async findAppliedReversal(
    em: EntityManager,
    referenceTransactionId: string,
    kind: WagerTransactionKind,
  ): Promise<WagerTransaction | null> {
    const row = await em.findOne(WagerTransactionOrmEntity, {
      referenceTransactionId,
      kind,
      status: WagerTransactionStatus.Processed,
    });
    return row ? WagerTransactionMapper.toDomain(row) : null;
  }

  async save(em: EntityManager, transaction: WagerTransaction): Promise<void> {
    const existing = em
      .getUnitOfWork()
      .getById<WagerTransactionOrmEntity>(WagerTransactionOrmEntity.name, transaction.id);
    const row = WagerTransactionMapper.toOrmEntity(transaction, existing ?? undefined);
    em.persist(row);
  }
}
