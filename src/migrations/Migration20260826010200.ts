import { Migration } from '@mikro-orm/migrations';

/**
 * O CHECK de aritmética aqui duplica, no banco, a mesma validação que
 * `WalletLedgerEntry.create()` já faz em memória (defesa em profundidade
 * deliberada — ver o comentário na entidade de domínio). Para um ledger
 * financeiro, "a aplicação valida certo" não é suficiente sozinho: o
 * schema deveria ser incapaz de armazenar um lançamento cuja aritmética não
 * fecha, mesmo que um bug futuro, uma migration de correção mal escrita ou
 * um INSERT manual em produção tentasse.
 *
 * A restrição de "somente inserção" (seção 5) É APLICADA de verdade aqui —
 * não é comentário, é grant: a migration 0006 revoga UPDATE/DELETE nesta
 * tabela para o role de runtime da aplicação.
 */
export class Migration20260826010200 extends Migration {
  override up(): void {
    this.addSql(`
      CREATE TABLE wallet_ledger_entries (
        id              UUID PRIMARY KEY,
        wallet_id       UUID NOT NULL REFERENCES wallets (id),
        transaction_id  UUID NOT NULL REFERENCES wager_transactions (id),
        direction       TEXT NOT NULL,
        amount          NUMERIC(19, 2) NOT NULL,
        currency        CHAR(3) NOT NULL,
        balance_before  NUMERIC(19, 2) NOT NULL,
        balance_after   NUMERIC(19, 2) NOT NULL,
        created_at      TIMESTAMPTZ NOT NULL,

        CONSTRAINT wallet_ledger_entries_direction_check
          CHECK (direction IN ('DEBIT', 'CREDIT')),

        -- Magnitude do lançamento é sempre estritamente positiva — o sinal
        -- vive em "direction", não no valor (mesma regra de Wallet.debit()/
        -- credit(), que rejeitam Money zero ou negativo).
        CONSTRAINT wallet_ledger_entries_amount_positive CHECK (amount > 0),

        CONSTRAINT wallet_ledger_entries_balance_non_negative
          CHECK (balance_before >= 0 AND balance_after >= 0),

        CONSTRAINT wallet_ledger_entries_arithmetic_check CHECK (
          (direction = 'DEBIT'  AND balance_after = balance_before - amount)
          OR
          (direction = 'CREDIT' AND balance_after = balance_before + amount)
        )
      );
    `);

    // Toda consulta de "histórico da wallet" e toda reconciliação (seção 10)
    // filtra por wallet_id ordenando por created_at.
    this.addSql(`
      CREATE INDEX wallet_ledger_entries_wallet_created_idx
        ON wallet_ledger_entries (wallet_id, created_at);
    `);

    // Índice de apoio para achar rapidamente o(s) lançamento(s) que uma
    // WagerTransaction específica produziu (debug, auditoria, testes de
    // integração que verificam "exatamente um lançamento por transação").
    this.addSql(`
      CREATE INDEX wallet_ledger_entries_transaction_idx
        ON wallet_ledger_entries (transaction_id);
    `);
  }

  override down(): void {
    this.addSql('DROP TABLE IF EXISTS wallet_ledger_entries CASCADE;');
  }
}
