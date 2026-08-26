import { Type } from 'class-transformer';
import { IsNotEmpty, IsString, ValidateNested } from 'class-validator';

/**
 * Validação aqui é deliberadamente rasa (tipo + presença) — o formato real
 * de `amount`/`currency` (2 casas decimais, ISO-4217, não-negativo) já é
 * validado por `Money.from()` no controller. Duplicar essa regex aqui só
 * criaria duas fontes de verdade que podem divergir; erros de `Money.from()`
 * chegam como `DomainValidationError` e viram 400 via `DomainErrorFilter`,
 * então a distinção HTTP não se perde.
 */
export class MoneyRequestDto {
  @IsString()
  @IsNotEmpty()
  amount!: string;

  @IsString()
  @IsNotEmpty()
  currency!: string;
}

export class OpenWalletRequestDto {
  @IsString()
  @IsNotEmpty()
  playerId!: string;

  @ValidateNested()
  @Type(() => MoneyRequestDto)
  initialBalance!: MoneyRequestDto;
}
