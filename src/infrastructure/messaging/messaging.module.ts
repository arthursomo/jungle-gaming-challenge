import { Module } from '@nestjs/common';
import { ApplicationModule } from '../../application/application.module';
import { PersistenceModule } from '../persistence/persistence.module';
import { SqsClientProvider } from './sqs-client.provider';
import { WagerTransactionsConsumer } from './wager-transactions.consumer';

@Module({
  imports: [ApplicationModule, PersistenceModule],
  providers: [SqsClientProvider, WagerTransactionsConsumer],
})
export class MessagingModule {}
