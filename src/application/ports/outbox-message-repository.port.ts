import type { EntityManager } from '@mikro-orm/postgresql';
import { OutboxMessage } from '../../domain/messaging/outbox-message';

export interface OutboxMessageRepositoryPort {
  /** Insere a mensagem — sempre dentro da MESMA transação que persiste a mudança de negócio (padrão Outbox). */
  insert(em: EntityManager, message: OutboxMessage): Promise<void>;

  /**
   * `FOR UPDATE SKIP LOCKED` sobre as linhas pendentes e devidas — o que
   * permite múltiplas instâncias do worker de publicação (seção 11, "dois
   * publishers sobre a mesma outbox") pegarem lotes DIFERENTES de mensagens
   * sem duplicar trabalho nem se bloquearem esperando umas pelas outras.
   */
  claimDue(em: EntityManager, limit: number, now: Date): Promise<OutboxMessage[]>;

  save(em: EntityManager, message: OutboxMessage): Promise<void>;
}

export const OUTBOX_MESSAGE_REPOSITORY = Symbol('OUTBOX_MESSAGE_REPOSITORY');
