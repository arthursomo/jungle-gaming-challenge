import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'bun:test';

/**
 * Smoke test complementar à suíte principal de concorrência (que simula
 * múltiplas instâncias no mesmo processo, contra Postgres/LocalStack reais —
 * ver o comentário em `fifty-parallel-identical-requests.spec.ts` sobre por
 * que isso já prova a garantia real, que é inteiramente do banco). Este
 * arquivo é a demonstração LITERAL de "≥3 processos/instâncias reais"
 * (seção 13, item 4): bate HTTP de verdade nos 3 containers `app`/`app-2`/
 * `app-3` do `docker-compose.yml`, cada um seu próprio processo Node, seu
 * próprio pool de conexões, sem nada compartilhado em memória.
 *
 * PRÉ-REQUISITO — não faz parte do `bun test` nem do `test:concurrency`
 * padrão: precisa dos 3 containers de verdade rodando primeiro:
 *
 *   docker compose up -d postgres localstack migrate app app-2 app-3
 *
 * Sem isso, os testes abaixo falham na checagem de `beforeAll` com uma
 * mensagem clara (não um "connection refused" críptico).
 */
const INSTANCES = [
  { name: 'app', baseUrl: process.env['APP_URL'] ?? 'http://localhost:3000' },
  { name: 'app-2', baseUrl: process.env['APP2_URL'] ?? 'http://localhost:3001' },
  { name: 'app-3', baseUrl: process.env['APP3_URL'] ?? 'http://localhost:3002' },
];

async function isReachable(baseUrl: string): Promise<boolean> {
  try {
    const response = await fetch(`${baseUrl}/health/live`, { signal: AbortSignal.timeout(3000) });
    return response.ok;
  } catch {
    return false;
  }
}

beforeAll(async () => {
  const reachability = await Promise.all(INSTANCES.map((instance) => isReachable(instance.baseUrl)));
  const unreachable = INSTANCES.filter((_, index) => !reachability[index]);

  if (unreachable.length > 0) {
    throw new Error(
      `Instância(s) inalcançável(is): ${unreachable.map((i) => `${i.name} (${i.baseUrl})`).join(', ')}. ` +
        'Suba os 3 containers reais antes de rodar este smoke test: ' +
        '"docker compose up -d postgres localstack migrate app app-2 app-3".',
    );
  }
});

describe('Seção 13.4 (smoke) — 3 instâncias reais (containers Docker separados)', () => {
  it('idempotência sobrevive a 3 processos separados recebendo a mesma operação ao mesmo tempo', async () => {
    const playerId = `player-${randomUUID()}`;

    const openResponse = await fetch(`${INSTANCES[0]!.baseUrl}/wallets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ playerId, initialBalance: { amount: '100.00', currency: 'BRL' } }),
    });
    expect(openResponse.status).toBe(201); // POST /wallets cria um recurso novo — 201, não o 200 de /wagering/transactions
    const wallet = (await openResponse.json()) as { id: string };

    const externalTransactionId = `smoke-3-instances-${randomUUID()}`;
    const idempotencyKey = `provider-a:${externalTransactionId}`;
    const requestBody = JSON.stringify({
      providerId: 'provider-a',
      externalTransactionId,
      playerId,
      walletId: wallet.id,
      roundId: 'round-1',
      gameId: 'fortune-chimp',
      kind: 'BET',
      money: { amount: '25.00', currency: 'BRL' },
    });

    // As 3 instâncias recebem a MESMA operação (mesmo Idempotency-Key, mesmo
    // payload) ao mesmo tempo — cada uma é um processo Node separado, sua
    // própria conexão com o Postgres, sem estado compartilhado. Só a
    // constraint UNIQUE no banco pode arbitrar entre elas.
    const responses = await Promise.all(
      INSTANCES.map((instance) =>
        fetch(`${instance.baseUrl}/wagering/transactions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
          body: requestBody,
        }),
      ),
    );
    const bodies = await Promise.all(responses.map((r) => r.json() as Promise<{ idempotentReplay: boolean }>));

    const processedCount = bodies.filter((b) => b.idempotentReplay === false).length;
    const replayCount = bodies.filter((b) => b.idempotentReplay === true).length;
    expect(processedCount).toBe(1);
    expect(replayCount).toBe(2);

    // Qualquer uma das 3 instâncias enxerga o MESMO estado final — não há
    // cache por processo que possa divergir, porque não existe cache: tudo
    // vem do Postgres a cada leitura.
    const checkResponse = await fetch(`${INSTANCES[2]!.baseUrl}/wallets/${wallet.id}`);
    const checkedWallet = (await checkResponse.json()) as { balance: { amount: string } };
    expect(checkedWallet.balance.amount).toBe('75.00');
  }, 20_000);
});
