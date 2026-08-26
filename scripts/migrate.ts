import 'reflect-metadata';
import { MikroORM } from '@mikro-orm/postgresql';
import config from '../src/config/mikro-orm.config';

/**
 * Não usamos `mikro-orm migration:up/down` (a CLI oficial) porque ela
 * carrega arquivos `.ts` via `ts-node` por baixo dos panos — uma segunda
 * ferramenta de execução de TypeScript coexistindo com o Bun, que já
 * transpila e roda `.ts` nativamente. Ter dois executores de TS no mesmo
 * projeto é a receita para "funciona no meu ambiente" (versões de
 * `tsconfig` interpretadas de forma sutilmente diferente pelas duas
 * ferramentas). Chamando a API do `Migrator` diretamente, este script roda
 * com `bun run`, o mesmo runtime que executa o resto da aplicação — uma
 * fonte de verdade só.
 */
async function main(): Promise<void> {
  const direction = process.argv[2];
  if (direction !== 'up' && direction !== 'down' && direction !== 'pending') {
    // eslint-disable-next-line no-console
    console.error('Usage: bun run scripts/migrate.ts <up|down|pending>');
    process.exit(1);
  }

  const orm = await MikroORM.init(config);

  try {
    const migrator = orm.getMigrator();

    if (direction === 'pending') {
      const pending = await migrator.getPendingMigrations();
      // eslint-disable-next-line no-console
      console.log(
        pending.length === 0
          ? 'No pending migrations.'
          : `Pending migrations:\n${pending.map((m) => `  - ${m.name}`).join('\n')}`,
      );
      return;
    }

    const executed = direction === 'up' ? await migrator.up() : await migrator.down();
    // eslint-disable-next-line no-console
    console.log(
      executed.length === 0
        ? `No migrations to run ${direction === 'up' ? 'up' : 'down'}.`
        : `Ran ${executed.length} migration(s) ${direction}:\n${executed
            .map((m) => `  - ${m.name}`)
            .join('\n')}`,
    );
  } finally {
    await orm.close(true);
  }
}

main().catch((error: unknown) => {
  // eslint-disable-next-line no-console
  console.error('Migration run failed:', error);
  process.exit(1);
});
