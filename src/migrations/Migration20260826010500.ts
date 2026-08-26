import { Migration } from '@mikro-orm/migrations';

/**
 * Esta migration é o motivo pelo qual a aplicação em runtime NUNCA se
 * conecta com o mesmo usuário que roda as migrations (ver
 * src/config/mikro-orm.config.ts). Sem essa separação, "o ledger é
 * append-only" seria só uma frase no código-fonte que qualquer bug — ou
 * qualquer query manual de "correção rápida" um dia — poderia violar.
 * Com ela, um UPDATE ou DELETE em `wallet_ledger_entries` feito pela
 * aplicação falha no próprio Postgres, não numa revisão de código.
 *
 * A senha vem de `RUNTIME_DB_PASSWORD` (nunca hardcoded) e é escapada à mão
 * (aspas simples duplicadas — escaping padrão de string literal do SQL)
 * antes de entrar na query. Isso é aceitável aqui porque o valor é uma
 * credencial de configuração controlada pelo operador (via `.env`), não
 * entrada de um usuário final — o mesmo valor, se viesse de um formulário
 * HTTP, exigiria parametrização de verdade, não string interpolation.
 * Em produção, a rotação dessa senha seria um passo de bootstrap de
 * infraestrutura (ex.: Secrets Manager), não uma migration versionada no
 * git — uma migration reflete estrutura, não segredos.
 */
export class Migration20260826010500 extends Migration {
  private static escapeSqlLiteral(value: string): string {
    return value.replace(/'/g, "''");
  }

  override up(): void {
    const password = Migration20260826010500.escapeSqlLiteral(
      process.env['RUNTIME_DB_PASSWORD'] ?? 'wagering_runtime_dev_only',
    );

    this.addSql(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'wagering_runtime') THEN
          CREATE ROLE wagering_runtime WITH LOGIN PASSWORD '${password}';
        END IF;
      END
      $$;
    `);

    // GRANT CONNECT precisa do nome do banco atual, resolvido em runtime via
    // format(%I, ...) — não hardcoded, porque o nome do banco muda entre
    // dev/test/CI (ver .env.example).
    this.addSql(`
      DO $$
      BEGIN
        EXECUTE format('GRANT CONNECT ON DATABASE %I TO wagering_runtime', current_database());
      END
      $$;
    `);

    this.addSql('GRANT USAGE ON SCHEMA public TO wagering_runtime;');

    // Tabelas com ciclo de vida normal de update (status, saldo, contadores).
    this.addSql(`
      GRANT SELECT, INSERT, UPDATE ON
        wallets,
        wager_transactions,
        inbox_messages,
        outbox_messages
      TO wagering_runtime;
    `);

    // A restrição real: SELECT e INSERT, ponto. Sem UPDATE, sem DELETE.
    this.addSql('GRANT SELECT, INSERT ON wallet_ledger_entries TO wagering_runtime;');
  }

  override down(): void {
    this.addSql(`
      REVOKE ALL PRIVILEGES ON
        wallets,
        wager_transactions,
        wallet_ledger_entries,
        inbox_messages,
        outbox_messages
      FROM wagering_runtime;
    `);
    this.addSql('REVOKE USAGE ON SCHEMA public FROM wagering_runtime;');
    this.addSql(`
      DO $$
      BEGIN
        EXECUTE format('REVOKE CONNECT ON DATABASE %I FROM wagering_runtime', current_database());
      END
      $$;
    `);
    this.addSql('DROP ROLE IF EXISTS wagering_runtime;');
  }
}
