import { Module } from '@nestjs/common';
import { MikroOrmModule } from '@mikro-orm/nestjs';
import { buildRuntimeMikroOrmOptions } from './mikro-orm-runtime.config';
import { WALLET_REPOSITORY } from '../../application/ports/wallet-repository.port';
import { WAGER_TRANSACTION_REPOSITORY } from '../../application/ports/wager-transaction-repository.port';
import { WALLET_LEDGER_ENTRY_REPOSITORY } from '../../application/ports/wallet-ledger-entry-repository.port';
import { OUTBOX_MESSAGE_REPOSITORY } from '../../application/ports/outbox-message-repository.port';
import { INBOX_MESSAGE_REPOSITORY } from '../../application/ports/inbox-message-repository.port';
import { WalletRepository } from './repositories/wallet.repository';
import { WagerTransactionRepository } from './repositories/wager-transaction.repository';
import { WalletLedgerEntryRepository } from './repositories/wallet-ledger-entry.repository';
import { OutboxMessageRepository } from './repositories/outbox-message.repository';
import { InboxMessageRepository } from './repositories/inbox-message.repository';

/**
 * Único lugar que liga cada Port (Symbol) à sua implementação concreta com
 * MikroORM — é isso que faz `@Inject(WALLET_REPOSITORY)` nos use cases
 * resolver para `WalletRepository` sem que a camada de aplicação importe a
 * classe concreta em lugar nenhum.
 *
 * `MikroOrmModule.forRoot()` registra a própria classe `EntityManager` como
 * token de injeção (não `@InjectEntityManager()` — ver o comentário em
 * `WalletRepository`), e configura o middleware de `RequestContext`
 * automaticamente para todas as rotas HTTP (`registerRequestContext` é
 * `true` por padrão em `@mikro-orm/nestjs` — confirmado lendo
 * `mikro-orm-core.module.js`, não a doc). Isso resolve, para as rotas HTTP,
 * exatamente o problema que os comentários em `WalletRepository` e no use
 * case citavam como pendente: cada requisição passa a rodar sobre um fork
 * isolado da `EntityManager`, não a instância raiz compartilhada. Fora do
 * contexto HTTP (o futuro consumer SQS), isso não se aplica — por isso os
 * use cases continuam chamando `em.transactional(cb, { clear: true })`
 * explicitamente, em vez de depender só deste middleware.
 */
const REPOSITORY_PROVIDERS = [
  { provide: WALLET_REPOSITORY, useClass: WalletRepository },
  { provide: WAGER_TRANSACTION_REPOSITORY, useClass: WagerTransactionRepository },
  { provide: WALLET_LEDGER_ENTRY_REPOSITORY, useClass: WalletLedgerEntryRepository },
  { provide: OUTBOX_MESSAGE_REPOSITORY, useClass: OutboxMessageRepository },
  { provide: INBOX_MESSAGE_REPOSITORY, useClass: InboxMessageRepository },
];

@Module({
  imports: [MikroOrmModule.forRoot(buildRuntimeMikroOrmOptions())],
  providers: REPOSITORY_PROVIDERS,
  exports: REPOSITORY_PROVIDERS,
})
export class PersistenceModule {}
