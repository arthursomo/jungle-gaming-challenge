import type { IncomingMessage } from 'node:http';
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  NotFoundException,
  Param,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { Money, MoneyProps } from '../../../domain/money/money';
import { FailureCode } from '../../../domain/wager-transaction/failure-code';
import { WagerTransaction } from '../../../domain/wager-transaction/wager-transaction';
import { WALLET_REPOSITORY } from '../../../application/ports/wallet-repository.port';
import type { WalletRepositoryPort } from '../../../application/ports/wallet-repository.port';
import { WAGER_TRANSACTION_REPOSITORY } from '../../../application/ports/wager-transaction-repository.port';
import type { WagerTransactionRepositoryPort } from '../../../application/ports/wager-transaction-repository.port';
import {
  ExternallySubmittableWagerTransactionKind,
  ProcessWagerTransactionUseCase,
} from '../../../application/use-cases/process-wager-transaction.use-case';
import { SubmitWagerTransactionRequestDto } from './dto/submit-wager-transaction-request.dto';

interface SubmitWagerTransactionResponseDto {
  transactionId: string;
  status: string;
  balance: MoneyProps;
  idempotentReplay: boolean;
  failureCode?: string;
}

interface WagerTransactionResponseDto {
  id: string;
  providerId: string;
  externalTransactionId: string;
  walletId: string;
  playerId: string;
  kind: string;
  status: string;
  money: MoneyProps;
  referenceTransactionId?: string;
  failureCode?: string;
  createdAt: string;
  processedAt?: string;
}

/** Ver o comentário equivalente em `http-exception.filter.ts` — evita `@types/express` só por causa disto. */
interface MinimalStatusSettableResponse {
  status(code: number): unknown;
}

@Controller()
export class WageringController {
  constructor(
    private readonly processWagerTransactionUseCase: ProcessWagerTransactionUseCase,
    @Inject(WALLET_REPOSITORY) private readonly walletRepository: WalletRepositoryPort,
    @Inject(WAGER_TRANSACTION_REPOSITORY)
    private readonly wagerTransactionRepository: WagerTransactionRepositoryPort,
  ) {}

  @Post('wagering/transactions')
  // Default 200, não o 201 padrão do Nest para POST — "processado" ou
  // "replay idempotente" não é semanticamente "recurso criado" (e os
  // desfechos que realmente merecem outro código, 202/422/404/409, já
  // sobrescrevem isso explicitamente abaixo via `res.status()` ou
  // lançando uma exceção HTTP própria).
  @HttpCode(HttpStatus.OK)
  async submit(
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body: SubmitWagerTransactionRequestDto,
    @Res({ passthrough: true }) res: MinimalStatusSettableResponse,
    @Req() req: IncomingMessage,
  ): Promise<SubmitWagerTransactionResponseDto> {
    if (!idempotencyKey) {
      // Não é um DomainError (é uma exigência de transporte HTTP, seção 9,
      // não uma regra do domínio de apostas) — por isso um BadRequestException
      // comum aqui, não uma subclasse de DomainValidationError.
      throw new BadRequestException({
        failureCode: 'MISSING_IDEMPOTENCY_KEY',
        message: 'The "Idempotency-Key" header is required',
      });
    }

    // Money.from() valida formato/moeda/não-negatividade — erros viram
    // DomainValidationError, traduzidos para 400 pelo HttpExceptionFilter.
    const money = Money.from(body.money);

    const result = await this.processWagerTransactionUseCase.execute({
      providerId: body.providerId,
      externalTransactionId: body.externalTransactionId,
      idempotencyKey,
      playerId: body.playerId,
      walletId: body.walletId,
      roundId: body.roundId,
      gameId: body.gameId,
      // Seguro: `@IsIn(ALLOWED_KINDS)` no DTO já rejeitou qualquer valor fora
      // de `EXTERNALLY_SUBMITTABLE_KINDS` (o mesmo Set que define este tipo)
      // antes do handler rodar.
      kind: body.kind as ExternallySubmittableWagerTransactionKind,
      money,
      referenceExternalTransactionId: body.referenceExternalTransactionId,
      // Mesmo `req.id` do pino-http, não um `randomUUID()` à parte — ver o
      // comentário equivalente em `WalletsController.openWallet()`.
      correlationId: String(req.id),
    });

    switch (result.outcome) {
      case 'walletNotFound':
        throw new NotFoundException({
          failureCode: FailureCode.WalletNotFound,
          message: `Wallet "${result.walletId}" not found`,
        });

      case 'walletPlayerMismatch':
        // 404, não 403: do ponto de vista do chamador, o par
        // (walletId, playerId) informado simplesmente não corresponde a um
        // recurso real — não expomos que o walletId existe para OUTRO player.
        throw new NotFoundException({
          failureCode: FailureCode.WalletPlayerMismatch,
          message: `Wallet "${result.walletId}" does not belong to player "${result.playerId}"`,
        });

      case 'idempotencyConflict':
        throw new ConflictException({
          failureCode: 'IDEMPOTENCY_CONFLICT',
          message: `Idempotency-Key "${result.idempotencyKey}" was already used with a different payload`,
        });

      case 'rejected': {
        res.status(HttpStatus.UNPROCESSABLE_ENTITY);
        return this.toSubmitResponse(result.transaction, await this.currentBalance(result.transaction.walletId), false, result.failureCode);
      }

      case 'failed': {
        // 500, não 422 — isto não é uma regra de negócio que o provedor
        // violou (como `rejected`), é um erro inesperado do nosso lado. O
        // mesmo código que já sairia se a exceção tivesse propagado até o
        // `HttpExceptionFilter` sem tratamento — a diferença é que agora
        // existe uma `WagerTransaction` FAILED persistida e auditável por
        // trás, em vez de nada.
        res.status(HttpStatus.INTERNAL_SERVER_ERROR);
        return this.toSubmitResponse(result.transaction, await this.currentBalance(result.transaction.walletId), false, result.failureCode);
      }

      case 'pendingReference': {
        res.status(HttpStatus.ACCEPTED);
        return this.toSubmitResponse(result.transaction, await this.currentBalance(result.transaction.walletId), false);
      }

      case 'processed':
        return this.toSubmitResponse(result.transaction, await this.currentBalance(result.transaction.walletId), false);

      case 'idempotentReplay':
        return this.toSubmitResponse(result.transaction, await this.currentBalance(result.transaction.walletId), true);
    }
  }

