import { randomUUID } from 'node:crypto';

/**
 * Contexto de correlação/causação compartilhado por todas as fábricas de
 * evento. `correlationId` amarra tudo que decorre de uma mesma requisição de
 * entrada (HTTP ou mensagem SQS) — é o valor que aparece nos logs
 * estruturados (seção 12) pra reconstruir o fluxo completo de uma operação.
 * `causationId`, quando presente, aponta para o evento/mensagem específico
 * que causou este (distinção clássica de sistemas orientados a eventos:
 * "correlação" agrupa por fluxo de negócio, "causação" encadeia causa→efeito
 * dentro do fluxo).
 */
export interface EventContext {
  correlationId: string;
  causationId?: string | undefined;
}

export interface IntegrationEventProps<T> {
  eventId?: string;
  aggregateId: string;
  correlationId: string;
  causationId?: string | undefined;
  occurredAt?: Date;
  data: T;
}

export interface SerializedIntegrationEvent<T> {
  eventId: string;
  eventType: string;
  aggregateId: string;
  correlationId: string;
  causationId?: string | undefined;
  occurredAt: string;
  version: number;
  data: T;
}

/**
 * Envelope de evento de integração. `eventType` e `version` ficam no TIPO
 * (uma propriedade de classe fixa por subclasse), não como string solta
 * passada em cada call site — isso elimina uma classe inteira de bug:
 * alguém digitando `"WalletBalanceChangd"` num publish() na mão em vez de
 * usar a constante certa. O compilador garante que toda subclasse declara os
 * dois; o call site só escolhe QUAL subclasse instanciar.
 *
 * `data` carrega tipos serializáveis simples (ver `MoneyProps` em vez de
 * `Money` nas subclasses concretas) — nunca instâncias de value object.
 * O motivo está na própria seção 11: o payload da outbox precisa ser JSON
 * estável e versionável. Se `data` carregasse um `Money` (ou qualquer classe
 * com métodos), o payload persistido dependeria da forma interna da classe
 * naquele commit específico do código — mudar `Money` internamente
 * quebraria a leitura de eventos antigos já publicados.
 */
export abstract class IntegrationEvent<T> {
  abstract readonly eventType: string;
  abstract readonly version: number;

  readonly eventId: string;
  readonly aggregateId: string;
  readonly correlationId: string;
  readonly causationId?: string | undefined;
  readonly occurredAt: Date;
  readonly data: Readonly<T>;

  protected constructor(props: IntegrationEventProps<T>) {
    this.eventId = props.eventId ?? randomUUID();
    this.aggregateId = props.aggregateId;
    this.correlationId = props.correlationId;
    this.causationId = props.causationId;
    this.occurredAt = props.occurredAt ?? new Date();
    this.data = Object.freeze(props.data);
  }

  /** Envelope serializado gravado no payload da outbox (coluna JSONB). */
  toJSON(): SerializedIntegrationEvent<T> {
    return {
      eventId: this.eventId,
      eventType: this.eventType,
      aggregateId: this.aggregateId,
      correlationId: this.correlationId,
      causationId: this.causationId,
      occurredAt: this.occurredAt.toISOString(),
      version: this.version,
      data: this.data,
    };
  }
}
