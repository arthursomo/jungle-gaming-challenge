import { Migration } from '@mikro-orm/migrations';

/**
 * `payload` é JSONB, não JSON: precisamos que o Postgres consiga indexar e
 * (potencialmente, no futuro) consultar dentro do payload sem custo de
 * reparse a cada leitura — JSONB armazena em formato binário decomposto.
 * Não criamos nenhum índice GIN sobre o payload agora (não há necessidade
 * de consulta por conteúdo do evento hoje), mas escolher JSONB desde já
 * evita uma migration de conversão de tipo depois, que em uma tabela de
 * outbox que cresce rápido pode ser cara.
 */
export class Migration20260826010400 extends Migration {
  override up(): void {
    this.addSql(`
      CREATE TABLE outbox_messages (
        id               UUID PRIMARY KEY,
        aggregate_id     TEXT NOT NULL,
        event_type       TEXT NOT NULL,
        payload          JSONB NOT NULL,
        occurred_at      TIMESTAMPTZ NOT NULL,
        attempts         INTEGER NOT NULL DEFAULT 0,
        next_attempt_at  TIMESTAMPTZ NULL,
        published_at     TIMESTAMPTZ NULL,

        CONSTRAINT outbox_messages_attempts_non_negative CHECK (attempts >= 0)
      );
    `);

    // Índice PARCIAL — só cobre `published_at IS NULL`, ou seja, exatamente
    // as linhas que o worker de publicação varre com
    // `SELECT ... WHERE published_at IS NULL AND (next_attempt_at IS NULL OR next_attempt_at <= now()) FOR UPDATE SKIP LOCKED`.
    // Numa tabela de outbox que só cresce (linhas publicadas nunca são
    // reprocessadas), um índice completo em `published_at` ficaria cada vez
    // mais dominado por entradas já publicadas que a query nunca olha de
    // novo — o parcial mantém o índice do tamanho da fila de trabalho real,
    // não do histórico inteiro.
    this.addSql(`
      CREATE INDEX outbox_messages_pending_idx
        ON outbox_messages (next_attempt_at)
        WHERE published_at IS NULL;
    `);
  }

  override down(): void {
    this.addSql('DROP TABLE IF EXISTS outbox_messages CASCADE;');
  }
}
