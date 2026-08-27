import type { IncomingMessage } from 'node:http';
import { Body, Controller, Get, HttpCode, HttpStatus, NotFoundException, Param, Post, Query, Req } from '@nestjs/common';
import { ConflictException } from '@nestjs/common';
import { Inject } from '@nestjs/common';
import { Money, MoneyProps } from '../../../domain/money/money';
import { LedgerDirection } from '../../../domain/ledger/wallet-ledger-entry';
import { FailureCode } from '../../../domain/wager-transaction/failure-code';
import { WALLET_REPOSITORY } from '../../../application/ports/wallet-repository.port';
import type { WalletRepositoryPort } from '../../../application/ports/wallet-repository.port';
import { WALLET_LEDGER_ENTRY_REPOSITORY } from '../../../application/ports/wallet-ledger-entry-repository.port';
import type { WalletLedgerEntryRepositoryPort } from '../../../application/ports/wallet-ledger-entry-repository.port';
import { OpenWalletUseCase } from '../../../application/use-cases/open-wallet.use-case';
import { ReconcileWalletResult, ReconcileWalletUseCase } from '../../../application/use-cases/reconcile-wallet.use-case';
import { OpenWalletRequestDto } from './dto/open-wallet-request.dto';
import { LedgerQueryDto } from './dto/ledger-query.dto';
import { decodeLedgerCursor, encodeLedgerCursor } from './ledger-cursor.util';

interface WalletResponseDto {
  id: string;
  playerId: string;
  balance: MoneyProps;
  version: number;
}

interface LedgerEntryResponseDto {
  id: string;
  transactionId: string;
  direction: LedgerDirection;
  amount: MoneyProps;
  balanceBefore: MoneyProps;
  balanceAfter: MoneyProps;
  createdAt: string;
}

interface LedgerPageResponseDto {
  entries: LedgerEntryResponseDto[];
  nextCursor: string | null;
}

const DEFAULT_LEDGER_PAGE_SIZE = 50;

@Controller('wallets')
export class WalletsController {
  constructor(
    private readonly openWalletUseCase: OpenWalletUseCase,
    private readonly reconcileWalletUseCase: ReconcileWalletUseCase,
    @Inject(WALLET_REPOSITORY) private readonly walletRepository: WalletRepositoryPort,
    @Inject(WALLET_LEDGER_ENTRY_REPOSITORY)
    private readonly ledgerRepository: WalletLedgerEntryRepositoryPort,
  ) {}

  @Post()
  async openWallet(
    @Body() body: OpenWalletRequestDto,
    @Req() req: IncomingMessage,
  ): Promise<WalletResponseDto> {
    // Money.from() valida formato/moeda/não-negatividade — erros viram
    // DomainValidationError, traduzidos para 400 pelo DomainErrorFilter.
    const initialBalance = Money.from(body.initialBalance);

    const result = await this.openWalletUseCase.execute({
      playerId: body.playerId,
      initialBalance,
      // Reusa o `req.id` que o pino-http já gerou pra esta requisição
      // (seção 12: `correlationId` nos logs) em vez de um `randomUUID()`
      // desacoplado — assim o log de acesso automático (`GET`/`POST ...
      // 200 - Xms`, com `correlationId`) e o `EventContext.correlationId`
      // que acaba nos eventos da outbox são o MESMO id, não dois
      // identificadores paralelos e não correlacionáveis entre si.
      correlationId: String(req.id),
    });

    if (result.outcome === 'alreadyExists') {
      throw new ConflictException({
        failureCode: 'WALLET_ALREADY_EXISTS',
        message: `A wallet already exists for player "${result.playerId}" in currency "${result.currency}"`,
      });
    }

    return this.toWalletResponse(result.wallet);
  }

  @Get(':walletId')
  async getWallet(@Param('walletId') walletId: string): Promise<WalletResponseDto> {
    const wallet = await this.walletRepository.findById(walletId);
    if (!wallet) {
      throw new NotFoundException({
        failureCode: FailureCode.WalletNotFound,
        message: `Wallet "${walletId}" not found`,
      });
    }
    return this.toWalletResponse(wallet);
  }

  @Get(':walletId/ledger')
  async getLedger(
    @Param('walletId') walletId: string,
    @Query() query: LedgerQueryDto,
  ): Promise<LedgerPageResponseDto> {
    const wallet = await this.walletRepository.findById(walletId);
    if (!wallet) {
      throw new NotFoundException({
        failureCode: FailureCode.WalletNotFound,
        message: `Wallet "${walletId}" not found`,
      });
    }

    const limit = query.limit ?? DEFAULT_LEDGER_PAGE_SIZE;
    const after = query.cursor ? decodeLedgerCursor(query.cursor) : undefined;

    // Busca 1 a mais que o pedido só para saber com certeza se há próxima
    // página, sem precisar de um COUNT separado — descartada antes de
    // devolver a resposta.
    const rows = await this.ledgerRepository.findByWalletId(walletId, { limit: limit + 1, after });
    const hasMore = rows.length > limit;
    const entries = hasMore ? rows.slice(0, limit) : rows;

    const lastEntry = entries[entries.length - 1];
    const nextCursor =
      hasMore && lastEntry ? encodeLedgerCursor({ createdAt: lastEntry.createdAt, id: lastEntry.id }) : null;

    return {
      entries: entries.map((entry) => ({
        id: entry.id,
        transactionId: entry.transactionId,
        direction: entry.direction,
        amount: entry.money.toJSON(),
        balanceBefore: entry.balanceBefore.toJSON(),
        balanceAfter: entry.balanceAfter.toJSON(),
        createdAt: entry.createdAt.toISOString(),
      })),
      nextCursor,
    };
  }

  @Post(':walletId/reconciliation')
  // 200, não o 201 padrão do Nest para POST — mesmo racional do
  // `@HttpCode(HttpStatus.OK)` em `WageringController.submit()`: isto
  // recalcula e relata um estado existente, não cria um recurso novo. Gap
  // real encontrado pelo teste de carga (`test/load/run.ts`), não por
  // inspeção — o harness assumia 200 e sinalizava toda reconciliação bem-
  // sucedida como divergente, por checar o status errado.
  @HttpCode(HttpStatus.OK)
  async reconcile(@Param('walletId') walletId: string): Promise<ReconcileWalletResult> {
    const result = await this.reconcileWalletUseCase.execute(walletId);
    if (!result) {
      throw new NotFoundException({
        failureCode: FailureCode.WalletNotFound,
        message: `Wallet "${walletId}" not found`,
      });
    }
    return result;
  }

  private toWalletResponse(wallet: { id: string; playerId: string; balance: Money; version: number }): WalletResponseDto {
    return {
      id: wallet.id,
      playerId: wallet.playerId,
      balance: wallet.balance.toJSON(),
      version: wallet.version,
    };
  }
}
