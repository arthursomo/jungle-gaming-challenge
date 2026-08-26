import { IntegrationEvent } from './integration-event';
import { OutboxMessageAlreadyPublishedError } from './messaging.errors';

export interface OutboxMessageState {
  id: string;
  aggregateId: string;
  eventType: string;
  payload: Readonly<Record<string, unknown>>;
  occurredAt: Date;
  attempts: number;
  nextAttemptAt?: Date | undefined;
  publishedAt?: Date | undefined;
}

// Backoff exponencial determinístico: 1s, 2s, 4s, 8s... até um teto de 5min.
// Deliberadamente SEM jitter aleatório — isso tornaria os testes de
// scheduleRetry() não-determinísticos. Em produção, jitter reduz thundering
// herd quando muitas mensagens falham juntas; essa é uma simplificação
// consciente para o timebox do desafio, não um descuido — vale registrar em
// ARCHITECTURE.md como limitação conhecida quando esse arquivo for escrito.
const BASE_DELAY_MS = 1_000;
const MAX_DELAY_MS = 5 * 60 * 1_000;

function computeBackoffDelayMs(attempts: number): number {
  return Math.min(BASE_DELAY_MS * 2 ** attempts, MAX_DELAY_MS);
}

/**
 * Linha da tabela de outbox transacional (seção 11). Nasce na MESMA
 * transação SQL que persiste a mudança de negócio (wallet/ledger/inbox) —
 * essa atomicidade é a essência do padrão Transactional Outbox, e é
 * responsabilidade do repositório/use case garantir isso; a classe em si só
 * modela o ciclo de vida de UMA mensagem pendente de publicação.
 *
 * Um worker separado (não modelado aqui — é infraestrutura, não domínio)
 * consulta linhas `isDue()` usando `SELECT ... FOR UPDATE SKIP LOCKED`, o que
 * permite múltiplos publishers concorrentes (múltiplas instâncias da
 * aplicação) sem que dois peguem a mesma linha ao mesmo tempo. Isso é
 * ortogonal a esta classe: aqui só garantimos que o ESTADO de uma mensagem
 * (pendente/publicada, quantas tentativas, quando tentar de novo) é
 * consistente.
 */
export class OutboxMessage {
  private constructor(
    public readonly id: string,
    public readonly aggregateId: string,
    public readonly eventType: string,
    public readonly payload: Readonly<Record<string, unknown>>,
    public readonly occurredAt: Date,
    private _attempts: number,
    private _nextAttemptAt?: Date | undefined,
    private _publishedAt?: Date | undefined,
  ) {}

  /**
   * `payload` é o envelope inteiro serializado (`event.toJSON()`), não só
   * `event.data` — o publisher precisa de `eventType`/`version`/`eventId`
   * para montar a mensagem SQS sem ter que reconsultar o evento original.
   */
  static enqueue(event: IntegrationEvent<unknown>): OutboxMessage {
    return new OutboxMessage(
      event.eventId,
      event.aggregateId,
      event.eventType,
      event.toJSON() as unknown as Readonly<Record<string, unknown>>,
      event.occurredAt,
      0,
    );
  }

  static rehydrate(state: OutboxMessageState): OutboxMessage {
    return new OutboxMessage(
      state.id,
      state.aggregateId,
      state.eventType,
      state.payload,
      state.occurredAt,
      state.attempts,
      state.nextAttemptAt,
      state.publishedAt,
    );
  }

  get attempts(): number {
    return this._attempts;
  }

  get nextAttemptAt(): Date | undefined {
    return this._nextAttemptAt;
  }

  get publishedAt(): Date | undefined {
    return this._publishedAt;
  }

  isPending(): boolean {
    return this._publishedAt === undefined;
  }

  /**
   * `isDue` não olha só "não publicada" — também respeita o backoff. Sem
   * isso, uma mensagem que acabou de falhar seria imediatamente reclamada de
   * novo pelo próximo ciclo do worker, transformando "retry com backoff" em
   * "retry em loop apertado".
   */
  isDue(now: Date): boolean {
    return this.isPending() && (this._nextAttemptAt === undefined || this._nextAttemptAt <= now);
  }

  markPublished(at: Date = new Date()): void {
    if (!this.isPending()) {
      throw new OutboxMessageAlreadyPublishedError();
    }
    this._publishedAt = at;
    this._nextAttemptAt = undefined;
  }

  scheduleRetry(now: Date = new Date()): void {
    if (!this.isPending()) {
      throw new OutboxMessageAlreadyPublishedError();
    }
    this._attempts += 1;
    this._nextAttemptAt = new Date(now.getTime() + computeBackoffDelayMs(this._attempts));
  }
}

/**
 * Exportado para os testes conseguirem calcular o offset esperado de forma
 * independente (`nextAttemptAt - now`) sem hardcodar os mesmos números
 * mágicos da fórmula — se a constante de backoff mudar aqui, o teste
 * continua correto sem precisar de edição em dois lugares. Reaproveitável,
 * pela mesma razão, por um futuro worker de outbox que precise estimar/logar
 * a ETA de uma mensagem antes de `scheduleRetry()` de fato rodar.
 */
export { computeBackoffDelayMs };
