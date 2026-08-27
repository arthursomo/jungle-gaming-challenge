import { Module } from '@nestjs/common';
import { ApplicationModule } from '../../application/application.module';
import { PersistenceModule } from '../persistence/persistence.module';
import { ObservabilityModule } from '../observability/observability.module';
import { SqsClientProvider } from './sqs-client.provider';
import { WagerTransactionsConsumer } from './wager-transactions.consumer';

@Module({
  imports: [ApplicationModule, PersistenceModule, ObservabilityModule],
  providers: [SqsClientProvider, WagerTransactionsConsumer],
  // `SqsClientProvider` exportado para o `WorkersModule` (outbox publisher)
  // reaproveitar a mesma instância de `SQSClient`, em vez de criar uma
  // segunda conexão redundante.
  exports: [SqsClientProvider],
})
export class MessagingModule {}
