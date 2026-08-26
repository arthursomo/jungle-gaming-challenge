import type { EntityManager } from '@mikro-orm/postgresql';
import { WagerTransaction, WagerTransactionKind } from '../../domain/wager-transaction/wager-transaction';

export interface WagerTransactionRepositoryPort {
  findById(id: string): Promise<WagerTransaction | null>;

  /**
   * Usado no boundary de idempotência HTTP (seção 9): o use case tenta
   * inserir a transação nova primeiro (via `save`) e só recorre a este
   * método se o INSERT falhar por violação da constraint UNIQUE em
   * `idempotency_key` — é a constraint, não este SELECT, que resolve a
   * corrida entre duas requisições concorrentes com a mesma chave.
   */
  findByIdempotencyKey(idempotencyKey: string): Promise<WagerTransaction | null>;

  /**
   * Leitura simples — mesmo par (providerId, externalTransactionId) de
   * `findByProviderAndExternalId` abaixo, mas fora de qualquer transação,
   * para `GET /providers/:providerId/wagering/transactions/:externalTransactionId`
   * (seção 9). Nome diferente (não uma sobrecarga do método de baixo) pelo
   * mesmo motivo que `WalletRepositoryPort` separa `findById` de
   * `findByIdForUpdate`: são leituras com contratos de concorrência
   * diferentes, não a mesma operação com um parâmetro opcional.
   */
  findOneByProviderAndExternalId(providerId: string, externalTransactionId: string): Promise<WagerTransaction | null>;

  /**
   * Usado para resolver a referência de um REFUND/ROLLBACK (regras 2-5,
   * seção 7). Chamado DENTRO da transação que já travou a wallet — não
   * precisa de lock próprio: a referência pertence à mesma wallet já travada
   * (regra 2), então já está protegida pela serialização do lock da wallet.
   */
  findByProviderAndExternalId(
    em: EntityManager,
    providerId: string,
    externalTransactionId: string,
  ): Promise<WagerTransaction | null>;

  /**
   * Reivindica até `limit` transações PENDING_REFERENCE prontas para nova
   * tentativa, usando `FOR UPDATE SKIP LOCKED` — é isso que permite múltiplas
   * instâncias do worker de reprocessamento rodarem ao mesmo tempo sem duas
   * pegarem a mesma linha (seção 7.1, seção 8).
   */
  claimDuePendingReferences(
    em: EntityManager,
    limit: number,
    olderThan: Date,
  ): Promise<WagerTransaction[]>;

  /**
   * Verifica a regra 4 (seção 7): a mesma referência só pode ser revertida
   * uma vez POR TIPO de operação — ou seja, um BET pode ter, no máximo, um
   * REFUND aplicado e, separadamente, no máximo um ROLLBACK aplicado (as
   * duas coisas não competem entre si na mesma checagem). Retorna a
   * reversão já aplicada, se existir, para o use case decidir o
   * failureCode; `null` significa "livre para reverter".
   */
  findAppliedReversal(
    em: EntityManager,
    referenceTransactionId: string,
    kind: WagerTransactionKind,
  ): Promise<WagerTransaction | null>;

  save(em: EntityManager, transaction: WagerTransaction): Promise<void>;
}

export const WAGER_TRANSACTION_REPOSITORY = Symbol('WAGER_TRANSACTION_REPOSITORY');
