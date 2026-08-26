import type { EntityManager } from '@mikro-orm/postgresql';
import { InboxMessage } from '../../domain/messaging/inbox-message';

export interface InboxMessageRepositoryPort {
  /**
   * Usado pelo consumer para checar dedup antes de processar. A garantia
   * real, de novo, é a PRIMARY KEY composta (consumer_name, message_id) —
   * este método é a leitura "otimista" que evita processar de novo no
   * caminho feliz; a constraint é quem resolve a corrida quando duas
   * entregas da mesma mensagem chegam ao mesmo tempo em instâncias
   * diferentes (o INSERT da segunda falha, o use case trata como replay).
   */
  findByConsumerAndMessageId(consumerName: string, messageId: string): Promise<InboxMessage | null>;

  save(em: EntityManager, message: InboxMessage): Promise<void>;
}

export const INBOX_MESSAGE_REPOSITORY = Symbol('INBOX_MESSAGE_REPOSITORY');
