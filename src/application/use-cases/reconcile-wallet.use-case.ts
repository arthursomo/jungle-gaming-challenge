import { Inject, Injectable, Logger } from '@nestjs/common';
import { Money, MoneyProps } from '../../domain/money/money';
import { LedgerDirection } from '../../domain/ledger/wallet-ledger-entry';
import { WALLET_REPOSITORY } from '../ports/wallet-repository.port';
import type { WalletRepositoryPort } from '../ports/wallet-repository.port';
import { WALLET_LEDGER_ENTRY_REPOSITORY, LedgerCursor } from '../ports/wallet-ledger-entry-repository.port';
import type { WalletLedgerEntryRepositoryPort } from '../ports/wallet-ledger-entry-repository.port';

const PAGE_SIZE = 500;

export interface ReconcileWalletResult {
  walletId: string;
  storedBalance: MoneyProps;
  calculatedBalance: MoneyProps;
  difference: MoneyProps;
  consistent: boolean;
  checkedEntries: number;
}

/**
 * `POST /wallets/:walletId/reconciliation` (seção 9) — recalcula o saldo a
 * partir do ledger (a fonte de verdade auditável, seção 6.4) e compara com o
 * saldo armazenado na `Wallet`. Puramente de LEITURA: a seção 9 é explícita
 * que "divergências não são corrigidas silenciosamente" — este use case
 * nunca escreve nada, só relata (e loga, quando inconsistente).
 */
@Injectable()
export class ReconcileWalletUseCase {
  private readonly logger = new Logger(ReconcileWalletUseCase.name);

  constructor(
    @Inject(WALLET_REPOSITORY) private readonly walletRepository: WalletRepositoryPort,
    @Inject(WALLET_LEDGER_ENTRY_REPOSITORY)
    private readonly ledgerRepository: WalletLedgerEntryRepositoryPort,
  ) {}

  /** `null` quando a wallet não existe — quem chama decide o 404 (não é papel do use case conhecer HTTP). */
  async execute(walletId: string): Promise<ReconcileWalletResult | null> {
    const wallet = await this.walletRepository.findById(walletId);
    if (!wallet) {
      return null;
    }

    const { balance: calculatedBalance, checkedEntries } = await this.computeCalculatedBalance(
      walletId,
      wallet.currency,
    );

    const difference = wallet.balance.subtract(calculatedBalance);
    const consistent = difference.isZero();

    if (!consistent) {
      // As três quantias vão no texto da mensagem, não como campos
      // estruturados à parte — este É o log cujo propósito inteiro é expor
      // um saldo divergente para investigação (seção 9); omiti-las tornaria
      // o próprio alerta inútil. Isso não é o mesmo que logar um payload
      // financeiro de uma requisição (seção 12) — é um valor computado,
      // reportado deliberadamente.
      this.logger.error(
        { walletId },
        `Wallet balance mismatch: stored=${wallet.balance.toString()} calculated=${calculatedBalance.toString()} difference=${difference.toString()} (checked ${checkedEntries} ledger entries)`,
      );
    }

    return {
      walletId,
      storedBalance: wallet.balance.toJSON(),
      calculatedBalance: calculatedBalance.toJSON(),
      difference: difference.toJSON(),
      consistent,
      checkedEntries,
    };
  }

  /**
   * Percorre o ledger inteiro da wallet em páginas (mesmo cursor de seek
   * pagination do `GET /wallets/:id/ledger`) somando CREDIT e subtraindo
   * DEBIT — não um único `findByWalletId` sem limite, para não carregar uma
   * wallet com histórico muito longo inteira na memória de uma vez.
   */
  private async computeCalculatedBalance(
    walletId: string,
    currency: string,
  ): Promise<{ balance: Money; checkedEntries: number }> {
    let balance = Money.zero(currency);
    let checkedEntries = 0;
    let cursor: LedgerCursor | undefined;

    for (;;) {
      const page = await this.ledgerRepository.findByWalletId(walletId, { limit: PAGE_SIZE, after: cursor });
      if (page.length === 0) {
        break;
      }

      for (const entry of page) {
        balance = entry.direction === LedgerDirection.Credit ? balance.add(entry.money) : balance.subtract(entry.money);
        checkedEntries += 1;
      }

      const lastEntry = page[page.length - 1]!;
      cursor = { createdAt: lastEntry.createdAt, id: lastEntry.id };

      if (page.length < PAGE_SIZE) {
        break;
      }
    }

    return { balance, checkedEntries };
  }
}
