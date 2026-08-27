/**
 * Percentil "nearest-rank" sobre uma amostra JÁ ordenada — não interpolado
 * (mais simples, e a diferença é irrelevante no tamanho de amostra deste
 * teste, algumas centenas a poucos milhares de pontos). `sortedAscending`
 * precisa estar de fato ordenado — responsabilidade do chamador, para não
 * pagar o custo de ordenar de novo a cada chamada quando várias percentis
 * são lidas da mesma amostra.
 */
export function percentile(sortedAscending: readonly number[], p: number): number {
  if (sortedAscending.length === 0) return NaN;
  const rank = Math.ceil((p / 100) * sortedAscending.length);
  const index = Math.min(sortedAscending.length - 1, Math.max(0, rank - 1));
  // `noUncheckedIndexedAccess` — o clamp acima já garante um índice válido,
  // mas o tipo do array continua `number | undefined`; o `??` é só para
  // satisfazer o compilador, nunca deveria disparar de verdade.
  return sortedAscending[index] ?? NaN;
}

export interface LatencyStats {
  count: number;
  min: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  mean: number;
}

export function summarizeLatencies(latenciesMs: readonly number[]): LatencyStats {
  if (latenciesMs.length === 0) {
    return { count: 0, min: NaN, p50: NaN, p95: NaN, p99: NaN, max: NaN, mean: NaN };
  }
  const sorted = [...latenciesMs].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, value) => acc + value, 0);
  return {
    count: sorted.length,
    min: sorted[0] ?? NaN,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted[sorted.length - 1] ?? NaN,
    mean: sum / sorted.length,
  };
}
