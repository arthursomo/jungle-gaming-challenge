import { Module } from '@nestjs/common';
import { TerminusModule } from '@nestjs/terminus';
import { ApplicationModule } from '../../application/application.module';
import { PersistenceModule } from '../../infrastructure/persistence/persistence.module';
import { MessagingModule } from '../../infrastructure/messaging/messaging.module';
import { WalletsController } from './wallets/wallets.controller';
import { WageringController } from './wagering/wagering.controller';
import { HealthController } from './health/health.controller';
import { SqsHealthIndicator } from './health/sqs.health-indicator';

/**
 * `PersistenceModule` é importado aqui além de via `ApplicationModule`
 * porque `WalletsController` injeta `WalletRepositoryPort`/
 * `WalletLedgerEntryRepositoryPort` diretamente para as duas leituras
 * simples (GET por id, GET do ledger) — não têm regra de negócio nenhuma
 * que justifique um use case só para "buscar e devolver". Reutilizar o
 * mesmo módulo de várias importações é normal no Nest (módulos são
 * singletons dentro do grafo de DI, não recriados por import).
 */
@Module({
  imports: [ApplicationModule, PersistenceModule, MessagingModule, TerminusModule],
  controllers: [WalletsController, WageringController, HealthController],
  providers: [SqsHealthIndicator],
})
export class HttpInterfaceModule {}
