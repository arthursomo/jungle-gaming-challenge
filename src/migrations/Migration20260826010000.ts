import { Migration } from '@mikro-orm/migrations';

/**
 * `balance` e `version` nunca são nulos — toda wallet nasce com um valor
 * (mesmo que zero) e version=1 (ver Wallet.open() no domínio). O CHECK de
 * saldo não-negativo é a última linha de defesa contra "lost update": mesmo
 * que, por algum bug futuro, o lock pessimista falhe e duas transações
 * calculem um saldo negativo, o INSERT/UPDATE seria rejeitado pelo próprio
 * Postgres antes de corromper o dado.
 */
export class Migration20260826010000 extends Migration {
  override up(): void {
    this.addSql(`
      CREATE TABLE wallets (
        id           UUID PRIMARY KEY,
        player_id    TEXT NOT NULL,
        currency     CHAR(3) NOT NULL,
        balance      NUMERIC(19, 2) NOT NULL,
        version      INTEGER NOT NULL,
        created_at   TIMESTAMPTZ NOT NULL,
        updated_at   TIMESTAMPTZ NOT NULL,

        CONSTRAINT wallets_balance_non_negative CHECK (balance >= 0),
        CONSTRAINT wallets_version_positive CHECK (version >= 1)
      );
    `);

    // Um jogador tem, no máximo, uma wallet por moeda — é a constraint que
    // torna "não existe wallet duplicada" uma garantia do banco, não uma
    // esperança de que o use case sempre lembre de checar antes de criar.
    this.addSql(`
      CREATE UNIQUE INDEX wallets_player_currency_unique
        ON wallets (player_id, currency);
    `);
  }

  override down(): void {
    this.addSql('DROP TABLE IF EXISTS wallets CASCADE;');
  }
}
