import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { Client } from 'pg';

/**
 * Seção 13 do desafio, "Integração": "migrations e constraints" — e seção 5,
 * restrição 9: "as garantias de unicidade, imutabilidade e não-negatividade
 * descritas na seção 6 devem ser aplicadas NO SCHEMA DO BANCO, não apenas em
 * código de aplicação". Este arquivo é a prova disso: cada teste tenta
 * violar UMA constraint via SQL cru, deliberadamente por FORA do domínio/ORM
 * (nunca `Wallet.debit()`, nunca `WagerTransaction.create()`) — se alguma
 * dessas constraints não existisse no schema, um bug de aplicação futuro, um
 * script de correção manual ou uma segunda aplicação escrevendo nestas
 * tabelas um dia poderiam corromper o dado sem o banco reclamar. É
 * exatamente esse cenário que estes testes descartam.
 *
 * Conecta como `wagering_runtime` — o role real que a aplicação usa em
 * produção (`DATABASE_URL`), não o superuser de migrations — para que os
 * testes de permissão (UPDATE/DELETE/TRUNCATE no ledger) exercitem o grant
 * real, não uma simulação.
 */
const TEST_DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgres://wagering_runtime:runtime_dev_only@localhost:5432/jungle_gaming';

let client: Client;

// Conexão NOVA por teste, não uma única compartilhada pelo arquivo inteiro —
// depois de dezenas de queries sequenciais na mesma conexão (muitas delas
// gerando erro de propósito), o processo Bun (Windows, v1.3.14) travou com
// um segfault nativo no meio da suíte — um bug real do runtime, reproduzido
// de forma determinística, não algo neste código. Isolar por teste também é
// mais correto por si só (nenhum teste depende de estado de conexão de
// outro), então a mudança fica mesmo sem o bug do Bun.
beforeEach(async () => {
  client = new Client({ connectionString: TEST_DATABASE_URL });
  await client.connect();
});

afterEach(async () => {
  await client.end();
});

/** Código SQLSTATE do erro do Postgres — `pg` sempre popula `.code` com o SQLSTATE de 5 dígitos, nunca com o texto da mensagem (que pode mudar entre versões do Postgres). */
function sqlState(error: unknown): string | undefined {
  return (error as { code?: string } | undefined)?.code;
}

const CHECK_VIOLATION = '23514';
const UNIQUE_VIOLATION = '23505';
const NOT_NULL_VIOLATION = '23502';
const PRIMARY_KEY_VIOLATION = '23505'; // PK é implementado como um índice UNIQUE — mesmo SQLSTATE.
const INSUFFICIENT_PRIVILEGE = '42501';

async function expectRejected(query: string, values: unknown[], expectedCode: string): Promise<void> {
  try {
    await client.query(query, values);
    throw new Error(`Esperava que a query fosse rejeitada com SQLSTATE ${expectedCode}, mas ela teve sucesso.`);
  } catch (error) {
    expect(sqlState(error)).toBe(expectedCode);
  }
}

/**
 * Mesma ideia de `expectRejected`, mas para uma Promise já construída (ex.:
 * `insertValidWagerTransaction(...)`), em vez de montar a query aqui. Usa
 * try/catch manual, não `expect(promise).rejects.toMatchObject(...)` do
 * próprio `bun:test` — o matcher `.rejects` travou de forma determinística
 * (timeout de 5s seguido de segfault do processo Bun) quando a rejeição vem
 * de uma query do `pg` sob Bun 1.3.14/Windows; o try/catch manual, usado em
 * todo o resto deste arquivo, nunca apresentou o problema.
 */
async function expectThrows(promise: Promise<unknown>, expectedCode: string): Promise<void> {
  try {
    await promise;
    throw new Error(`Esperava rejeição com SQLSTATE ${expectedCode}, mas a operação teve sucesso.`);
  } catch (error) {
    expect(sqlState(error)).toBe(expectedCode);
  }
}

async function insertValidWallet(overrides: { playerId?: string; currency?: string; balance?: string } = {}): Promise<string> {
  const id = randomUUID();
  // `now()` como literal SQL, nunca um `new Date()` do JS vinculado como
  // parâmetro — foi exatamente essa combinação (parâmetro do tipo Date pro
  // `pg` sob Bun/Windows) que travou o processo Bun com um segfault nativo
  // determinístico durante o desenvolvimento deste arquivo (reproduzido 2x
  // de forma idêntica). Nenhum teste aqui precisa de um timestamp específico
  // controlado pelo JS — `now()` do próprio Postgres serve igual.
  await client.query(
    `INSERT INTO wallets (id, player_id, currency, balance, version, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 1, now(), now())`,
    [id, overrides.playerId ?? `constraint-test-player-${randomUUID()}`, overrides.currency ?? 'BRL', overrides.balance ?? '100.00'],
  );
  return id;
}

