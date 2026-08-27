import { Module } from '@nestjs/common';
import { ApplicationModule } from '../../application/application.module';
import { PersistenceModule } from '../persistence/persistence.module';
import { MessagingModule } from '../messaging/messaging.module';
import { ObservabilityModule } from '../observability/observability.module';
import { PendingReferenceReprocessorWorker } from './pending-reference-reprocessor.worker';
import { OutboxPublisherWorker } from './outbox-publisher.worker';

@Module({
  imports: [ApplicationModule, PersistenceModule, MessagingModule, ObservabilityModule],
  providers: [PendingReferenceReprocessorWorker, OutboxPublisherWorker],
})
export class WorkersModule {}
