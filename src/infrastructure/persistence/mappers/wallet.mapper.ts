import { Money } from '../../../domain/money/money';
import { Wallet, WalletState } from '../../../domain/wallet/wallet';
import { WalletOrmEntity } from '../entities/wallet.orm-entity';

/**
 * Única ponte entre `Wallet` (domínio) e `WalletOrmEntity` (persistência).
 * Nenhuma outra classe deveria construir um `WalletOrmEntity` a partir de um
 * `Wallet`, nem vice-versa — centralizar isso aqui é o que garante que, se
 * um campo novo for adicionado a qualquer um dos dois lados, existe exatamente
 * UM lugar para atualizar, e o `tsc` avisa se o mapeamento ficar incompleto
 * (o objeto literal tipado como `WalletState` não compila se faltar campo).
 */
export class WalletMapper {
  static toDomain(row: WalletOrmEntity): Wallet {
    const state: WalletState = {
      id: row.id,
      playerId: row.playerId,
      currency: row.currency,
      // Money.fromDecimal(), não Money.from(): o valor já passou pela
      // validação de escrita (constraints do banco + Money.from() na
      // criação); revalidar o formato de string na leitura seria trabalho
      // redundante em todo SELECT.
      balance: Money.fromDecimal(row.balance, row.currency),
      version: row.version,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
    return Wallet.rehydrate(state);
  }

  /**
   * `existing`, quando informado, é a entidade JÁ GERENCIADA pelo
   * EntityManager desta transação (obtida via `em.findOne(..., { lockMode:
   * PESSIMISTIC_WRITE })` no repositório) — atualizamos seus campos em vez
   * de criar uma instância nova, para que o MikroORM gere um UPDATE da
   * linha travada, não um INSERT/upsert desconectado do lock.
   */
  static toOrmEntity(wallet: Wallet, existing?: WalletOrmEntity): WalletOrmEntity {
    const row = existing ?? new WalletOrmEntity();
    row.id = wallet.id;
    row.playerId = wallet.playerId;
    row.currency = wallet.currency;
    row.balance = wallet.balance.toJSON().amount;
    row.version = wallet.version;
    row.createdAt = wallet.createdAt;
    row.updatedAt = wallet.updatedAt;
    return row;
  }
}
