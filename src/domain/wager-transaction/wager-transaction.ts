import { randomUUID } from 'node:crypto';
import { LedgerDirection } from '../ledger/wallet-ledger-entry';
import { Money } from '../money/money';
import { FailureCode } from './failure-code';
import {
  EXTERNALLY_SUBMITTABLE_KINDS,
  TERMINAL_STATUSES,
  WagerTransactionKind,
  WagerTransactionStatus,
} from './wager-transaction-enums';
import {
  InvalidTransactionStateError,
  LedgerDirectionNotApplicableError,
  MissingReferenceError,
  MissingReferenceForRollbackDirectionError,
  OpeningKindNotAllowedExternallyError,
  UnexpectedReferenceError,
} from './wager-transaction.errors';

export { WagerTransactionKind, WagerTransactionStatus };

export interface CreateWagerTransactionProps {
  id?: string;
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  payloadHash: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: Money;
  /**
   * Ver o mesmo comentário em `HashableWagerTransactionPayload` — o call site
   * real (`kind === Refund/Rollback ? ref : undefined`) precisa poder passar
   * `undefined` explicitamente, então essa é a exceção deliberada à regra
   * geral de manter `?:` estrito neste arquivo (compare com `id?`/`now?`
   * abaixo, que continuam estritos de propósito: lá, `undefined` explícito
   * seria quase sempre um erro do chamador, não um caminho de negócio válido).
   */
  referenceExternalTransactionId?: string | undefined;
  now?: Date;
}

export interface CreateOpeningTransactionProps {
  id?: string;
  walletId: string;
  playerId: string;
  /**
   * Opcionais de propósito — a implementação usa `OPENING_ROUND_ID`/
   * `OPENING_GAME_ID` quando omitidos (ver comentário acima da classe: "valor
   * fixo, não configurável"). Só existem como parâmetro para permitir um
   * valor customizado em teste; nenhum call site de produção deveria
   * precisar informá-los.
   */
  roundId?: string;
  gameId?: string;
  money: Money;
  now?: Date;
}

export interface WagerTransactionState {
  id: string;
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  payloadHash: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: Money;
  /**
   * Estes quatro campos vêm de colunas NULLABLE no banco (migration 0002).
   * `WagerTransactionMapper.toDomain()` converte o `null` do Postgres — que
   * sempre "aparece" mesmo quando a coluna não tem valor, diferente de uma
   * chave ausente em JS — via `row.referenceTransactionId ?? undefined`.
   * Por isso os quatro aceitam `| undefined` explícito aqui, diferente dos
   * campos "genuinely required" acima.
   */
  referenceExternalTransactionId?: string | undefined;
  createdAt: Date;
  status: WagerTransactionStatus;
  referenceTransactionId?: string | undefined;
  failureCode?: FailureCode | undefined;
  processedAt?: Date | undefined;
}

/**
 * Regra central de OPENING dentro deste sistema interno: usamos um valor
 * fixo, não configurável, de "round" e "game" para a transação de abertura —
 * ela não corresponde a uma rodada de jogo real, é só o veículo para dar à
 * abertura de saldo uma WagerTransaction e um lançamento de ledger, como o
 * resto do sistema espera.
 */
const OPENING_ROUND_ID = 'internal-wallet-opening';
const OPENING_GAME_ID = 'internal';

/**
 * Aggregate. Representa uma operação financeira recebida de um provedor
 * (ou, no caso de OPENING, gerada internamente) e sua máquina de estados.
 *
 * Design deliberado: os dados "de negócio" (providerId, kind, money, etc.)
 * são `readonly` — nunca mudam depois de criados, porque descrevem "o que foi
 * pedido", não "o que aconteceu". Só o que descreve o PROCESSAMENTO da
 * transação (`_status`, `_referenceTransactionId`, `_failureCode`,
 * `_processedAt`) é mutável, e só através dos métodos de transição abaixo.
 */
