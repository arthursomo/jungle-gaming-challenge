import { Entity, PrimaryKey, Property } from '@mikro-orm/core';

/**
 * Modelo de persistência PURO. Nunca é usado fora de
 * `src/infrastructure/persistence/` — nenhum use case, controller ou classe
 * de domínio importa isto diretamente. É exatamente essa separação que
 * cumpre a exigência da seção 4: "o domínio não depende de tipos monetários
 * do ORM nem de decorators do NestJS". `WalletMapper` é a única ponte entre
 * este arquivo e `Wallet` (domínio).
 *
 * `balance` é mapeado como `string`, não `number` — mesmo sendo uma coluna
 * NUMERIC no Postgres. Se deixássemos o MikroORM converter para `number` do
 * JS, qualquer valor monetário passaria por um arredondamento de ponto
 * flutuante binário na travessia do driver, o que é exatamente o problema
 * que a classe `Money` do domínio existe para eliminar. Manter como string
 * do banco até a memória, e só então construir um `Decimal` via
 * `Money.fromDecimal()`, preserva a precisão em toda a cadeia.
 */
@Entity({ tableName: 'wallets' })
export class WalletOrmEntity {
  @PrimaryKey({ type: 'uuid' })
  id!: string;

  @Property({ fieldName: 'player_id', type: 'string' })
  playerId!: string;

  @Property({ type: 'string', length: 3 })
  currency!: string;

  @Property({ type: 'string', columnType: 'numeric(19,2)' })
  balance!: string;

  @Property({ type: 'number' })
  version!: number;

  @Property({ fieldName: 'created_at' })
  createdAt!: Date;

  @Property({ fieldName: 'updated_at' })
  updatedAt!: Date;
}
