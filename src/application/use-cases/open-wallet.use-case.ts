import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { EntityManager, UniqueConstraintViolationException } from '@mikro-orm/postgresql';
import { Money } from '../../domain/money/money';
import { Wallet } from '../../domain/wallet/wallet';
import { WagerTransaction } from '../../domain/wager-transaction/wager-transaction';
import { WagerTransactionProcessed, WalletBalanceChanged } from '../../domain/messaging/events';
import { EventContext } from '../../domain/messaging/integration-event';
import { OutboxMessage } from '../../domain/messaging/outbox-message';
import { WALLET_REPOSITORY } from '../ports/wallet-repository.port';
import type { WalletRepositoryPort } from '../ports/wallet-repository.port';
import { WAGER_TRANSACTION_REPOSITORY } from '../ports/wager-transaction-repository.port';
import type { WagerTransactionRepositoryPort } from '../ports/wager-transaction-repository.port';
import { WALLET_LEDGER_ENTRY_REPOSITORY } from '../ports/wallet-ledger-entry-repository.port';
import type { WalletLedgerEntryRepositoryPort } from '../ports/wallet-ledger-entry-repository.port';
import { OUTBOX_MESSAGE_REPOSITORY } from '../ports/outbox-message-repository.port';
import type { OutboxMessageRepositoryPort } from '../ports/outbox-message-repository.port';
import { MetricsService } from '../../infrastructure/observability/metrics.service';

export interface OpenWalletCommand {
  playerId: string;
  initialBalance: Money;
  correlationId: string;
  causationId?: string | undefined;
}

/**
 * Nome própio (não `OpenWalletResult`, já exportado por `wallet.ts` para o
 * retorno de `Wallet.open()`) — evita colidir com esse tipo do domínio, que
 * este use case consome internamente.
 */
export type OpenWalletUseCaseResult =
  | { outcome: 'opened'; wallet: Wallet }
  | { outcome: 'alreadyExists'; playerId: string; currency: string };

/**
 * Caso de uso por trás de `POST /wallets` (seção 9 do desafio). Saldo
 * inicial zero é só a criação da linha `Wallet`; saldo inicial > 0 exige uma
 * WagerTransaction `OPENING` e o lançamento `CREDIT` correspondente no
 * ledger, tudo na mesma transação SQL (exigência explícita da seção 9:
 * "gera uma transação interna OPENING na mesma transação SQL").
 */
@Injectable()
export class OpenWalletUseCase {
  constructor(
    private readonly em: EntityManager,
    @Inject(WALLET_REPOSITORY) private readonly walletRepository: WalletRepositoryPort,
    @Inject(WAGER_TRANSACTION_REPOSITORY)
    private readonly wagerTransactionRepository: WagerTransactionRepositoryPort,
    @Inject(WALLET_LEDGER_ENTRY_REPOSITORY)
    private readonly ledgerRepository: WalletLedgerEntryRepositoryPort,
    @Inject(OUTBOX_MESSAGE_REPOSITORY) private readonly outboxRepository: OutboxMessageRepositoryPort,
    private readonly metrics: MetricsService,
  ) {}

  async execute(command: OpenWalletCommand): Promise<OpenWalletUseCaseResult> {
    // Fast path (fora de transação): mesma otimização do use case principal
    // — evita abrir uma transação à toa para um conflito já conhecido. A
    // garantia real é a constraint UNIQUE em (player_id, currency)
    // (migration 0001), resolvida no catch abaixo.
    const existing = await this.checkExisting(command.playerId, command.initialBalance.currency);
    if (existing) {
      return existing;
    }

    try {
      return await this.em.transactional((trxEm) => this.openWithinTransaction(trxEm, command), {
        clear: true,
      });
    } catch (error) {
      if (!(error instanceof UniqueConstraintViolationException)) {
        throw error;
      }
      this.metrics.incrementLockConflict('wallet_open');

      const existingAfterRace = await this.checkExisting(command.playerId, command.initialBalance.currency);
      if (!existingAfterRace) {
        throw error;
      }
      return existingAfterRace;
    }
  }

  private async checkExisting(playerId: string, currency: string): Promise<OpenWalletUseCaseResult | null> {
    const existing = await this.walletRepository.findByPlayerAndCurrency(playerId, currency);
    return existing ? { outcome: 'alreadyExists', playerId, currency } : null;
  }

  private async openWithinTransaction(
    trxEm: EntityManager,
    command: OpenWalletCommand,
  ): Promise<OpenWalletUseCaseResult> {
    const walletId = randomUUID();

    if (command.initialBalance.isZero()) {
      // `Wallet.open()` não produz WagerTransaction nem lançamento de ledger
      // para saldo inicial zero (ver seu próprio comentário) — nada mais a
      // persistir, e nenhum evento a publicar (não há o que integrar).
      const { wallet } = Wallet.open({ id: walletId, playerId: command.playerId, initialBalance: command.initialBalance });
      await this.walletRepository.save(trxEm, wallet);
      return { outcome: 'opened', wallet };
    }

    const openingTransaction = WagerTransaction.createOpening({
      walletId,
      playerId: command.playerId,
      money: command.initialBalance,
    });

    const { wallet, openingLedgerEntry } = Wallet.open({
      id: walletId,
      playerId: command.playerId,
      initialBalance: command.initialBalance,
      openingTransactionId: openingTransaction.id,
    });

    // Garantido pela própria `Wallet.open()`: com `initialBalance` > 0 (já
    // excluímos o caso zero acima) e `openingTransactionId` informado, o
    // lançamento de ledger sempre é produzido — a única omissão possível é
    // exatamente o ramo `isZero()`, que não é este.
    const ledgerEntry = openingLedgerEntry!;

    openingTransaction.markProcessed(undefined);

    const eventContext: EventContext = {
      correlationId: command.correlationId,
      causationId: command.causationId,
    };

    // Cadeia de FK completa (migrations 0001-0003): wallets <-
    // wager_transactions.wallet_id <- wallet_ledger_entries.{wallet_id,transaction_id}.
    // As três linhas são NOVAS na mesma transação; sem `@ManyToOne` (decisão
    // 1.6) o MikroORM não enxerga essa cadeia para ordenar os INSERTs
    // sozinho (lição 6.1) — cada elo precisa do seu próprio flush, na ordem
    // certa, antes do próximo.
    await this.walletRepository.save(trxEm, wallet);
    await trxEm.flush();

    await this.wagerTransactionRepository.save(trxEm, openingTransaction);
    await trxEm.flush();

    await this.ledgerRepository.insert(trxEm, ledgerEntry);
    await this.outboxRepository.insert(
      trxEm,
      OutboxMessage.enqueue(WagerTransactionProcessed.from(openingTransaction, eventContext)),
    );
    await this.outboxRepository.insert(
      trxEm,
      OutboxMessage.enqueue(WalletBalanceChanged.from(wallet, ledgerEntry, eventContext)),
    );

    return { outcome: 'opened', wallet };
  }
}
