import { OutboxMessage } from '../../../domain/messaging/outbox-message';
import { OutboxMessageOrmEntity } from '../entities/outbox-message.orm-entity';

export class OutboxMessageMapper {
  static toDomain(row: OutboxMessageOrmEntity): OutboxMessage {
    return OutboxMessage.rehydrate({
      id: row.id,
      aggregateId: row.aggregateId,
      eventType: row.eventType,
      payload: row.payload,
      occurredAt: row.occurredAt,
      attempts: row.attempts,
      nextAttemptAt: row.nextAttemptAt ?? undefined,
      publishedAt: row.publishedAt ?? undefined,
    });
  }

  static toOrmEntity(
    message: OutboxMessage,
    existing?: OutboxMessageOrmEntity,
  ): OutboxMessageOrmEntity {
    const row = existing ?? new OutboxMessageOrmEntity();
    row.id = message.id;
    row.aggregateId = message.aggregateId;
    row.eventType = message.eventType;
    row.payload = message.payload as Record<string, unknown>;
    row.occurredAt = message.occurredAt;
    row.attempts = message.attempts;
    row.nextAttemptAt = message.nextAttemptAt ?? null;
    row.publishedAt = message.publishedAt ?? null;
    return row;
  }
}
