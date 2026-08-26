import { Type } from 'class-transformer';
import { IsNotEmpty, IsString, ValidateNested } from 'class-validator';
import { MoneyRequestDto } from '../../common/dto/money-request.dto';

export class OpenWalletRequestDto {
  @IsString()
  @IsNotEmpty()
  playerId!: string;

  @ValidateNested()
  @Type(() => MoneyRequestDto)
  initialBalance!: MoneyRequestDto;
}
