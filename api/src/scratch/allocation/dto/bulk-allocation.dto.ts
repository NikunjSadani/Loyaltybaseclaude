import { IsOptional, IsString, Matches, MaxLength } from 'class-validator';

const AGAIN = 'Preview the file again before confirming it.';

/** POST /v1/scratch/campaigns/:campaignId/bulk-allocations/confirm (JSON — the preview holds the file's rows). */
export class ScratchBulkAllocationConfirmDto {
  @IsString({ message: AGAIN })
  @Matches(/^[0-9a-f]{64}$/, { message: AGAIN })
  fileSha256!: string;

  @IsString({ message: AGAIN })
  @MaxLength(64)
  @Matches(/^[A-Za-z0-9_-]+$/, { message: AGAIN })
  previewId!: string;

  /** Only to allocate the SAME file AGAIN on purpose: the token the preview issued with its "already allocated" warning. */
  @IsOptional()
  @IsString({ message: AGAIN })
  @MaxLength(64)
  @Matches(/^g\d+\.[0-9a-f]{16}$/, { message: AGAIN })
  acceptRepeatToken?: string;
}
