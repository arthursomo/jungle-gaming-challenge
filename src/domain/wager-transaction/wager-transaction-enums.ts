export enum WagerTransactionKind {
  /** Interno: crédito de abertura da wallet. Nunca submetido via API/fila. */
  Opening = 'OPENING',
  Bet = 'BET',
  Win = 'WIN',
  Loss = 'LOSS',
  Refund = 'REFUND',
  Rollback = 'ROLLBACK',
}

/**
 * Subconjunto de kinds que provedores externos podem submeter via HTTP ou
 * SQS. Vive ao lado do enum principal (não como um enum TS separado) porque
 * é literalmente o mesmo enum menos um valor — duplicar como outro enum só
 * criaria duas fontes de verdade que podem divergir.
 */
export const EXTERNALLY_SUBMITTABLE_KINDS: ReadonlySet<WagerTransactionKind> = new Set([
  WagerTransactionKind.Bet,
  WagerTransactionKind.Win,
  WagerTransactionKind.Loss,
  WagerTransactionKind.Refund,
  WagerTransactionKind.Rollback,
]);

export enum WagerTransactionStatus {
  /** Aceita, ainda não aplicada. */
  Pending = 'PENDING',
  /** Aguardando a transação referenciada (REFUND/ROLLBACK fora de ordem). */
  PendingReference = 'PENDING_REFERENCE',
  /** Terminal: aplicada com sucesso. */
  Processed = 'PROCESSED',
  /** Terminal: violação de regra de negócio. */
  Rejected = 'REJECTED',
  /** Terminal: erro permanente de infraestrutura, auditável. */
  Failed = 'FAILED',
}

export const TERMINAL_STATUSES: ReadonlySet<WagerTransactionStatus> = new Set([
  WagerTransactionStatus.Processed,
  WagerTransactionStatus.Rejected,
  WagerTransactionStatus.Failed,
]);
