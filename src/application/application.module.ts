import { Module } from '@nestjs/common';
import { PersistenceModule } from '../infrastructure/persistence/persistence.module';
import { ProcessWagerTransactionUseCase } from './use-cases/process-wager-transaction.use-case';
import { OpenWalletUseCase } from './use-cases/open-wallet.use-case';

const USE_CASES = [ProcessWagerTransactionUseCase, OpenWalletUseCase];

@Module({
  imports: [PersistenceModule],
  providers: USE_CASES,
  exports: USE_CASES,
})
export class ApplicationModule {}
