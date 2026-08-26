import { InboxMessage } from '../../../domain/messaging/inbox-message';
import { InboxMessageOrmEntity } from '../entities/inbox-message.orm-entity';

export class InboxMessageMapper {
  static toDomain(row: InboxMessageOrmEntity): InboxMessage {
    return InboxMessage.rehydrate({
      messageId: row.messageId,
      consumerName: row.consumerName,
      payloadHash: row.payloadHash,
      receivedAt: row.receivedAt,
      processedAt: row.processedAt ?? undefined,
    });
  }

  static toOrmEntity(message: InboxMessage, existing?: InboxMessageOrmEntity): InboxMessageOrmEntity {
    const row = existing ?? new InboxMessageOrmEntity();
    row.messageId = message.messageId;
    row.consumerName = message.consumerName;
    row.payloadHash = message.payloadHash;
    row.receivedAt = message.receivedAt;
    row.processedAt = message.processedAt ?? null;
    return row;
  }
}
