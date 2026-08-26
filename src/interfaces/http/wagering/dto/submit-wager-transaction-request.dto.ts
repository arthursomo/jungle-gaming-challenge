import { Type } from 'class-transformer';
import { IsIn, IsNotEmpty, IsOptional, IsString, ValidateNested } from 'class-validator';
import { EXTERNALLY_SUBMITTABLE_KINDS } from '../../../../domain/wager-transaction/wager-transaction-enums';
import { MoneyRequestDto } from '../../common/dto/money-request.dto';

/**
 * `@IsIn(...)` reusa o mesmo `Set` runtime que `WagerTransaction.create()`
 * usa para recusar OPENING (`wager-transaction-enums.ts`) — uma segunda
 * lista hardcoded aqui poderia divergir se um kind novo for adicionado ao
 * domínio e esquecido aqui.
 */
const ALLOWED_KINDS = Array.from(EXTERNALLY_SUBMITTABLE_KINDS);

export class SubmitWagerTransactionRequestDto {
  @IsString()
  @IsNotEmpty()
  providerId!: string;

  @IsString()
  @IsNotEmpty()
  externalTransactionId!: string;

  @IsString()
  @IsNotEmpty()
  playerId!: string;

  @IsString()
  @IsNotEmpty()
  walletId!: string;

  @IsString()
  @IsNotEmpty()
  roundId!: string;

  @IsString()
  @IsNotEmpty()
  gameId!: string;

  @IsIn(ALLOWED_KINDS)
  kind!: string;

  @ValidateNested()
  @Type(() => MoneyRequestDto)
  money!: MoneyRequestDto;

  /** Obrigatório para REFUND/ROLLBACK, proibido para os demais — `WagerTransaction.create()` valida isso, não este DTO. */
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  referenceExternalTransactionId?: string;
}
