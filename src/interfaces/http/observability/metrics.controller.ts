import { Controller, Get, Header } from '@nestjs/common';
import { Registry } from 'prom-client';
import { MetricsService } from '../../../infrastructure/observability/metrics.service';

/**
 * `GET /metrics` (seção 12 do desafio). Content-Type fixo via `@Header()` em
 * vez de ler `metricsService.contentType` dinamicamente por requisição —
 * decisão consciente, não preguiça: isso exigiria `@Res({ passthrough:
 * true })` do Express, e nem `express` nem `@types/express` são dependência
 * direta deste projeto (só chegam transitivamente via
 * `@nestjs/platform-express`, sem `.d.ts` própria instalada) — acoplar este
 * controller a esses tipos só para um header estático não vale a pena.
 * `Registry.PROMETHEUS_CONTENT_TYPE` (não uma string literal solta) garante
 * que o valor vem da própria lib, não de uma suposição; `setContentType()`
 * nunca é chamado em `MetricsService`, então o formato é sempre Prometheus,
 * nunca OpenMetrics.
 */
@Controller('metrics')
export class MetricsController {
  constructor(private readonly metricsService: MetricsService) {}

  @Get()
  @Header('Content-Type', Registry.PROMETHEUS_CONTENT_TYPE)
  metrics(): Promise<string> {
    return this.metricsService.metrics();
  }
}
