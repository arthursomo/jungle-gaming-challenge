import { Module } from '@nestjs/common';
import { MetricsService } from './metrics.service';

/**
 * Módulo dedicado (em vez de colocar `MetricsService` direto num módulo já
 * existente) porque é consumido por 4 módulos sem relação hierárquica entre
 * si — `ApplicationModule` (use cases), `MessagingModule` (consumer),
 * `WorkersModule` (os 2 workers) e `HttpInterfaceModule` (o endpoint
 * `GET /metrics`). Módulos do Nest são singletons dentro do grafo de DI
 * (mesmo padrão já usado por `PersistenceModule`/`MessagingModule` sendo
 * importados de vários lugares) — todos os 4 acabam compartilhando a MESMA
 * instância de `MetricsService`, e portanto a mesma `Registry`.
 */
@Module({
  providers: [MetricsService],
  exports: [MetricsService],
})
export class ObservabilityModule {}
