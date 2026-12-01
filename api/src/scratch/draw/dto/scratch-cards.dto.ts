import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsNumber, IsOptional, IsString, MaxLength, MinLength, ValidateNested } from 'class-validator';
import { CANCEL_REASON_MIN, MAX_LINES_PER_BATCH } from '../cards.rules';

/** Shapes only — whole rupees, count range and duplicates are checked by cards.rules with human wording (every problem listed). */
export class ScratchCardLineDto {
  @IsString() @MinLength(1) @MaxLength(64)
  clubId!: string;

  @IsNumber({}, { message: 'Denomination must be a number of rupees.' })
  amountRupees!: number;

  @IsNumber({}, { message: 'Number of cards must be a number.' })
  count!: number;
}

export class CreateScratchCardsDto {
  @IsArray() @ArrayMinSize(1, { message: 'Add at least one line.' }) @ArrayMaxSize(MAX_LINES_PER_BATCH)
  @ValidateNested({ each: true }) @Type(() => ScratchCardLineDto)
  lines!: ScratchCardLineDto[];

  @IsOptional() @IsString() @MaxLength(500)
  note?: string;
}

export class CancelScratchBatchDto {
  @IsString() @MinLength(CANCEL_REASON_MIN, { message: `Give a reason (at least ${CANCEL_REASON_MIN} characters).` }) @MaxLength(500)
  reason!: string;
}
