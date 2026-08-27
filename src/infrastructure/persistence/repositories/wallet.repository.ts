import { Injectable } from '@nestjs/common';
import { EntityManager, LockMode } from '@mikro-orm/postgresql';
import { Wallet } from '../../../domain/wallet/wallet';
import { WalletRepositoryPort } from '../../../application/ports/wallet-repository.port';
import { WalletOrmEntity } from '../entities/wallet.orm-entity';
import { WalletMapper } from '../mappers/wallet.mapper';

@Injectable()
export class WalletRepository implements WalletRepositoryPort {
  /**
   * Injeção direta pela classe `EntityManager`, sem `@InjectEntityManager()`
   * — esse decorator só é necessário (e só funciona) com múltiplas conexões
   * nomeadas (`contextName`). Com uma única conexão (nosso caso), o
   * `@mikro-orm/nestjs` registra a própria classe `EntityManager` como token
   * de injeção; usar o decorator aqui resolveria para um token
   * `"undefined_EntityManager"` inexistente. Confirmado lendo o código-fonte
   * do pacote (`mikro-orm-core.module.js`), não assumido de memória.
   *
   * Esta é a instância "raiz" fornecida pelo `@mikro-orm/nestjs`. Para que
   * cada requisição HTTP rode isolada das outras, `PersistenceModule`
   * registra o middleware `RequestContext` do MikroORM automaticamente
   * (`registerRequestContext: true` é o default do `MikroOrmModule.forRoot()`
   * — ver o comentário em `persistence.module.ts`). Fora do ciclo de
   * requisição HTTP (consumer SQS, workers de background) esse middleware
   * não se aplica — cada um abre seu próprio `RequestContext.create()`
   * manualmente (lição 6.9, `CLAUDE.md`) ou usa `em.transactional(cb,
   * { clear: true })` para isolar a transação sem depender dele.
   */
  constructor(private readonly em: EntityManager) {}

  async findById(id: string): Promise<Wallet | null> {
    const row = await this.em.findOne(WalletOrmEntity, { id });
    return row ? WalletMapper.toDomain(row) : null;
  }

  async findByPlayerAndCurrency(playerId: string, currency: string): Promise<Wallet | null> {
    const row = await this.em.findOne(WalletOrmEntity, { playerId, currency });
    return row ? WalletMapper.toDomain(row) : null;
  }

  async findByIdForUpdate(em: EntityManager, id: string): Promise<Wallet | null> {
    // PESSIMISTIC_WRITE compila para `SELECT ... FOR UPDATE` no Postgres.
    // Precisa ser chamado com o `em` da transação ativa (não `this.em`) —
    // um lock pego fora de uma transação seria liberado antes que o use
    // case tivesse chance de fazer qualquer coisa com ele.
    const row = await em.findOne(
      WalletOrmEntity,
      { id },
      { lockMode: LockMode.PESSIMISTIC_WRITE },
    );
    return row ? WalletMapper.toDomain(row) : null;
  }

  async save(em: EntityManager, wallet: Wallet): Promise<void> {
    // Se a linha já está gerenciada por este `em` (o caso comum: acabamos de
    // travá-la com findByIdForUpdate na mesma transação), reaproveitamos a
    // instância já rastreada pelo Unit of Work em vez de deixar o mapper
    // criar uma linha nova — assim o MikroORM sabe que é um UPDATE da MESMA
    // linha travada, não uma entidade solta que ele precisaria decidir como
    // tratar.
    const existing = em.getUnitOfWork().getById<WalletOrmEntity>(WalletOrmEntity.name, wallet.id);
    const row = WalletMapper.toOrmEntity(wallet, existing ?? undefined);
    em.persist(row);
  }
}
