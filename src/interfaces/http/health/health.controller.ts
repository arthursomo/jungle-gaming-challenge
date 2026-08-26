import { Controller, Get } from '@nestjs/common';
import { HealthCheck, HealthCheckService, MikroOrmHealthIndicator } from '@nestjs/terminus';

/**
 * Seção 9 do desafio: estes dois endpoints NÃO devem exigir autenticação —
 * como `NoopAuthGuard` (ver seu próprio comentário) é um no-op hoje, isso já
 * vale por padrão; quando uma guarda real existir, ela precisa excluir
 * explicitamente as rotas abaixo.
 */
@Controller('health')
export class HealthController {
  constructor(
    private readonly health: HealthCheckService,
    private readonly mikroOrmIndicator: MikroOrmHealthIndicator,
  ) {}

  /** "processo vivo" — de propósito, não consulta nada externo (Postgres/SQS): só confirma que o processo responde. */
  @Get('live')
  live(): { status: 'ok' } {
    return { status: 'ok' };
  }

  /**
   * "PostgreSQL e SQS alcançáveis". Por ora só Postgres — o indicador de
   * SQS/LocalStack será adicionado quando o cliente SQS existir (a
   * mensageria ainda não está implementada; ver "Ainda não existe" no
   * CLAUDE.md). `@HealthCheck()` faz o `HealthCheckService` devolver 503
   * automaticamente se qualquer indicador reportar `down`.
   */
  @Get('ready')
  @HealthCheck()
  ready() {
    return this.health.check([() => this.mikroOrmIndicator.pingCheck('database')]);
  }
}
