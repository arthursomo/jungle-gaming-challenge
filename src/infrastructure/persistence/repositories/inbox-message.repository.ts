import { Injectable } from '@nestjs/common';
import { EntityManager } from '@mikro-orm/postgresql';
import { InboxMessage } from '../../../domain/messaging/inbox-message';
import { InboxMessageRepositoryPort } from '../../../application/ports/inbox-message-repository.port';
import { InboxMessageOrmEntity } from '../entities/inbox-message.orm-entity';
import { InboxMessageMapper } from '../mappers/inbox-message.mapper';

@Injectable()
export class InboxMessageRepository implements InboxMessageRepositoryPort {
  constructor(private readonly em: EntityManager) {}

  async findByConsumerAndMessageId(consumerName: string, messageId: string): Promise<InboxMessage | null> {
    const row = await this.em.findOne(InboxMessageOrmEntity, { consumerName, messageId });
    return row ? InboxMessageMapper.toDomain(row) : null;
  }

  async save(em: EntityManager, message: InboxMessage): Promise<void> {
    // getUnitOfWork().getById() exige que o tipo da PK seja inferível do
    // metadado da entidade — para chave composta isso depende de um símbolo
    // de metadado que não declarei na entity. Mais simples e igualmente
    // barato (é a própria PK, sempre indexado) consultar direto.
    const existing = await em.findOne(InboxMessageOrmEntity, {
      consumerName: message.consumerName,
      messageId: message.messageId,
    });
    const row = InboxMessageMapper.toOrmEntity(message, existing ?? undefined);
    em.persist(row);
  }
}
