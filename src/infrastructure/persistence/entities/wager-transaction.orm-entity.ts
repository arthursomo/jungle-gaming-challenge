import { Entity, PrimaryKey, Property } from '@mikro-orm/core';

/**
 * `kind`, `status` e `failureCode` são mapeados como `string` puro, não como
 * enum nativo do MikroORM/Postgres — de propósito, para espelhar a decisão
 * já tomada na migration (TEXT + CHECK constraint, não `CREATE TYPE ... AS
 * ENUM`). Um enum nativo do Postgres exige uma migration de ALTER TYPE
 * pesada para adicionar um valor novo; TEXT + CHECK troca um pouco de
 * validação "gratuita" do tipo por migrations mais simples — e a validação
 * real, de qualquer forma, já é feita duas vezes (domínio + CHECK), então o
 * enum nativo seria uma terceira camada redundante.
 */
@Entity({ tableName: 'wager_transactions' })
export class WagerTransactionOrmEntity {
  @PrimaryKey({ type: 'uuid' })
  id!: string;

  @Property({ fieldName: 'provider_id', type: 'string' })
  providerId!: string;

  @Property({ fieldName: 'external_transaction_id', type: 'string' })
  externalTransactionId!: string;

  @Property({ fieldName: 'idempotency_key', type: 'string' })
  idempotencyKey!: string;

  @Property({ fieldName: 'payload_hash', type: 'string' })
  payloadHash!: string;

  @Property({ fieldName: 'wallet_id', type: 'uuid' })
  walletId!: string;

  @Property({ fieldName: 'player_id', type: 'string' })
  playerId!: string;

  @Property({ fieldName: 'round_id', type: 'string' })
  roundId!: string;

  @Property({ fieldName: 'game_id', type: 'string' })
  gameId!: string;

  @Property({ type: 'string' })
  kind!: string;

  @Property({ type: 'string', columnType: 'numeric(19,2)' })
  amount!: string;

  @Property({ type: 'string', length: 3 })
  currency!: string;

  @Property({ fieldName: 'reference_external_transaction_id', type: 'string', nullable: true })
  referenceExternalTransactionId?: string | null;

  @Property({ fieldName: 'created_at' })
  createdAt!: Date;

  @Property({ type: 'string' })
  status!: string;

  @Property({ fieldName: 'reference_transaction_id', type: 'uuid', nullable: true })
  referenceTransactionId?: string | null;

  @Property({ fieldName: 'failure_code', type: 'string', nullable: true })
  failureCode?: string | null;

  @Property({ fieldName: 'processed_at', nullable: true })
  processedAt?: Date | null;
}
