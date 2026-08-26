import { Money } from '../money/money';
import { UnbalancedLedgerEntryError } from './ledger.errors';

export enum LedgerDirection {
  Debit = 'DEBIT',
  Credit = 'CREDIT',
}

export interface CreateLedgerEntryProps {
  id: string;
  walletId: string;
  transactionId: string;
  direction: LedgerDirection;
  money: Money;
  balanceBefore: Money;
  balanceAfter: Money;
  createdAt?: Date;
}

export interface LedgerEntryState {
  id: string;
  walletId: string;
  transactionId: string;
  direction: LedgerDirection;
  money: Money;
  balanceBefore: Money;
  balanceAfter: Money;
  createdAt: Date;
}

/**
 * Lançamento do ledger. Sem campos mutáveis, sem métodos de transição — a
 * imutabilidade aqui é estrutural (todo campo é `readonly`), não uma promessa
 * de "por favor não mude isso". Isso reflete a regra de negócio real: um
 * ledger financeiro nunca corrige um lançamento existente, ele lança uma
 * entrada NOVA que compensa a anterior (é exatamente isso que REFUND/ROLLBACK
 * fazem em termos de wallet, e é por isso que a seção 5 proíbe update/delete
 * no ledger).
 */
export class WalletLedgerEntry {
  private constructor(
    public readonly id: string,
    public readonly walletId: string,
    public readonly transactionId: string,
    public readonly direction: LedgerDirection,
    public readonly money: Money,
    public readonly balanceBefore: Money,
    public readonly balanceAfter: Money,
    public readonly createdAt: Date,
  ) {}

  /**
   * Único ponto de criação. Valida a aritmética do lançamento no momento da
   * criação — não em um método `isBalanced()` chamado "às vezes" por quem
   * lembrar. Se a conta não fecha, o objeto nunca chega a existir.
   */
  static create(props: CreateLedgerEntryProps): WalletLedgerEntry {
    const { direction, money, balanceBefore, balanceAfter } = props;

    const expectedBalanceAfter =
      direction === LedgerDirection.Debit ? balanceBefore.subtract(money) : balanceBefore.add(money);

    if (!expectedBalanceAfter.equals(balanceAfter)) {
      throw new UnbalancedLedgerEntryError();
    }

    return new WalletLedgerEntry(
      props.id,
      props.walletId,
      props.transactionId,
      direction,
      money,
      balanceBefore,
      balanceAfter,
      props.createdAt ?? new Date(),
    );
  }

  /** Reidratação a partir da persistência — já validado na escrita, não revalida. */
  static rehydrate(state: LedgerEntryState): WalletLedgerEntry {
    return new WalletLedgerEntry(
      state.id,
      state.walletId,
      state.transactionId,
      state.direction,
      state.money,
      state.balanceBefore,
      state.balanceAfter,
      state.createdAt,
    );
  }

  /**
   * Exposta mesmo sendo redundante com a validação em `create()`: útil para
   * scripts de reconciliação/auditoria que leem lançamentos já persistidos e
   * querem reverificar a aritmética de forma independente, sem reconstruir o
   * objeto via `create()` (que exigiria os mesmos dados que estão sendo
   * auditados — a checagem perderia o sentido).
   */
  isBalanced(): boolean {
    const expected =
      this.direction === LedgerDirection.Debit
        ? this.balanceBefore.subtract(this.money)
        : this.balanceBefore.add(this.money);
    return expected.equals(this.balanceAfter);
  }
}
