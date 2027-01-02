import { SpinMessageKind, SpinMessageStatus } from '@prisma/client';
import { Type } from 'class-transformer';
import { Equals, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { AsSent, IfSent } from '../../setup/dto/spin-setup.dto';
import { HISTORY_GROUPS, type HistoryGroup } from '../history-words';

class PageDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100_000) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) pageSize?: number;
}

export class SpinMessageListQueryDto extends PageDto {
  @IsOptional() @IsIn(Object.values(SpinMessageStatus)) status?: SpinMessageStatus;
  /** Sent, but the provider reports that it did not arrive. */
  @IsOptional() @IsIn(['FAILED']) delivery?: 'FAILED';
  /** Sending was started. With status QUEUED: false = still waiting, true = the result is not known. */
  @IsOptional() @IsIn(['true', 'false']) tried?: 'true' | 'false';
  @IsOptional() @IsIn(Object.values(SpinMessageKind)) kind?: SpinMessageKind;
  @IsOptional() @IsString() @MaxLength(64) winId?: string;
}

export class SpinResendDto {
  /** Needed when an earlier try ended without an answer, so the outlet may already have the message. */
  @IfSent() @AsSent() @Equals(true) confirm?: true;
}

export class SpinHistoryQueryDto extends PageDto {
  @IsOptional() @IsString() @MaxLength(64) entryId?: string;
  @IsOptional() @IsString() @MaxLength(64) winId?: string;
  @IsOptional() @IsIn([...HISTORY_GROUPS]) group?: HistoryGroup;
}
