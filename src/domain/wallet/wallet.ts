import { randomUUID } from 'node:crypto';
import { LedgerDirection, WalletLedgerEntry } from '../ledger/wallet-ledger-entry';
import { Money } from '../money/money';
import {
  InsufficientBalanceError,
  InvalidWalletOperationAmountError,
  WalletCurrencyMismatchError,
} from './wallet.errors';

export interface OpenWalletProps {
  id?: string;
  playerId: string;
  initialBalance: Money;
  /**
   * `string | undefined` explícito: o call site esperado, quando a camada
   * de aplicação existir, é algo como
   * `openingTransactionId: initialBalance.isZero() ? undefined : openingTx.id`
   * — um ternário que produz `undefined` de propósito quando não há
   * transação de abertura a referenciar, não uma chave esquecida.
   */
  openingTransactionId?: string | undefined;
  now?: Date;
}

export interface WalletState {
  id: string;
  playerId: string;
  currency: string;
  balance: Money;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface OpenWalletResult {
  wallet: Wallet;
  /** Presente somente quando initialBalance > 0 (ver seção 9 do desafio). */
  openingLedgerEntry?: WalletLedgerEntry;
}

/**
 * Aggregate root. A unidade de concorrência do sistema inteiro é o `walletId`
 * (seção 8) — é por isso que débito e crédito vivem aqui, e não em um
 * "WalletService" externo: qualquer transição de saldo passa, sempre, por uma
 * única instância de Wallet, o que torna o agregado o lugar natural para
 * travar (a nível de linha, no repositório) durante a transação.
 *
 * IMPORTANTE: esta classe não é, por si só, thread-safe nem concorrency-aware.
 * Ela assume que quem a instanciou já garantiu acesso exclusivo ao registro
 * (via `SELECT ... FOR UPDATE` na camada de repositório, dentro da mesma
 * transação SQL que depois vai persistir o resultado). A garantia de
 * concorrência é uma responsabilidade de infraestrutura orquestrada pelo use
 * case — o domínio só expressa as invariantes que precisam valer sempre.
 */
export class Wallet {
  private constructor(
    public readonly id: string,
    public readonly playerId: string,
    public readonly currency: string,
    private _balance: Money,
    private _version: number,
    public readonly createdAt: Date,
    private _updatedAt: Date,
  ) {}

  static open(props: OpenWalletProps): OpenWalletResult {
    const now = props.now ?? new Date();
    const wallet = new Wallet(
      props.id ?? randomUUID(),
      props.playerId,
      props.initialBalance.currency,
      props.initialBalance,
      // version começa em 1 na criação, ponto — mesmo que initialBalance seja
      // > 0. A regra "incrementa somente quando o saldo muda" se refere a
      // mudanças APÓS a criação: o estado genesis, seja qual for o saldo
      // inicial, é a versão 1 por definição, não o resultado de um incremento.
      1,
      now,
      now,
    );

    if (props.initialBalance.isZero()) {
      return { wallet };
    }

    if (!props.openingTransactionId) {
      // Erro de programação do chamador, não de negócio: quem chama open()
      // com saldo inicial > 0 tem que ter criado a WagerTransaction OPENING
      // antes, para que o lançamento do ledger tenha a quem se referir.
      throw new InvalidWalletOperationAmountError();
    }

    const openingLedgerEntry = WalletLedgerEntry.create({
      id: randomUUID(),
      walletId: wallet.id,
      transactionId: props.openingTransactionId,
      direction: LedgerDirection.Credit,
      money: props.initialBalance,
      balanceBefore: Money.zero(props.initialBalance.currency),
      balanceAfter: props.initialBalance,
      createdAt: now,
    });

    return { wallet, openingLedgerEntry };
  }

  /** Reconstrução a partir da persistência — não revalida regras de transição. */
  static rehydrate(state: WalletState): Wallet {
    return new Wallet(
      state.id,
      state.playerId,
      state.currency,
      state.balance,
      state.version,
      state.createdAt,
      state.updatedAt,
    );
  }

  get balance(): Money {
    return this._balance;
  }

  get version(): number {
    return this._version;
  }

  get updatedAt(): Date {
    return this._updatedAt;
  }

  private assertSameCurrency(money: Money): void {
    if (money.currency !== this.currency) {
      throw new WalletCurrencyMismatchError(this.currency, money.currency);
    }
  }

  /**
   * Remove `money` do saldo e devolve o lançamento correspondente.
   *
   * Lança `InsufficientBalanceError` genérico — de propósito NÃO diferencia
   * "aposta sem saldo" de "reversão que zeraria o saldo": essa distinção
   * (regra 9 da seção 7) é semântica de negócio ligada ao tipo de
   * WagerTransaction sendo processada, algo que a Wallet não conhece e não
   * deveria conhecer. É o use case, que sabe se está processando um BET ou um
   * ROLLBACK, quem traduz este erro genérico para o failureCode específico
   * (INSUFFICIENT_BALANCE vs REVERSAL_WOULD_CAUSE_NEGATIVE_BALANCE). Manter
   * a Wallet ignorante de WagerTransactionKind evita que um agregado de
   * "dinheiro" precise saber sobre conceitos de apostas.
   */
  debit(money: Money, transactionId: string, now: Date = new Date()): WalletLedgerEntry {
    this.assertSameCurrency(money);

    if (!money.isPositive()) {
      throw new InvalidWalletOperationAmountError();
    }

    if (this._balance.isLessThan(money)) {
      throw new InsufficientBalanceError();
    }

    const balanceBefore = this._balance;
    const balanceAfter = balanceBefore.subtract(money);

    const entry = WalletLedgerEntry.create({
      id: randomUUID(),
      walletId: this.id,
      transactionId,
      direction: LedgerDirection.Debit,
      money,
      balanceBefore,
      balanceAfter,
      createdAt: now,
    });

    // Só mutamos o estado do agregado DEPOIS que o lançamento foi construído
    // e validado com sucesso — se WalletLedgerEntry.create() lançar (o que só
    // aconteceria por bug interno, já que os valores vêm daqui mesmo), o saldo
    // não fica mutado pela metade.
    this._balance = balanceAfter;
    this._version += 1;
    this._updatedAt = now;

    return entry;
  }

  /** Adiciona `money` ao saldo e devolve o lançamento correspondente. Nunca falha por saldo. */
  credit(money: Money, transactionId: string, now: Date = new Date()): WalletLedgerEntry {
    this.assertSameCurrency(money);

    if (!money.isPositive()) {
      throw new InvalidWalletOperationAmountError();
    }

    const balanceBefore = this._balance;
    const balanceAfter = balanceBefore.add(money);

    const entry = WalletLedgerEntry.create({
      id: randomUUID(),
      walletId: this.id,
      transactionId,
      direction: LedgerDirection.Credit,
      money,
      balanceBefore,
      balanceAfter,
      createdAt: now,
    });

    this._balance = balanceAfter;
    this._version += 1;
    this._updatedAt = now;

    return entry;
  }
}
