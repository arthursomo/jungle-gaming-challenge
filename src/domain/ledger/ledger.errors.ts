import { InvariantViolationError } from '../shared/domain-error';

/**
 * balanceBefore ± money !== balanceAfter. Isso só pode acontecer por bug de
 * quem construiu o lançamento (Wallet.debit()/credit() sempre calculam os três
 * valores a partir da mesma operação, então nunca deveriam divergir) — não é
 * uma situação que o provedor externo possa causar, por isso é invariante, não
 * regra de negócio.
 */
export class UnbalancedLedgerEntryError extends InvariantViolationError {
  readonly code = 'LEDGER.UNBALANCED_ENTRY';

  constructor() {
    super('Ledger entry arithmetic does not balance: balanceBefore ± money !== balanceAfter');
  }
}
