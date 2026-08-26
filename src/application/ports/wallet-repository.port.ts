import type { EntityManager } from '@mikro-orm/postgresql';
import { Wallet } from '../../domain/wallet/wallet';

/**
 * `EntityManager` do MikroORM aparece diretamente na assinatura destes
 * métodos — uma escolha pragmática, não um descuido de "hexagonal
 * architecture pura". A alternativa seria inventar um `UnitOfWork` 100%
 * agnóstico de ORM só para reabstrair exatamente o que o `EntityManager`
 * já é (o limite de uma transação SQL) — mais uma camada de tradução que
 * não muda nenhum comportamento, só esconde de quem lê o código o que está
 * de fato acontecendo. Dado o timebox de 3 dias, o valor real do padrão de
 * portas aqui é: o USE CASE depende de `WalletRepositoryPort` (uma
 * interface), não de `WalletRepository` (a classe concreta com MikroORM) —
 * isso já dá testabilidade via fake/mock sem reescrever a assinatura toda.
 *
 * Todo método que participa de uma transação de negócio RECEBE o `em` ativo
 * como parâmetro — nenhum repositório abre sua própria transação. Quem
 * possui a fronteira da transação é sempre o use case (via
 * `em.transactional(async (em) => {...})`), e o mesmo `em` é repassado a
 * cada chamada de repositório dentro do callback. `em.transactional()`
 * aninhado vira savepoint da MESMA transação (não uma nova) — é assim que
 * `WalletRepository`, `WagerTransactionRepository`, `WalletLedgerEntryRepository`
 * e `OutboxMessageRepository` participam, todos, de uma única transação SQL
 * atômica por operação de negócio (seção 5, restrição de atomicidade).
 */
export interface WalletRepositoryPort {
  findById(id: string): Promise<Wallet | null>;

  findByPlayerAndCurrency(playerId: string, currency: string): Promise<Wallet | null>;

  /**
   * `SELECT ... FOR UPDATE` na linha da wallet — a unidade de concorrência
   * do sistema inteiro (seção 8). Deve ser chamado DENTRO de uma
   * `em.transactional()` já aberta pelo use case; fora de uma transação, o
   * lock não teria como durar além da própria query.
   */
  findByIdForUpdate(em: EntityManager, id: string): Promise<Wallet | null>;

  /** Insere (wallet nova) ou atualiza (wallet já existente e travada) — MikroORM decide pelo estado do EM. */
  save(em: EntityManager, wallet: Wallet): Promise<void>;
}

export const WALLET_REPOSITORY = Symbol('WALLET_REPOSITORY');
