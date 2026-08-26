import { createHash } from 'node:crypto';

/**
 * Subconjunto de campos de negócio que entra no hash de idempotência.
 * Deliberadamente NÃO inclui: o header Idempotency-Key em si (ele é a chave,
 * não o payload), messageId/timestamps de transporte, nem qualquer metadado
 * de entrega — isso permite reenviar a mesma operação de negócio por HTTP ou
 * por SQS (ou reentregar a mesma mensagem SQS) e obter o mesmo hash.
 */
export interface HashableWagerTransactionPayload {
  providerId: string;
  externalTransactionId: string;
  playerId: string;
  walletId: string;
  roundId: string;
  gameId: string;
  kind: string;
  money: { amount: string; currency: string };
  /**
   * `string | undefined` explícito, não apenas `?:` — porque o call site
   * esperado é `kind === REFUND/ROLLBACK ? refId : undefined`, um ternário
   * que produz `undefined` de propósito, não uma chave esquecida. Sob
   * `exactOptionalPropertyTypes`, `?:` sozinho rejeitaria esse `undefined`
   * explícito por padrão (é assim que a flag pega bugs reais de "esqueci
   * essa chave"), então widening aqui é uma escolha deliberada, não um jeito
   * de calar o compilador.
   */
  referenceExternalTransactionId?: string | undefined;
}

/**
 * Ordena chaves recursivamente para produzir um JSON canônico. Sem isso,
 * `{"a":1,"b":2}` e `{"b":2,"a":1}` — semanticamente idênticos — gerariam
 * hashes diferentes só por causa da ordem de serialização do JS, e o mesmo
 * payload de negócio enviado por dois clientes HTTP diferentes (que podem
 * montar o JSON em ordens diferentes) seria tratado como conflito, não replay.
 */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }

  if (value !== null && typeof value === 'object') {
    const sortedEntries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined) // undefined não tem representação em JSON — omitir é mais seguro que virar null.
      .sort(([a], [b]) => a.localeCompare(b));
    return Object.fromEntries(sortedEntries.map(([k, v]) => [k, canonicalize(v)]));
  }

  return value;
}

/**
 * Algoritmo: JSON canônico (chaves ordenadas recursivamente) do subconjunto
 * de campos de negócio, hasheado com SHA-256, representado em hex.
 * SHA-256 porque é rápido, amplamente disponível via `node:crypto` sem
 * dependência extra, e colisão não é uma preocupação de segurança real aqui
 * (não estamos protegendo contra um adversário forjando payloads — estamos
 * detectando "é a mesma operação ou não").
 */
export function computeCanonicalPayloadHash(payload: HashableWagerTransactionPayload): string {
  const canonicalJson = JSON.stringify(canonicalize(payload));
  return createHash('sha256').update(canonicalJson).digest('hex');
}