export class WagerTransaction {
  private constructor(
    public readonly id: string,
    public readonly providerId: string,
    public readonly externalTransactionId: string,
    public readonly idempotencyKey: string,
    public readonly payloadHash: string,
    public readonly walletId: string,
    public readonly playerId: string,
    public readonly roundId: string,
    public readonly gameId: string,
    public readonly kind: WagerTransactionKind,
    public readonly money: Money,
    public readonly referenceExternalTransactionId: string | undefined,
    public readonly createdAt: Date,
    private _status: WagerTransactionStatus,
    private _referenceTransactionId?: string,
    private _failureCode?: FailureCode,
    private _processedAt?: Date,
  ) {}

  /**
   * Fábrica para transações submetidas por provedores externos (HTTP ou
   * SQS). Recusa OPENING por construção — quem quiser criar uma transação de
   * abertura precisa usar `createOpening()`, que não aceita `kind` como
   * parâmetro (não há como um chamador externo produzir um OPENING por
   * engano ou má-fé).
   */
  static create(props: CreateWagerTransactionProps): WagerTransaction {
    if (!EXTERNALLY_SUBMITTABLE_KINDS.has(props.kind)) {
      throw new OpeningKindNotAllowedExternallyError();
    }

    const requiresReference =
      props.kind === WagerTransactionKind.Refund || props.kind === WagerTransactionKind.Rollback;

    if (requiresReference && !props.referenceExternalTransactionId) {
      throw new MissingReferenceError(props.kind);
    }
    if (!requiresReference && props.referenceExternalTransactionId) {
      throw new UnexpectedReferenceError(props.kind);
    }

    const now = props.now ?? new Date();

    return new WagerTransaction(
      props.id ?? randomUUID(),
      props.providerId,
      props.externalTransactionId,
      props.idempotencyKey,
      props.payloadHash,
      props.walletId,
      props.playerId,
      props.roundId,
      props.gameId,
      props.kind,
      props.money,
      props.referenceExternalTransactionId,
      now,
      WagerTransactionStatus.Pending,
    );
  }

  /**
   * Fábrica exclusiva para a transação interna de abertura de wallet. Sem
   * `idempotencyKey`/`payloadHash` reais de provedor externo — usamos
   * valores sintéticos, mas estáveis e determinísticos por wallet, para que
   * a mesma linha de código que trata idempotência em geral também cubra
   * este caso sem `if` especial: reabrir a "mesma" wallet (o que a constraint
   * de unicidade em playerId+currency já impede) produziria a mesma key.
   */
  static createOpening(props: CreateOpeningTransactionProps): WagerTransaction {
    const now = props.now ?? new Date();
    const externalTransactionId = `opening:${props.walletId}`;

    return new WagerTransaction(
      props.id ?? randomUUID(),
      'internal',
      externalTransactionId,
      `internal:${externalTransactionId}`,
      // payloadHash sintético: a abertura nunca é reenviada por um provedor,
      // então não há payload externo real para hashear — o valor só precisa
      // ser estável e não-vazio para satisfazer o mesmo contrato do campo.
      `internal:${props.walletId}`,
      props.walletId,
      props.playerId,
      props.roundId ?? OPENING_ROUND_ID,
      props.gameId ?? OPENING_GAME_ID,
      WagerTransactionKind.Opening,
      props.money,
      undefined,
      now,
      WagerTransactionStatus.Pending,
    );
  }

  /** Reconstrução a partir da persistência — não revalida regras de transição. */
  static rehydrate(state: WagerTransactionState): WagerTransaction {
    return new WagerTransaction(
      state.id,
      state.providerId,
      state.externalTransactionId,
      state.idempotencyKey,
      state.payloadHash,
      state.walletId,
      state.playerId,
      state.roundId,
      state.gameId,
      state.kind,
      state.money,
      state.referenceExternalTransactionId,
      state.createdAt,
      state.status,
      state.referenceTransactionId,
      state.failureCode,
      state.processedAt,
    );
  }

