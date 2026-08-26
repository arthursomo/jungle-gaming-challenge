import { defineConfig } from '@mikro-orm/postgresql';
import { WalletOrmEntity } from './entities/wallet.orm-entity';
import { WagerTransactionOrmEntity } from './entities/wager-transaction.orm-entity';
import { WalletLedgerEntryOrmEntity } from './entities/wallet-ledger-entry.orm-entity';
import { InboxMessageOrmEntity } from './entities/inbox-message.orm-entity';
import { OutboxMessageOrmEntity } from './entities/outbox-message.orm-entity';

/**
 * Config usada pela APLICAÇÃO em runtime (`MikroOrmModule.forRoot()` em
 * `persistence.module.ts`) — conecta com `DATABASE_URL`, o role restrito
 * `wagering_runtime` (migration 0006). Nunca usada pela CLI de migrations:
 * essa é `src/config/mikro-orm.config.ts`, que conecta com
 * `MIGRATOR_DATABASE_URL` (superuser, só ele pode alterar schema). Separar
 * os dois arquivos é o que torna a restrição de "ledger append-only" real —
 * a aplicação literalmente não tem `UPDATE`/`DELETE` em
 * `wallet_ledger_entries` na conexão que usa.
 *
 * Sem bloco `migrations`: a aplicação nunca aplica migration nenhuma em
 * runtime — isso é exclusivamente `scripts/migrate.ts`, rodado como serviço
 * `migrate` one-shot no `docker-compose.yml`, antes de qualquer réplica da
 * app subir.
 */
export function buildRuntimeMikroOrmOptions() {
  return defineConfig({
    clientUrl:
      process.env['DATABASE_URL'] ??
      'postgres://wagering_runtime:runtime_dev_only@localhost:5432/jungle_gaming',
    entities: [
      WalletOrmEntity,
      WagerTransactionOrmEntity,
      WalletLedgerEntryOrmEntity,
      InboxMessageOrmEntity,
      OutboxMessageOrmEntity,
    ],
    discovery: { warnWhenNoEntities: false },
    debug: process.env['NODE_ENV'] !== 'production',
  });
}
