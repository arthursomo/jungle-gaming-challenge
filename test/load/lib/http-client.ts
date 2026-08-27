/**
 * Cliente HTTP fino para o teste de carga — deliberadamente NÃO importa
 * nenhum tipo do domínio/aplicação. O gerador de carga se comporta como
 * qualquer chamador externo real da API (um provedor de jogo), falando só
 * HTTP/JSON — é exatamente essa borda que estamos medindo sob carga, não o
 * código interno.
 */

const REQUEST_TIMEOUT_MS = 10_000;

export interface MoneyDto {
  amount: string;
  currency: string;
}

export interface OpenWalletResponse {
  id: string;
  playerId: string;
  balance: MoneyDto;
  version: number;
}

export interface SubmitWagerTransactionResponse {
  transactionId?: string;
  status?: string;
  balance?: MoneyDto;
  idempotentReplay?: boolean;
  failureCode?: string;
  message?: string;
}

export interface ReconciliationResponse {
  walletId: string;
  storedBalance: MoneyDto;
  calculatedBalance: MoneyDto;
  difference: MoneyDto;
  consistent: boolean;
  checkedEntries: number;
}

export interface HttpResult<T> {
  status: number;
  body: T | undefined;
  /** Erro de rede/timeout — sem resposta HTTP nenhuma, não um status de erro. */
  networkError: string | undefined;
  latencyMs: number;
}

async function request<T>(url: string, init: RequestInit): Promise<HttpResult<T>> {
  const startedAt = performance.now();
  try {
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    const latencyMs = performance.now() - startedAt;
    let body: T | undefined;
    try {
      body = (await response.json()) as T;
    } catch {
      // Corpo vazio/não-JSON (ex.: 204, ou uma falha de infra que devolveu
      // HTML de um proxy) — status ainda é um sinal válido, só o corpo
      // tipado fica ausente.
      body = undefined;
    }
    return { status: response.status, body, networkError: undefined, latencyMs };
  } catch (error) {
    const latencyMs = performance.now() - startedAt;
    return {
      status: 0,
      body: undefined,
      networkError: error instanceof Error ? error.message : String(error),
      latencyMs,
    };
  }
}

export function openWallet(
  baseUrl: string,
  playerId: string,
  initialBalance: MoneyDto,
): Promise<HttpResult<OpenWalletResponse>> {
  return request<OpenWalletResponse>(`${baseUrl}/wallets`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ playerId, initialBalance }),
  });
}

export interface SubmitBetCommand {
  providerId: string;
  externalTransactionId: string;
  playerId: string;
  walletId: string;
  roundId: string;
  gameId: string;
  kind: 'BET';
  money: MoneyDto;
}

export function submitWagerTransaction(
  baseUrl: string,
  idempotencyKey: string,
  command: SubmitBetCommand,
): Promise<HttpResult<SubmitWagerTransactionResponse>> {
  return request<SubmitWagerTransactionResponse>(`${baseUrl}/wagering/transactions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
    body: JSON.stringify(command),
  });
}

export function reconcileWallet(baseUrl: string, walletId: string): Promise<HttpResult<ReconciliationResponse>> {
  return request<ReconciliationResponse>(`${baseUrl}/wallets/${walletId}/reconciliation`, { method: 'POST' });
}

export function fetchMetricsText(baseUrl: string): Promise<HttpResult<string>> {
  // `/metrics` devolve texto Prometheus, não JSON — o parse de `.json()`
  // dentro de `request()` falharia de propósito aqui, então esta função não
  // reusa `request()`.
  const startedAt = performance.now();
  return fetch(`${baseUrl}/metrics`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
    .then(async (response) => ({
      status: response.status,
      body: await response.text(),
      networkError: undefined,
      latencyMs: performance.now() - startedAt,
    }))
    .catch((error: unknown) => ({
      status: 0,
      body: undefined,
      networkError: error instanceof Error ? error.message : String(error),
      latencyMs: performance.now() - startedAt,
    }));
}
