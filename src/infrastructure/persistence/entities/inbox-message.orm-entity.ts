import { Entity, PrimaryKey, Property } from '@mikro-orm/core';

/**
 * Chave primária composta — dois `@PrimaryKey()`, sem `id` substituto. É a
 * mesma decisão já justificada na entidade de domínio e na migration: a
 * unicidade de `(consumer_name, message_id)` PRECISA ser a chave primária
 * real da tabela, não uma constraint unique adicional sobre um `id` que
 * ninguém usa para nada.
 */
@Entity({ tableName: 'inbox_messages' })
export class InboxMessageOrmEntity {
  @PrimaryKey({ fieldName: 'consumer_name', type: 'string' })
  consumerName!: string;

  @PrimaryKey({ fieldName: 'message_id', type: 'string' })
  messageId!: string;

  @Property({ fieldName: 'payload_hash', type: 'string' })
  payloadHash!: string;

  @Property({ fieldName: 'received_at' })
  receivedAt!: Date;

  @Property({ fieldName: 'processed_at', nullable: true })
  processedAt?: Date | null;
}