async function insertValidWagerTransaction(
  walletId: string,
  playerId: string,
  overrides: Partial<{
    kind: string;
    status: string;
    amount: string;
    referenceExternalTransactionId: string | null;
    failureCode: string | null;
    /** `undefined` (padrão) = `now()`; `null` = força NULL de propósito, para violar o CHECK de status/processed_at. Nunca um `Date` — ver o comentário em `insertValidWallet`. */
    processedAt: null;
  }> = {},
): Promise<string> {
  const id = randomUUID();
  const processedAtLiteral = overrides.processedAt === null ? 'NULL' : 'now()';
  await client.query(
    `INSERT INTO wager_transactions
       (id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id, player_id,
        round_id, game_id, kind, amount, currency, reference_external_transaction_id, created_at,
        status, failure_code, processed_at)
     VALUES ($1, 'provider-constraint-test', $2, $3, 'irrelevant-hash', $4, $5, 'round-1', 'game-1',
             $6, $7, 'BRL', $8, now(), $9, $10, ${processedAtLiteral})`,
    [
      id,
      `ext-${id}`,
      `provider-constraint-test:${id}`,
      walletId,
      playerId,
      overrides.kind ?? 'BET',
      overrides.amount ?? '10.00',
      overrides.referenceExternalTransactionId ?? null,
      overrides.status ?? 'PROCESSED',
      overrides.failureCode ?? null,
    ],
  );
  return id;
}

