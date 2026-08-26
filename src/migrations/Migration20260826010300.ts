import { Migration } from '@mikro-orm/migrations';

/**
 * Chave primária composta (consumer_name, message_id) em vez de um `id`
 * substituto: é exatamente essa constraint — não um `Set` em memória, não
 * um cache — que faz "não processar a mesma mensagem duas vezes" ser
 * verdade mesmo com múltiplas instâncias da aplicação lendo a mesma fila
 * (seção 5, restrição 2; seção 8, cenário de 50 mensagens idênticas).
 */
export class Migration20260826010300 extends Migration {
  override up(): void {
    this.addSql(`
      CREATE TABLE inbox_messages (
        consumer_name  TEXT NOT NULL,
        message_id     TEXT NOT NULL,
        payload_hash   TEXT NOT NULL,
        received_at    TIMESTAMPTZ NOT NULL,
        processed_at   TIMESTAMPTZ NULL,

        PRIMARY KEY (consumer_name, message_id)
      );
    `);
  }

  override down(): void {
    this.addSql('DROP TABLE IF EXISTS inbox_messages CASCADE;');
  }
}