  @Get('wagering/transactions/:transactionId')
  async getById(@Param('transactionId') transactionId: string): Promise<WagerTransactionResponseDto> {
    const transaction = await this.wagerTransactionRepository.findById(transactionId);
    if (!transaction) {
      throw new NotFoundException({
        failureCode: 'TRANSACTION_NOT_FOUND',
        message: `Transaction "${transactionId}" not found`,
      });
    }
    return this.toTransactionResponse(transaction);
  }

  @Get('providers/:providerId/wagering/transactions/:externalTransactionId')
  async getByProviderAndExternalId(
    @Param('providerId') providerId: string,
    @Param('externalTransactionId') externalTransactionId: string,
  ): Promise<WagerTransactionResponseDto> {
    const transaction = await this.wagerTransactionRepository.findOneByProviderAndExternalId(
      providerId,
      externalTransactionId,
    );
    if (!transaction) {
      throw new NotFoundException({
        failureCode: 'TRANSACTION_NOT_FOUND',
        message: `Transaction "${externalTransactionId}" from provider "${providerId}" not found`,
      });
    }
    return this.toTransactionResponse(transaction);
  }

  /**
   * Leitura separada do resultado do use case, de propósito — o use case
   * devolve a `WagerTransaction`, não um snapshot de saldo (não é o papel
   * dele decidir o formato da resposta HTTP). Um `findById` extra é uma
   * escolha deliberada: mantém o contrato do use case focado em avaliar e
   * persistir a transação, não em moldar DTOs de resposta.
   */
  private async currentBalance(walletId: string): Promise<MoneyProps> {
    const wallet = await this.walletRepository.findById(walletId);
    // Não deveria acontecer: se o use case processou algo para este
    // walletId, a wallet existe (acabou de ser lida/travada por ele).
    if (!wallet) {
      throw new Error(`Invariant violation: wallet "${walletId}" vanished after being processed`);
    }
    return wallet.balance.toJSON();
  }

  private toSubmitResponse(
    transaction: WagerTransaction,
    balance: MoneyProps,
    idempotentReplay: boolean,
    failureCode?: FailureCode,
  ): SubmitWagerTransactionResponseDto {
    return {
      transactionId: transaction.id,
      status: transaction.status,
      balance,
      idempotentReplay,
      ...(failureCode !== undefined ? { failureCode } : {}),
    };
  }

  private toTransactionResponse(transaction: WagerTransaction): WagerTransactionResponseDto {
    return {
      id: transaction.id,
      providerId: transaction.providerId,
      externalTransactionId: transaction.externalTransactionId,
      walletId: transaction.walletId,
      playerId: transaction.playerId,
      kind: transaction.kind,
      status: transaction.status,
      money: transaction.money.toJSON(),
      ...(transaction.referenceTransactionId !== undefined
        ? { referenceTransactionId: transaction.referenceTransactionId }
        : {}),
      ...(transaction.failureCode !== undefined ? { failureCode: transaction.failureCode } : {}),
      createdAt: transaction.createdAt.toISOString(),
      ...(transaction.processedAt !== undefined ? { processedAt: transaction.processedAt.toISOString() } : {}),
    };
  }
}
