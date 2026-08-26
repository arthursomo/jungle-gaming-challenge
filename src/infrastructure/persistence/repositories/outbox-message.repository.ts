import { Injectable } from '@nestjs/common';
import { EntityManager, LockMode } from '@mikro-orm/postgresql';
import { OutboxMessage } from '../../../domain/messaging/outbox-message';
import { OutboxMessageRepositoryPort } from '../../../application/ports/outbox-message-repository.port';
import { OutboxMessageOrmEntity } from '../entities/outbox-message.orm-entity';
import { OutboxMessageMapper } from '../mappers/outbox-message.mapper';

@Injectable()
export class OutboxMessageRepository implements OutboxMessageRepositoryPort {
  // Sem campo `em` injetado aqui — diferente dos outros repositórios, TODA
  // operação de OutboxMessageRepository (insert/claimDue/save) participa
  // obrigatoriamente de uma transação de negócio explícita (nunca há uma
  // leitura solta "fora de transação" fazendo sentido para outbox), então
  // não existe um método que precise de `this.em` como fallback de leitura.
  async insert(em: EntityManager, message: OutboxMessage): Promise<void> {
    em.persist(OutboxMessageMapper.toOrmEntity(message));
  }

  async claimDue(em: EntityManager, limit: number, now: Date): Promise<OutboxMessage[]> {
    // Espelha exatamente o índice parcial outbox_messages_pending_idx
    // (migration 0005): published_at IS NULL, e ou nunca tentou (next_attempt_at
    // nulo) ou já passou do horário do backoff.
    const rows = await em.find(
      OutboxMessageOrmEntity,
      {
        publishedAt: null,
        $or: [{ nextAttemptAt: null }, { nextAttemptAt: { $lte: now } }],
      },
      {
        limit,
        orderBy: { occurredAt: 'asc' },
        lockMode: LockMode.PESSIMISTIC_PARTIAL_WRITE,
      },
    );
    return rows.map((row) => OutboxMessageMapper.toDomain(row));
  }

  async save(em: EntityManager, message: OutboxMessage): Promise<void> {
    const existing = em
      .getUnitOfWork()
      .getById<OutboxMessageOrmEntity>(OutboxMessageOrmEntity.name, message.id);
    const row = OutboxMessageMapper.toOrmEntity(message, existing ?? undefined);
    em.persist(row);
  }
}
