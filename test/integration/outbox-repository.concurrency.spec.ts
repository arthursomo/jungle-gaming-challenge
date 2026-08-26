import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Client } from 'pg';
import { EntityManager, MikroORM } from '@mikro-orm/postgresql';
import { OutboxMessageOrmEntity } from '../../src/infrastructure/persistence/entities/outbox-message.orm-entity';
import { OutboxMessageRepository } from '../../src/infrastructure/persistence/repositories/outbox-message.repository';

const TEST_DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgres://wagering_runtime:runtime_dev_only@localhost:5432/jungle_gaming';

/**
 * URL de ADMIN, separada da conexão sob teste — usada só para o TRUNCATE de
 * limpeza abaixo. `wagering_runtime` (a role que este teste usa pra exercitar
 * o repositório, igual à aplicação em produção) corretamente NÃO tem
 * privilégio de TRUNCATE nem DELETE em `outbox_messages` (migration 0006) —
 * tentei usar a própria conexão do teste para limpar a tabela e o Postgres
 * rejeitou com `permission denied`, o que é o comportamento certo. A limpeza
 * de estado de teste é responsabilidade de infraestrutura de teste, não do
 * código sob teste — por isso usa uma credencial de admin à parte, e nunca
 * a mesma conexão que os testes de fato exercitam.
 */
const ADMIN_DATABASE_URL =
  process.env['MIGRATOR_DATABASE_URL'] ?? 'postgres://postgres:postgres_dev_only@localhost:5432/jungle_gaming';

let orm: MikroORM;
let em: EntityManager;

beforeAll(async () => {
  orm = await MikroORM.init<import('@mikro-orm/postgresql').PostgreSqlDriver>({
    clientUrl: TEST_DATABASE_URL,
    entities: [OutboxMessageOrmEntity],
    discovery: { warnWhenNoEntities: false },
    debug: false,
    pool: { min: 2, max: 10 },
  });
  em = orm.em;

  // claimDue() não tem — nem deveria ter, na interface real — um filtro de
  // escopo por execução de teste: ele reivindica qualquer linha due na
  // tabela inteira. Sem este TRUNCATE, linhas deixadas por OUTRO arquivo de
  // teste (ex.: full-bet-flow.spec.ts, que insere outbox messages e nunca as
  // publica) contaminariam as contagens exatas que este teste verifica.
  const adminClient = new Client({ connectionString: ADMIN_DATABASE_URL });
  await adminClient.connect();
  await adminClient.query('TRUNCATE outbox_messages');
  await adminClient.end();
});

afterAll(async () => {
  await orm.close(true);
});

describe('OutboxMessageRepository — dois publishers concorrentes (Postgres real)', () => {
  it('claimDue() com SKIP LOCKED nunca deixa dois publishers pegarem a mesma linha', async () => {
    const runId = randomUUID();
    const now = new Date();

    const makeRow = (n: number): OutboxMessageOrmEntity => {
      const row = new OutboxMessageOrmEntity();
      row.id = randomUUID();
      row.aggregateId = `aggregate-${runId}-${n}`;
      row.eventType = 'TestEvent';
      row.payload = { runId, n };
      row.occurredAt = now;
      row.attempts = 0;
      return row;
    };

    const setupEm = em.fork();
    setupEm.persist([makeRow(1), makeRow(2), makeRow(3), makeRow(4)]);
    await setupEm.flush();

    const repo = new OutboxMessageRepository();

    // Sincronização via promises para forçar o interleaving real das duas
    // transações — sem isso, `await` sequencial nunca provaria concorrência
    // de verdade. Usamos `em.transactional()` (a API oficialmente suportada
    // para transações, com binding de conexão garantido) em vez de
    // `begin()`/`commit()` manual: numa investigação anterior descobri que
    // `begin()` isolado, seguido de chamadas em `em`s "soltos", pode acabar
    // resolvendo pra conexões diferentes do pool entre chamadas — o que
    // faria o lock parecer liberado antes da hora. `transactional()` garante
    // que todo o callback roda presa à mesma conexão do início ao fim.
    let resolveAHasClaimed!: () => void;
    const aHasClaimed = new Promise<void>((resolve) => {
      resolveAHasClaimed = resolve;
    });
    let resolveBHasClaimed!: () => void;
    const bHasClaimed = new Promise<void>((resolve) => {
      resolveBHasClaimed = resolve;
    });

    const runA = em.fork({ clear: true }).transactional(async (trxEm) => {
      const claimed = await repo.claimDue(trxEm, 2, new Date());
      resolveAHasClaimed();
      // Mantém a transação (e o lock) aberta até B também ter tentado
      // reivindicar — é essa janela sobreposta que o teste precisa provar.
      await bHasClaimed;
      return claimed;
    });

    const runB = em.fork({ clear: true }).transactional(async (trxEm) => {
      await aHasClaimed;
      const claimed = await repo.claimDue(trxEm, 4, new Date());
      resolveBHasClaimed();
      return claimed;
    });

    const [claimedByA, claimedByB] = await Promise.all([runA, runB]);

    expect(claimedByA).toHaveLength(2);
    expect(claimedByB).toHaveLength(2);

    const idsFromA = claimedByA.map((m) => m.id).sort();
    const idsFromB = claimedByB.map((m) => m.id).sort();

    // O teste central: nenhuma linha reivindicada por A também foi
    // reivindicada por B.
    const intersection = idsFromA.filter((id) => idsFromB.includes(id));
    expect(intersection).toHaveLength(0);

    // E, juntas, as duas reivindicações cobrem exatamente as 4 linhas due.
    const allClaimedIds = [...idsFromA, ...idsFromB].sort();
    const verifyEm = em.fork();
    const allDueRows = await verifyEm.find(OutboxMessageOrmEntity, {
      aggregateId: { $like: `aggregate-${runId}-%` },
    });
    expect(allClaimedIds).toEqual(allDueRows.map((r) => r.id).sort());
  });
});
