import { Inject, Injectable } from '@nestjs/common';
import { HealthCheckError, HealthIndicator, HealthIndicatorResult } from '@nestjs/terminus';
import { GetQueueAttributesCommand, SQSClient } from '@aws-sdk/client-sqs';
import { SQS_CLIENT } from '../../../infrastructure/messaging/sqs-client.provider';

/**
 * Sem indicador nativo de SQS no `@nestjs/terminus` (só banco de dados, HTTP,
 * disco, memória, microservices) — este segue o mesmo padrão público
 * documentado que `MikroOrmHealthIndicator` usa internamente: estender
 * `HealthIndicator` e chamar `getStatus()`. `GetQueueAttributesCommand` é a
 * checagem mais barata que ainda prova round-trip real até o broker (SQS
 * real ou LocalStack) — não move nem apaga nada.
 */
@Injectable()
export class SqsHealthIndicator extends HealthIndicator {
  constructor(@Inject(SQS_CLIENT) private readonly sqs: SQSClient) {
    super();
  }

  async pingCheck(key: string, queueUrl: string): Promise<HealthIndicatorResult> {
    try {
      await this.sqs.send(new GetQueueAttributesCommand({ QueueUrl: queueUrl, AttributeNames: ['QueueArn'] }));
      return this.getStatus(key, true);
    } catch (error) {
      // `HealthCheckService.check()` só reconhece uma falha se o indicador
      // LANÇAR `HealthCheckError` — só devolver `getStatus(key, false, ...)`
      // (sem lançar) faz o executor tratar como sucesso normal, e
      // `/health/ready` responderia 200 mesmo com o SQS fora do ar.
      // Descoberto derrubando o LocalStack de verdade e vendo a resposta
      // continuar `{"status":"ok", ...}` com o SQS marcado "down" dentro —
      // não é algo que `tsc` ou um teste com mock pegariam.
      const result = this.getStatus(key, false, {
        message: error instanceof Error ? error.message : String(error),
      });
      throw new HealthCheckError('SQS check failed', result);
    }
  }
}
