import { SQSClient } from '@aws-sdk/client-sqs';
import { Provider } from '@nestjs/common';

export const SQS_CLIENT = Symbol('SQS_CLIENT');

/**
 * Lê `AWS_ENDPOINT_URL` para apontar pro LocalStack em dev/teste — em AWS
 * real, essa variável simplesmente não existiria e o SDK resolveria o
 * endpoint padrão do serviço a partir de `AWS_REGION` sozinho. Credenciais
 * vêm de env porque é isso que o LocalStack espera (valores fake, não
 * validados) — em AWS real, o SDK também aceitaria essas mesmas variáveis,
 * ou IAM role, sem mudança de código nenhuma.
 */
function buildSqsClient(): SQSClient {
  const endpoint = process.env['AWS_ENDPOINT_URL'];
  return new SQSClient({
    region: process.env['AWS_REGION'] ?? 'us-east-1',
    // Sob `exactOptionalPropertyTypes`, `endpoint` do SDK não aceita
    // `undefined` explícito (só a chave ausente) — daí o spread condicional
    // em vez de `endpoint: endpoint`. Em AWS real (sem LocalStack), a
    // variável não existe e o SDK resolve o endpoint padrão do serviço
    // sozinho a partir de `region`.
    ...(endpoint ? { endpoint } : {}),
    credentials: {
      accessKeyId: process.env['AWS_ACCESS_KEY_ID'] ?? 'localstack',
      secretAccessKey: process.env['AWS_SECRET_ACCESS_KEY'] ?? 'localstack',
    },
  });
}

export const SqsClientProvider: Provider = {
  provide: SQS_CLIENT,
  useFactory: buildSqsClient,
};
