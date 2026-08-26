import { Module } from '@nestjs/common';
import { ApplicationModule } from '../../application/application.module';
import { PersistenceModule } from '../persistence/persistence.module';
import { MessagingModule } from '../messaging/messaging.module';
import { PendingReferenceReprocessorWorker } from './pending-reference-reprocessor.worker';
import { OutboxPublisherWorker } from './outbox-publisher.worker';

@Module({
  imports: [ApplicationModule, PersistenceModule, MessagingModule],
  providers: [PendingReferenceReprocessorWorker, OutboxPublisherWorker],
})
export class WorkersModule {}
