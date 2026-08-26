import { Entity, PrimaryKey, Property } from '@mikro-orm/core';

/**
 * Sem `@ManyToOne` para `wallet_id`/`transaction_id` — só os IDs crus, como
 * `string`. Modelar como relação navegável do MikroORM incentivaria o
 * padrão `entry.wallet.balance`, que carrega o agregado Wallet inteiro só
 * pra ler um campo, quando quase sempre já temos a Wallet em mãos (é ela
 * quem PRODUZ o lançamento, via `wallet.debit()`/`credit()`). Agregados se
 * referenciam por ID, não por grafo de objetos — a integridade referencial
 * de verdade já é a FK no schema (migration 0003), não a navegação do ORM.
 */
@Entity({ tableName: 'wallet_ledger_entries' })
export class WalletLedgerEntryOrmEntity {
  @PrimaryKey({ type: 'uuid' })
  id!: string;

  @Property({ fieldName: 'wallet_id', type: 'uuid' })
  walletId!: string;

  @Property({ fieldName: 'transaction_id', type: 'uuid' })
  transactionId!: string;

  @Property({ type: 'string' })
  direction!: string;

  @Property({ type: 'string', columnType: 'numeric(19,2)' })
  amount!: string;

  @Property({ type: 'string', length: 3 })
  currency!: string;

  @Property({ fieldName: 'balance_before', type: 'string', columnType: 'numeric(19,2)' })
  balanceBefore!: string;

  @Property({ fieldName: 'balance_after', type: 'string', columnType: 'numeric(19,2)' })
  balanceAfter!: string;

  @Property({ fieldName: 'created_at' })
  createdAt!: Date;
}
