import { InvariantViolationError } from '../../../domain/shared/domain-error';

/**
 * Uma coluna que deveria conter um dos valores de um enum de domínio (kind,
 * status, failureCode em wager_transactions — migration 0002; direction em
 * wallet_ledger_entries — migration 0003) veio do banco com algo que não
 * bate com nenhum membro conhecido. Isso NUNCA deveria acontecer graças às
 * CHECK constraints correspondentes — mas os mappers não confiam cegamente
 * nelas: se algum dia uma migration de dado manual, uma ferramenta de
 * terceiros ou um bug de versão divergente entre app e schema escrever algo
 * fora do esperado, queremos falhar alto e explícito na borda da
 * persistência, não deixar um `as WagerTransactionKind` silencioso propagar
 * um valor inválido para dentro do domínio.
 */
export class UnknownPersistedEnumValueError extends InvariantViolationError {
  readonly code = 'PERSISTENCE.UNKNOWN_ENUM_VALUE';

  constructor(context: string, raw: string, validValues: readonly string[]) {
    super(
      `Unexpected value "${raw}" for ${context} — expected one of: ${validValues.join(', ')}`,
    );
  }
}
