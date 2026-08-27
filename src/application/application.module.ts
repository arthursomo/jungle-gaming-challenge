import { Module } from '@nestjs/common';
import { PersistenceModule } from '../infrastructure/persistence/persistence.module';
import { ObservabilityModule } from '../infrastructure/observability/observability.module';
import { ProcessWagerTransactionUseCase } from './use-cases/process-wager-transaction.use-case';
import { OpenWalletUseCase } from './use-cases/open-wallet.use-case';
import { ReconcileWalletUseCase } from './use-cases/reconcile-wallet.use-case';

const USE_CASES = [ProcessWagerTransactionUseCase, OpenWalletUseCase, ReconcileWalletUseCase];

@Module({
  imports: [PersistenceModule, ObservabilityModule],
  providers: USE_CASES,
  exports: USE_CASES,
})
export class ApplicationModule {}
