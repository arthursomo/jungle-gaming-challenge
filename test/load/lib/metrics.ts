/**
 * Parser mínimo do formato texto do Prometheus — só o suficiente para o
 * relatório de carga (nome + labels + valor de cada série). Não usa nenhuma
 * lib de parsing dedicada (`prom-client` só expõe a API de PRODUÇÃO de
 * métricas, não de leitura/parsing do formato texto) — o formato é simples o
 * bastante para não justificar uma dependência nova só para isto.
 */
export interface MetricSample {
  name: string;
  labels: Record<string, string>;
  value: number;
}

const SAMPLE_LINE = /^(?<name>[a-zA-Z_:][a-zA-Z0-9_:]*)(\{(?<labels>.*)\})?\s+(?<value>-?[0-9.e+]+|NaN|\+?Inf|-Inf)$/;
const LABEL_PAIR = /(?<key>[a-zA-Z_][a-zA-Z0-9_]*)="(?<value>(?:[^"\\]|\\.)*)"/g;

function parseLabels(raw: string | undefined): Record<string, string> {
  const labels: Record<string, string> = {};
  if (!raw) return labels;
  for (const match of raw.matchAll(LABEL_PAIR)) {
    const key = match.groups?.['key'];
    const value = match.groups?.['value'];
    if (key !== undefined && value !== undefined) {
      labels[key] = value.replace(/\\"/g, '"');
    }
  }
  return labels;
}

export function parsePrometheusText(text: string): MetricSample[] {
  const samples: MetricSample[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const match = SAMPLE_LINE.exec(trimmed);
    if (!match?.groups) continue;
    const { name, labels, value } = match.groups;
    if (!name || value === undefined) continue;
    samples.push({ name, labels: parseLabels(labels), value: Number(value) });
  }
  return samples;
}

/** Chave estável para agrupar a mesma série (nome + labels) entre instâncias/snapshots diferentes. */
function seriesKey(sample: Pick<MetricSample, 'name' | 'labels'>): string {
  const sortedLabels = Object.entries(sample.labels)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join(',');
  return `${sample.name}{${sortedLabels}}`;
}

/**
 * Soma a mesma série entre várias réplicas — necessário porque cada
 * instância da app tem sua PRÓPRIA `Registry` do `prom-client` (processos
 * distintos, nada compartilhado), então `/metrics` de uma réplica só reflete
 * o que ela mesma processou. Para uma visão agregada de N réplicas, é
 * preciso somar série a série.
 */
export function sumAcrossInstances(perInstanceSamples: MetricSample[][]): Map<string, MetricSample> {
  const summed = new Map<string, MetricSample>();
  for (const samples of perInstanceSamples) {
    for (const sample of samples) {
      const key = seriesKey(sample);
      const existing = summed.get(key);
      summed.set(key, existing ? { ...existing, value: existing.value + sample.value } : { ...sample });
    }
  }
  return summed;
}

/**
 * `depois - antes` por série, tratando uma série ausente em `antes` como 0
 * (nasceu durante a janela medida). Devolve o mesmo formato `MetricSample`
 * (com o `value` já como delta) para que `sumByName`/`sampleValue` sirvam
 * tanto para um snapshot quanto para um diff, sem uma segunda API.
 */
export function diffSnapshots(
  before: Map<string, MetricSample>,
  after: Map<string, MetricSample>,
): Map<string, MetricSample> {
  const diff = new Map<string, MetricSample>();
  for (const [key, sample] of after) {
    diff.set(key, { ...sample, value: sample.value - (before.get(key)?.value ?? 0) });
  }
  return diff;
}

/** Soma o valor de todas as séries de um nome de métrica, ignorando labels — útil para totais "por tipo" sem quebrar por label. */
export function sumByName(summed: Map<string, MetricSample>, name: string): number {
  let total = 0;
  for (const sample of summed.values()) {
    if (sample.name === name) total += sample.value;
  }
  return total;
}

export function sampleValue(summed: Map<string, MetricSample>, name: string, labels: Record<string, string> = {}): number {
  return summed.get(seriesKey({ name, labels }))?.value ?? 0;
}
