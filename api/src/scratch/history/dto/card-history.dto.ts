import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { CARD_STAGES, type CardStage } from '../card-history.rules';

/** GET /scratch/campaigns/:campaignId/card-history — search + filters + keyset paging (by card number). */
export class CardHistoryQueryDto {
  /**
   * Card number, a person's name / employee code (anyone the card was given to, passed through, was held by or was
   * redeemed by — like the old screen's "card number or user" search), or an outlet ID / outlet name / redemption ref.
   */
  @IsOptional() @IsString() @MaxLength(60) q?: string;
  @IsOptional() @IsString() @MaxLength(64) clubId?: string;
  @IsOptional() @IsIn(CARD_STAGES as unknown as string[]) stage?: CardStage;
  /** The last card number of the previous page. */
  @IsOptional() @IsString() @MaxLength(40) @Matches(/^[A-Za-z0-9-]+$/, { message: 'cursor must be a card number.' }) cursor?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
}

export const CARD_ACTION_TYPES = [
  'CREATED',
  'ALLOCATED',
  'RETRIEVED',
  'REDEEMED',
  'SCRATCHED',
  'APPROVED',
  'REJECTED',
  'PAYMENT_FILE',
  'PAID',
  'PAYMENT_FAILED',
  'PAYMENT_RETURNED',
  'PAYMENT_CORRECTED',
  /** Gifsy deleted / edited the redemption (redemptions-admin, owner 2026-12-15). */
  'REDEMPTION_DELETED',
  'REDEMPTION_EDITED',
] as const;
export type CardActionType = (typeof CARD_ACTION_TYPES)[number];

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** GET /scratch/campaigns/:campaignId/card-history/actions — the All-actions feed (newest first, keyset paging). */
export class CardActionsQueryDto {
  @IsOptional() @IsIn(CARD_ACTION_TYPES as unknown as string[]) type?: CardActionType;
  /** A person's name / employee code: the sales people the action touched, or who performed it. */
  @IsOptional() @IsString() @MaxLength(60) person?: string;
  /** Card number (contains, any case). */
  @IsOptional() @IsString() @MaxLength(40) card?: string;
  @IsOptional() @IsString() @MaxLength(64) clubId?: string;
  @IsOptional() @Matches(DATE, { message: 'from must be YYYY-MM-DD.' }) from?: string;
  @IsOptional() @Matches(DATE, { message: 'to must be YYYY-MM-DD.' }) to?: string;
  @IsOptional() @IsString() @MaxLength(300) cursor?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
}
