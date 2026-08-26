import { Controller, Get } from '@nestjs/common';
import { HealthCheck, HealthCheckService, MikroOrmHealthIndicator } from '@nestjs/terminus';
import { SqsHealthIndicator } from './sqs.health-indicator';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable "${name}"`);
  }
  return value;
}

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
    private readonly sqsIndicator: SqsHealthIndicator,
  ) {}

  /** "processo vivo" — de propósito, não consulta nada externo (Postgres/SQS): só confirma que o processo responde. */
  @Get('live')
  live(): { status: 'ok' } {
    return { status: 'ok' };
  }

  /**
   * "PostgreSQL e SQS alcançáveis" (seção 9). `@HealthCheck()` faz o
   * `HealthCheckService` devolver 503 automaticamente se qualquer indicador
   * reportar `down`.
   */
  @Get('ready')
  @HealthCheck()
  ready() {
    const wagerTransactionsQueueUrl = requireEnv('SQS_WAGER_TRANSACTIONS_QUEUE_URL');
    return this.health.check([
      () => this.mikroOrmIndicator.pingCheck('database'),
      () => this.sqsIndicator.pingCheck('sqs', wagerTransactionsQueueUrl),
    ]);
  }
}