describe('Constraints do schema — tentativas reais de violação via SQL cru (seção 13, "migrations e constraints")', () => {
  describe('wallets (Migration...010000)', () => {
    it('rejeita saldo negativo (CHECK wallets_balance_non_negative)', async () => {
      await expectRejected(
        `INSERT INTO wallets (id, player_id, currency, balance, version, created_at, updated_at)
         VALUES ($1, $2, 'BRL', -0.01, 1, now(), now())`,
        [randomUUID(), `player-${randomUUID()}`],
        CHECK_VIOLATION,
      );
    });

    it('rejeita version < 1 (CHECK wallets_version_positive)', async () => {
      await expectRejected(
        `INSERT INTO wallets (id, player_id, currency, balance, version, created_at, updated_at)
         VALUES ($1, $2, 'BRL', 0, 0, now(), now())`,
        [randomUUID(), `player-${randomUUID()}`],
        CHECK_VIOLATION,
      );
    });

    it('rejeita uma segunda wallet para o mesmo (player_id, currency) — UNIQUE wallets_player_currency_unique', async () => {
      const playerId = `player-${randomUUID()}`;
      await insertValidWallet({ playerId, currency: 'BRL' });
      await expectRejected(
        `INSERT INTO wallets (id, player_id, currency, balance, version, created_at, updated_at)
         VALUES ($1, $2, 'BRL', 0, 1, now(), now())`,
        [randomUUID(), playerId],
        UNIQUE_VIOLATION,
      );
    });
  });

  describe('wager_transactions (Migration...010100)', () => {
    it('rejeita um kind fora do enum (CHECK wager_transactions_kind_check)', async () => {
      const walletId = await insertValidWallet();
      await expectRejected(
        `INSERT INTO wager_transactions
           (id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id, player_id,
            round_id, game_id, kind, amount, currency, created_at, status, processed_at)
         VALUES ($1, 'p', 'ext-1', 'idem-1', 'hash', $2, 'player-1', 'round-1', 'game-1', 'DEPOSIT', 1, 'BRL', now(), 'PROCESSED', now())`,
        [randomUUID(), walletId],
        CHECK_VIOLATION,
      );
    });

    it('rejeita um status fora do enum (CHECK wager_transactions_status_check)', async () => {
      const walletId = await insertValidWallet();
      await expectRejected(
        `INSERT INTO wager_transactions
           (id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id, player_id,
            round_id, game_id, kind, amount, currency, created_at, status)
         VALUES ($1, 'p', 'ext-1', 'idem-1', 'hash', $2, 'player-1', 'round-1', 'game-1', 'BET', 1, 'BRL', now(), 'CANCELLED')`,
        [randomUUID(), walletId],
        CHECK_VIOLATION,
      );
    });

    it('rejeita amount negativo (CHECK wager_transactions_amount_non_negative)', async () => {
      const walletId = await insertValidWallet();
      await expectThrows(insertValidWagerTransaction(walletId, 'player-1', { amount: '-1.00' }), CHECK_VIOLATION);
    });

    it('rejeita REFUND sem referência (CHECK wager_transactions_reference_required_check)', async () => {
      const walletId = await insertValidWallet();
      await expectThrows(
        insertValidWagerTransaction(walletId, 'player-1', { kind: 'REFUND', referenceExternalTransactionId: null }),
        CHECK_VIOLATION,
      );
    });

    it('rejeita BET com referência (CHECK wager_transactions_reference_required_check, direção oposta)', async () => {
      const walletId = await insertValidWallet();
      await expectThrows(
        insertValidWagerTransaction(walletId, 'player-1', { kind: 'BET', referenceExternalTransactionId: 'some-ref' }),
        CHECK_VIOLATION,
      );
    });

    it('rejeita status REJECTED sem failure_code (CHECK wager_transactions_failure_code_matches_status)', async () => {
      const walletId = await insertValidWallet();
      await expectThrows(
        insertValidWagerTransaction(walletId, 'player-1', { status: 'REJECTED', failureCode: null }),
        CHECK_VIOLATION,
      );
    });

    it('rejeita status PROCESSED com failure_code preenchido (CHECK wager_transactions_failure_code_matches_status, direção oposta)', async () => {
      const walletId = await insertValidWallet();
      await expectThrows(
        insertValidWagerTransaction(walletId, 'player-1', { status: 'PROCESSED', failureCode: 'INSUFFICIENT_BALANCE' }),
        CHECK_VIOLATION,
      );
    });

    it('rejeita status PENDING com processed_at preenchido (CHECK wager_transactions_processed_at_matches_status)', async () => {
      const walletId = await insertValidWallet();
      // `processedAt` omitido = `now()` (o default do helper) — combinado
      // com status PENDING, é exatamente a combinação que o CHECK proíbe.
      await expectThrows(insertValidWagerTransaction(walletId, 'player-1', { status: 'PENDING' }), CHECK_VIOLATION);
    });

    it('rejeita status PROCESSED sem processed_at (CHECK wager_transactions_processed_at_matches_status, direção oposta)', async () => {
      const walletId = await insertValidWallet();
      await expectThrows(
        insertValidWagerTransaction(walletId, 'player-1', { status: 'PROCESSED', processedAt: null }),
        CHECK_VIOLATION,
      );
    });

    it('rejeita (provider_id, external_transaction_id) duplicado — UNIQUE wager_transactions_provider_external_unique', async () => {
      const walletId = await insertValidWallet();
      const externalId = `ext-${randomUUID()}`;
      await client.query(
        `INSERT INTO wager_transactions
           (id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id, player_id,
            round_id, game_id, kind, amount, currency, created_at, status, processed_at)
         VALUES ($1, 'provider-x', $2, $3, 'hash', $4, 'player-1', 'round-1', 'game-1', 'BET', 1, 'BRL', now(), 'PROCESSED', now())`,
        [randomUUID(), externalId, `idem-${randomUUID()}`, walletId],
      );
      await expectRejected(
        `INSERT INTO wager_transactions
           (id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id, player_id,
            round_id, game_id, kind, amount, currency, created_at, status, processed_at)
         VALUES ($1, 'provider-x', $2, $3, 'hash', $4, 'player-1', 'round-1', 'game-1', 'BET', 1, 'BRL', now(), 'PROCESSED', now())`,
        [randomUUID(), externalId, `idem-${randomUUID()}`, walletId],
        UNIQUE_VIOLATION,
      );
    });

    it('rejeita idempotency_key duplicada — UNIQUE wager_transactions_idempotency_key_unique', async () => {
      const walletId = await insertValidWallet();
      const idempotencyKey = `idem-${randomUUID()}`;
      await client.query(
        `INSERT INTO wager_transactions
           (id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id, player_id,
            round_id, game_id, kind, amount, currency, created_at, status, processed_at)
         VALUES ($1, 'provider-x', $2, $3, 'hash', $4, 'player-1', 'round-1', 'game-1', 'BET', 1, 'BRL', now(), 'PROCESSED', now())`,
        [randomUUID(), `ext-${randomUUID()}`, idempotencyKey, walletId],
      );
      await expectRejected(
        `INSERT INTO wager_transactions
           (id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id, player_id,
            round_id, game_id, kind, amount, currency, created_at, status, processed_at)
         VALUES ($1, 'provider-x', $2, $3, 'hash', $4, 'player-1', 'round-1', 'game-1', 'BET', 1, 'BRL', now(), 'PROCESSED', now())`,
        [randomUUID(), `ext-${randomUUID()}`, idempotencyKey, walletId],
        UNIQUE_VIOLATION,
      );
    });
  });

  describe('wallet_ledger_entries (Migration...010200) — o ledger financeiro', () => {
    async function setupWalletAndTransaction(): Promise<{ walletId: string; transactionId: string }> {
      const walletId = await insertValidWallet();
      const transactionId = await insertValidWagerTransaction(walletId, 'player-1');
      return { walletId, transactionId };
    }

    it('rejeita direction fora do enum (CHECK wallet_ledger_entries_direction_check)', async () => {
      const { walletId, transactionId } = await setupWalletAndTransaction();
      await expectRejected(
        `INSERT INTO wallet_ledger_entries
           (id, wallet_id, transaction_id, direction, amount, currency, balance_before, balance_after, created_at)
         VALUES ($1, $2, $3, 'TRANSFER', 10, 'BRL', 100, 90, now())`,
        [randomUUID(), walletId, transactionId],
        CHECK_VIOLATION,
      );
    });

    it('rejeita amount zero ou negativo (CHECK wallet_ledger_entries_amount_positive)', async () => {
      const { walletId, transactionId } = await setupWalletAndTransaction();
      await expectRejected(
        `INSERT INTO wallet_ledger_entries
           (id, wallet_id, transaction_id, direction, amount, currency, balance_before, balance_after, created_at)
         VALUES ($1, $2, $3, 'DEBIT', 0, 'BRL', 100, 100, now())`,
        [randomUUID(), walletId, transactionId],
        CHECK_VIOLATION,
      );
    });

    it('rejeita balance_before/balance_after negativos (CHECK wallet_ledger_entries_balance_non_negative)', async () => {
      const { walletId, transactionId } = await setupWalletAndTransaction();
      await expectRejected(
        `INSERT INTO wallet_ledger_entries
           (id, wallet_id, transaction_id, direction, amount, currency, balance_before, balance_after, created_at)
         VALUES ($1, $2, $3, 'DEBIT', 150, 'BRL', 100, -50, now())`,
        [randomUUID(), walletId, transactionId],
        CHECK_VIOLATION,
      );
    });

    it('rejeita aritmética inconsistente num DEBIT (CHECK wallet_ledger_entries_arithmetic_check)', async () => {
      const { walletId, transactionId } = await setupWalletAndTransaction();
      // 100 - 10 deveria dar 90, não 95 — a linha central do ledger financeiro.
      await expectRejected(
        `INSERT INTO wallet_ledger_entries
           (id, wallet_id, transaction_id, direction, amount, currency, balance_before, balance_after, created_at)
         VALUES ($1, $2, $3, 'DEBIT', 10, 'BRL', 100, 95, now())`,
        [randomUUID(), walletId, transactionId],
        CHECK_VIOLATION,
      );
    });

    it('rejeita aritmética inconsistente num CREDIT (CHECK wallet_ledger_entries_arithmetic_check, direção oposta)', async () => {
      const { walletId, transactionId } = await setupWalletAndTransaction();
      await expectRejected(
        `INSERT INTO wallet_ledger_entries
           (id, wallet_id, transaction_id, direction, amount, currency, balance_before, balance_after, created_at)
         VALUES ($1, $2, $3, 'CREDIT', 10, 'BRL', 100, 105, now())`,
        [randomUUID(), walletId, transactionId],
        CHECK_VIOLATION,
      );
    });

    /**
     * A restrição mais importante da seção 5 (restrição 5: "não sobrescrever
     * nem excluir lançamentos do ledger") — verificada aqui como o GRANT
     * real que a migration 0006 aplica ao role `wagering_runtime`, a mesma
     * conexão usada pelo resto deste arquivo. Um `UPDATE`/`DELETE` vindo de
     * QUALQUER código da aplicação (não só o caminho feliz que "lembra" de
     * nunca fazer isso) falha aqui, no Postgres — não depende de disciplina
     * de code review.
     */
    it('nega UPDATE em wallet_ledger_entries para o role de runtime (permissão, não CHECK)', async () => {
      const { walletId, transactionId } = await setupWalletAndTransaction();
      await client.query(
        `INSERT INTO wallet_ledger_entries
           (id, wallet_id, transaction_id, direction, amount, currency, balance_before, balance_after, created_at)
         VALUES ($1, $2, $3, 'DEBIT', 10, 'BRL', 100, 90, now())`,
        [randomUUID(), walletId, transactionId],
      );
      await expectRejected(`UPDATE wallet_ledger_entries SET amount = 999 WHERE wallet_id = $1`, [walletId], INSUFFICIENT_PRIVILEGE);
    });

    it('nega DELETE em wallet_ledger_entries para o role de runtime (permissão, não CHECK)', async () => {
      const { walletId, transactionId } = await setupWalletAndTransaction();
      await client.query(
        `INSERT INTO wallet_ledger_entries
           (id, wallet_id, transaction_id, direction, amount, currency, balance_before, balance_after, created_at)
         VALUES ($1, $2, $3, 'DEBIT', 10, 'BRL', 100, 90, now())`,
        [randomUUID(), walletId, transactionId],
      );
      await expectRejected(`DELETE FROM wallet_ledger_entries WHERE wallet_id = $1`, [walletId], INSUFFICIENT_PRIVILEGE);
    });

    it('nega TRUNCATE em wallet_ledger_entries para o role de runtime (permissão, não CHECK)', async () => {
      await expectRejected('TRUNCATE wallet_ledger_entries', [], INSUFFICIENT_PRIVILEGE);
    });
  });

  describe('inbox_messages (Migration...010300)', () => {
    it('rejeita uma segunda linha para o mesmo (consumer_name, message_id) — PRIMARY KEY', async () => {
      const messageId = `msg-${randomUUID()}`;
      await client.query(
        `INSERT INTO inbox_messages (consumer_name, message_id, payload_hash, received_at)
         VALUES ('consumer-a', $1, 'hash', now())`,
        [messageId],
      );
      await expectRejected(
        `INSERT INTO inbox_messages (consumer_name, message_id, payload_hash, received_at)
         VALUES ('consumer-a', $1, 'hash-diferente', now())`,
        [messageId],
        PRIMARY_KEY_VIOLATION,
      );
    });

    it('permite o MESMO message_id para consumers DIFERENTES (a PK é composta, não só message_id)', async () => {
      const messageId = `msg-${randomUUID()}`;
      await client.query(
        `INSERT INTO inbox_messages (consumer_name, message_id, payload_hash, received_at)
         VALUES ('consumer-a', $1, 'hash', now())`,
        [messageId],
      );
      // Não deveria lançar — é o caso legítimo de dois consumers distintos
      // recebendo mensagens com o mesmo id de negócio (namespaces diferentes).
      await client.query(
        `INSERT INTO inbox_messages (consumer_name, message_id, payload_hash, received_at)
         VALUES ('consumer-b', $1, 'hash', now())`,
        [messageId],
      );
    });
  });

  describe('outbox_messages (Migration...010400)', () => {
    it('rejeita attempts negativo (CHECK outbox_messages_attempts_non_negative)', async () => {
      await expectRejected(
        `INSERT INTO outbox_messages (id, aggregate_id, event_type, payload, occurred_at, attempts)
         VALUES ($1, 'agg-1', 'SomeEvent', '{}'::jsonb, now(), -1)`,
        [randomUUID()],
        CHECK_VIOLATION,
      );
    });
  });

  describe('NOT NULL — colunas obrigatórias (amostra, não exaustivo)', () => {
    it('rejeita wallet sem player_id', async () => {
      await expectRejected(
        `INSERT INTO wallets (id, currency, balance, version, created_at, updated_at)
         VALUES ($1, 'BRL', 0, 1, now(), now())`,
        [randomUUID()],
        NOT_NULL_VIOLATION,
      );
    });

    it('rejeita wager_transaction sem wallet_id (também violaria a FK, mas NOT NULL barra primeiro)', async () => {
      await expectRejected(
        `INSERT INTO wager_transactions
           (id, provider_id, external_transaction_id, idempotency_key, payload_hash, player_id,
            round_id, game_id, kind, amount, currency, created_at, status, processed_at)
         VALUES ($1, 'p', 'ext-1', 'idem-1', 'hash', 'player-1', 'round-1', 'game-1', 'BET', 1, 'BRL', now(), 'PROCESSED', now())`,
        [randomUUID()],
        NOT_NULL_VIOLATION,
      );
    });
  });
});
