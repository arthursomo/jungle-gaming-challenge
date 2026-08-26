/**
 * Taxonomia de códigos de falha (seção 7.2). Cada código responde uma
 * pergunta prática para o provedor: "isso é permanente, ou eu deveria
 * reenviar depois de corrigir algo?". Prefixamos por categoria semântica
 * (saldo, referência, wallet, estrutural, infraestrutura) para que a lista
 * cresça sem colidir e para que o mapeamento pra HTTP status, na borda da
 * API, possa ser feito por categoria em vez de código a código.
 *
 * Nenhum destes é usado para conflito de idempotência (seção 9) — isso é uma
 * categoria à parte, tratada como 409 antes mesmo de uma WagerTransaction
 * chegar a existir, então não faz parte da taxonomia de rejeição de negócio.
 */
export enum FailureCode {
  // --- Saldo ---
  /** BET rejeitado por falta de saldo. Requer o jogador ter fundos — reenvio não ajuda sem isso. */
  InsufficientBalance = 'INSUFFICIENT_BALANCE',
  /** REFUND/ROLLBACK que deixaria o saldo negativo. Distinto do código acima
   *  de propósito (regra 9, seção 7): aqui o problema é que o saldo já mudou
   *  desde a operação original, não que o jogador nunca teve fundos. */
  ReversalWouldCauseNegativeBalance = 'REVERSAL_WOULD_CAUSE_NEGATIVE_BALANCE',

  // --- Moeda ---
  CurrencyMismatch = 'CURRENCY_MISMATCH',

  // --- Referência (REFUND / ROLLBACK) ---
  /** PENDING_REFERENCE esgotou tentativas/TTL sem encontrar a referência (seção 7.1). */
  ReferenceNotFound = 'REFERENCE_NOT_FOUND',
  /** Referência existe, mas provider/player/wallet/currency/round divergem (regra 2). */
  ReferenceContextMismatch = 'REFERENCE_CONTEXT_MISMATCH',
  /** REFUND só referencia BET; ROLLBACK só referencia BET, WIN ou REFUND (regra 3). */
  ReferenceKindNotAllowed = 'REFERENCE_KIND_NOT_ALLOWED',
  /** A referência precisa estar PROCESSED para ser revertida. */
  ReferenceNotReversible = 'REFERENCE_NOT_REVERSIBLE',
  /** A mesma referência já foi revertida uma vez pelo mesmo tipo de operação (regra 4). */
  ReferenceAlreadyReversed = 'REFERENCE_ALREADY_REVERSED',
  /** Valor do REFUND/ROLLBACK diferente do valor da referência (regra 5 — sem reversão parcial). */
  ReferenceAmountMismatch = 'REFERENCE_AMOUNT_MISMATCH',

  // --- Wallet ---
  WalletNotFound = 'WALLET_NOT_FOUND',
  /** walletId informado não pertence ao playerId informado. */
  WalletPlayerMismatch = 'WALLET_PLAYER_MISMATCH',

  // --- Estrutural ---
  /** OPENING é interno — não pode ser submetido via API nem via fila. */
  OpeningKindNotAllowedExternally = 'OPENING_KIND_NOT_ALLOWED_EXTERNALLY',

  // --- Infraestrutura permanente (usado com fail(), não com reject()) ---
  /** Erro técnico permanente após esgotar as tentativas de retry — auditável, vai pra DLQ. */
  InfrastructurePermanentFailure = 'INFRASTRUCTURE_PERMANENT_FAILURE',
}