  get status(): WagerTransactionStatus {
    return this._status;
  }

  get referenceTransactionId(): string | undefined {
    return this._referenceTransactionId;
  }

  get failureCode(): FailureCode | undefined {
    return this._failureCode;
  }

  get processedAt(): Date | undefined {
    return this._processedAt;
  }

  private assertNotTerminal(attemptedTransition: string): void {
    if (TERMINAL_STATUSES.has(this._status)) {
      throw new InvalidTransactionStateError(this._status, attemptedTransition);
    }
  }

  markProcessed(referenceTransactionId: string | undefined, at: Date = new Date()): void {
    this.assertNotTerminal('markProcessed');
    this._status = WagerTransactionStatus.Processed;
    this._referenceTransactionId = referenceTransactionId;
    this._processedAt = at;
  }

  /**
   * Idempotente em relação a si mesma: uma transação já em PENDING_REFERENCE
   * pode receber markPendingReference() de novo a cada tentativa do worker de
   * reprocessamento (seção 7.1) que ainda não achou a referência — isso não é
   * uma transição "nova", é a mesma reafirmada, então não tratamos como erro.
   */
  markPendingReference(): void {
    if (
      this._status !== WagerTransactionStatus.Pending &&
      this._status !== WagerTransactionStatus.PendingReference
    ) {
      throw new InvalidTransactionStateError(this._status, 'markPendingReference');
    }
    this._status = WagerTransactionStatus.PendingReference;
  }

  reject(code: FailureCode, at: Date = new Date()): void {
    this.assertNotTerminal('reject');
    this._status = WagerTransactionStatus.Rejected;
    this._failureCode = code;
    this._processedAt = at;
  }

  fail(code: FailureCode, at: Date = new Date()): void {
    this.assertNotTerminal('fail');
    this._status = WagerTransactionStatus.Failed;
    this._failureCode = code;
    this._processedAt = at;
  }

  isTerminal(): boolean {
    return TERMINAL_STATUSES.has(this._status);
  }

  /** LOSS registra o resultado sem mover saldo — é o único kind onde isto é false. */
  affectsBalance(): boolean {
    return this.kind !== WagerTransactionKind.Loss;
  }

  requiresReference(): boolean {
    return this.kind === WagerTransactionKind.Refund || this.kind === WagerTransactionKind.Rollback;
  }

  /** Usado no boundary de idempotência: mesma key, hash diferente = conflito, não replay. */
  matchesPayload(payloadHash: string): boolean {
    return this.payloadHash === payloadHash;
  }

  /**
   * Direção do lançamento de ledger que esta transação produz.
   *
   * ROLLBACK é o caso interessante: sua direção é sempre o INVERSO da direção
   * que a transação referenciada produziu — reverter um BET (que foi um
   * débito) gera um crédito; reverter um WIN ou REFUND (que foram créditos)
   * gera um débito. Por isso o parâmetro `reference` é obrigatório quando o
   * kind é ROLLBACK: sem saber o que está sendo revertido, não há como saber
   * o sentido da reversão.
   */
  ledgerDirectionFor(reference?: WagerTransaction): LedgerDirection {
    switch (this.kind) {
      case WagerTransactionKind.Opening:
      case WagerTransactionKind.Win:
      case WagerTransactionKind.Refund:
        return LedgerDirection.Credit;

      case WagerTransactionKind.Bet:
        return LedgerDirection.Debit;

      case WagerTransactionKind.Rollback: {
        if (!reference) {
          throw new MissingReferenceForRollbackDirectionError();
        }
        const referenceDirection = reference.ledgerDirectionFor();
        return referenceDirection === LedgerDirection.Debit
          ? LedgerDirection.Credit
          : LedgerDirection.Debit;
      }

      case WagerTransactionKind.Loss:
        throw new LedgerDirectionNotApplicableError(this.kind);
    }
  }
}
