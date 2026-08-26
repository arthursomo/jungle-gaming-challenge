import { defineConfig } from '@mikro-orm/postgresql';

/**
 * Config usada SOMENTE pela CLI (`mikro-orm migration:*`). Conecta com
 * `MIGRATOR_DATABASE_URL` — um role com privilégio de DDL (criar tabelas,
 * roles, grants). O app em runtime NUNCA usa este arquivo; ele usa
 * `buildRuntimeMikroOrmOptions()` (src/infrastructure/persistence/mikro-orm-runtime.config.ts),
 * que conecta com `DATABASE_URL`, um role deliberadamente mais restrito
 * (ver migration 0006 — sem UPDATE/DELETE em wallet_ledger_entries).
 * Separar os dois é o que torna a restrição de "ledger append-only" real em
 * vez de apenas uma convenção de código que alguém pode ignorar por engano.
 */
export default defineConfig({
  clientUrl:
    process.env['MIGRATOR_DATABASE_URL'] ??
    'postgres://postgres:postgres_dev_only@localhost:5432/jungle_gaming',

  // Migrations são escritas à mão (SQL puro via addSql), não geradas por
  // diff de entidades decoradas — precisamos de controle total sobre CHECK
  // constraints, índices parciais e GRANT/REVOKE, que o gerador de diff do
  // MikroORM não expressa. `entities` fica vazio de propósito, e por isso
  // desligamos o warning (que o MikroORM trata como erro fatal) de "nenhuma
  // entidade encontrada" — ele assume, por padrão, que todo projeto usa
  // entidades decoradas para tudo, o que não é o nosso caso aqui.
  entities: [],
  discovery: {
    warnWhenNoEntities: false,
  },

  migrations: {
    path: './dist/migrations',
    pathTs: './src/migrations',
    tableName: 'mikro_orm_migrations',
    transactional: true,
    // allOrNothing: se uma migration no batch falhar, desfaz o batch inteiro
    // em vez de deixar o schema num estado parcialmente aplicado.
    allOrNothing: true,
    emit: 'ts',
  },

  debug: process.env['NODE_ENV'] !== 'production',
});
