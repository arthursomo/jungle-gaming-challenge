import { EXTERNALLY_SUBMITTABLE_KINDS } from '../../domain/wager-transaction/wager-transaction-enums';
import { ExternallySubmittableWagerTransactionKind } from '../../application/use-cases/process-wager-transaction.use-case';

/**
 * Formato exato da seção 10 do desafio. `messageId` aqui é o identificador de
 * NEGÓCIO escolhido por quem publicou a mensagem — não o `MessageId` que o
 * SQS atribui à entrega — porque é isso que sobrevive a um reenvio genuíno
 * (o provedor publicando a MESMA operação de novo, numa mensagem SQS NOVA,
 * com um `MessageId` de transporte diferente mas o mesmo `messageId` de
 * negócio). É esse campo que vira a chave de dedup no inbox
 * (`consumerName`, `messageId`), não o `Message.MessageId` do SDK.
 */
export interface WagerTransactionRequestedEnvelope {
  messageId: string;
  type: 'WagerTransactionRequested';
  occurredAt: string;
  data: {
    providerId: string;
    externalTransactionId: string;
    idempotencyKey: string;
    playerId: string;
    walletId: string;
    roundId: string;
    gameId: string;
    kind: ExternallySubmittableWagerTransactionKind;
    money: { amount: string; currency: string };
    referenceExternalTransactionId?: string | undefined;
  };
}

/**
 * Erro deliberadamente FORA da hierarquia de `DomainError` (seção 4) — não é
 * uma violação de regra de negócio, é uma mensagem que nunca deveria ter
 * chegado nesse formato pela fila. O consumer usa isso para classificar a
 * falha como permanente (direto pra DLQ, sem esperar `maxReceiveCount`
 * tentativas de retry que nunca vão corrigir um JSON malformado).
 */
export class MalformedWagerTransactionMessageError extends Error {
  constructor(reason: string) {
    super(`Malformed WagerTransactionRequested message: ${reason}`);
    this.name = new.target.name;
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/**
 * Parser manual (não class-validator) — esta mensagem nunca passa pelo
 * pipeline de HTTP do Nest, então não há `ValidationPipe` para reaproveitar
 * aqui. Validação rasa nos campos (tipo + presença), igual à dos DTOs HTTP:
 * o formato real de `money` é responsabilidade de `Money.from()` no
 * mapeamento para `ProcessWagerTransactionCommand`, não deste parser.
 */
export function parseWagerTransactionRequestedEnvelope(rawBody: string): WagerTransactionRequestedEnvelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw new MalformedWagerTransactionMessageError('body is not valid JSON');
  }

  if (typeof parsed !== 'object' || parsed === null) {
    throw new MalformedWagerTransactionMessageError('body is not a JSON object');
  }

  const envelope = parsed as Record<string, unknown>;

  if (!isNonEmptyString(envelope['messageId'])) {
    throw new MalformedWagerTransactionMessageError('missing "messageId"');
  }
  if (envelope['type'] !== 'WagerTransactionRequested') {
    throw new MalformedWagerTransactionMessageError(`unexpected "type": ${JSON.stringify(envelope['type'])}`);
  }
  if (!isNonEmptyString(envelope['occurredAt'])) {
    throw new MalformedWagerTransactionMessageError('missing "occurredAt"');
  }

  const data = envelope['data'];
  if (typeof data !== 'object' || data === null) {
    throw new MalformedWagerTransactionMessageError('missing "data"');
  }
  const d = data as Record<string, unknown>;

  const requiredStringFields = [
    'providerId',
    'externalTransactionId',
    'idempotencyKey',
    'playerId',
    'walletId',
    'roundId',
    'gameId',
    'kind',
  ] as const;
  for (const field of requiredStringFields) {
    if (!isNonEmptyString(d[field])) {
      throw new MalformedWagerTransactionMessageError(`missing or invalid "data.${field}"`);
    }
  }

  if (!EXTERNALLY_SUBMITTABLE_KINDS.has(d['kind'] as never)) {
    throw new MalformedWagerTransactionMessageError(`"data.kind" is not a submittable kind: ${String(d['kind'])}`);
  }

  const money = d['money'];
  if (
    typeof money !== 'object' ||
    money === null ||
    !isNonEmptyString((money as Record<string, unknown>)['amount']) ||
    !isNonEmptyString((money as Record<string, unknown>)['currency'])
  ) {
    throw new MalformedWagerTransactionMessageError('missing or invalid "data.money"');
  }

  const referenceExternalTransactionId = d['referenceExternalTransactionId'];
  if (referenceExternalTransactionId !== undefined && !isNonEmptyString(referenceExternalTransactionId)) {
    throw new MalformedWagerTransactionMessageError('invalid "data.referenceExternalTransactionId"');
  }

  return {
    messageId: envelope['messageId'] as string,
    type: 'WagerTransactionRequested',
    occurredAt: envelope['occurredAt'] as string,
    data: {
      providerId: d['providerId'] as string,
      externalTransactionId: d['externalTransactionId'] as string,
      idempotencyKey: d['idempotencyKey'] as string,
      playerId: d['playerId'] as string,
      walletId: d['walletId'] as string,
      roundId: d['roundId'] as string,
      gameId: d['gameId'] as string,
      kind: d['kind'] as ExternallySubmittableWagerTransactionKind,
      money: money as { amount: string; currency: string },
      referenceExternalTransactionId: referenceExternalTransactionId as string | undefined,
    },
  };
}
