import { Migration } from '@mikro-orm/migrations';

/**
 * As duas constraints UNIQUE (provider_id+external_transaction_id, e
 * idempotency_key) são o mecanismo REAL de idempotência sob concorrência —
 * não um "SELECT antes de INSERT" na aplicação, que tem uma race condition
 * clássica entre o SELECT e o INSERT. Sob concorrência, é a violação dessas
 * constraints (capturada pelo use case) que decide "isso é um replay ou um
 * conflito", não uma checagem em memória.
 */
export class Migration20260826010100 extends Migration {
  override up(): void {
    this.addSql(`
      CREATE TABLE wager_transactions (
        id                                 UUID PRIMARY KEY,
        provider_id                        TEXT NOT NULL,
        external_transaction_id            TEXT NOT NULL,
        idempotency_key                    TEXT NOT NULL,
        payload_hash                       TEXT NOT NULL,
        wallet_id                          UUID NOT NULL REFERENCES wallets (id),
        player_id                          TEXT NOT NULL,
        round_id                           TEXT NOT NULL,
        game_id                            TEXT NOT NULL,
        kind                                TEXT NOT NULL,
        amount                             NUMERIC(19, 2) NOT NULL,
        currency                           CHAR(3) NOT NULL,
        reference_external_transaction_id  TEXT NULL,
        created_at                         TIMESTAMPTZ NOT NULL,
        status                             TEXT NOT NULL,
        -- Auto-referência: aponta para a WagerTransaction que este REFUND/ROLLBACK
        -- efetivamente reverteu, resolvida no momento do processamento.
        reference_transaction_id           UUID NULL REFERENCES wager_transactions (id),
        failure_code                       TEXT NULL,
        processed_at                       TIMESTAMPTZ NULL,

        CONSTRAINT wager_transactions_kind_check
          CHECK (kind IN ('OPENING', 'BET', 'WIN', 'LOSS', 'REFUND', 'ROLLBACK')),

        CONSTRAINT wager_transactions_status_check
          CHECK (status IN ('PENDING', 'PENDING_REFERENCE', 'PROCESSED', 'REJECTED', 'FAILED')),

        CONSTRAINT wager_transactions_amount_non_negative CHECK (amount >= 0),

        -- Espelha, no schema, a mesma regra que WagerTransaction.create() já
        -- valida em memória (regra 1, seção 7): REFUND/ROLLBACK exigem
        -- referência; os demais kinds não a aceitam. Não confiamos só na
        -- aplicação porque uma migration futura, um script de correção manual
        -- ou uma segunda aplicação que escreva nesta tabela um dia também
        -- precisam respeitar essa regra — o schema não deveria depender de
        -- todo caminho de escrita lembrar da mesma validação.
        CONSTRAINT wager_transactions_reference_required_check CHECK (
          (kind IN ('REFUND', 'ROLLBACK') AND reference_external_transaction_id IS NOT NULL)
          OR
          (kind NOT IN ('REFUND', 'ROLLBACK') AND reference_external_transaction_id IS NULL)
        ),

        -- failure_code só faz sentido (e é obrigatório) em estados terminais
        -- de insucesso; processed_at só faz sentido em qualquer estado terminal.
        CONSTRAINT wager_transactions_failure_code_matches_status CHECK (
          (status IN ('REJECTED', 'FAILED') AND failure_code IS NOT NULL)
          OR
          (status NOT IN ('REJECTED', 'FAILED') AND failure_code IS NULL)
        ),
        CONSTRAINT wager_transactions_processed_at_matches_status CHECK (
          (status IN ('PROCESSED', 'REJECTED', 'FAILED') AND processed_at IS NOT NULL)
          OR
          (status IN ('PENDING', 'PENDING_REFERENCE') AND processed_at IS NULL)
        )
      );
    `);

    this.addSql(`
      CREATE UNIQUE INDEX wager_transactions_provider_external_unique
        ON wager_transactions (provider_id, external_transaction_id);
    `);
    this.addSql(`
      CREATE UNIQUE INDEX wager_transactions_idempotency_key_unique
        ON wager_transactions (idempotency_key);
    `);

    // Índice usado pelo endpoint de consulta de status por wallet (seção 9)
    // e pelo cálculo de reconciliação por wallet (seção 10).
    this.addSql(`
      CREATE INDEX wager_transactions_wallet_status_idx
        ON wager_transactions (wallet_id, status);
    `);

    // Índice parcial: só indexa as linhas que o worker de reprocessamento de
    // PENDING_REFERENCE (seção 7.1) realmente varre. Um índice parcial aqui é
    // muito menor que um índice completo em `status` — a maioria das linhas,
    // em regime, está em PROCESSED, não em PENDING_REFERENCE.
    this.addSql(`
      CREATE INDEX wager_transactions_pending_reference_idx
        ON wager_transactions (created_at)
        WHERE status = 'PENDING_REFERENCE';
    `);
  }

  override down(): void {
    this.addSql('DROP TABLE IF EXISTS wager_transactions CASCADE;');
  }
}
