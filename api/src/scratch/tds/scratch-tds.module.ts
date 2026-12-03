import { Module } from '@nestjs/common';

/**
 * Scratch cards — 194R recording into the off-portal register (1b, WP-B5b, SCRATCH-CARD-MODULE-DESIGN.md §6A).
 * No routes of its own: the recorder (`off-portal-recorder.service.ts`) is bound as the payout-import hook in
 * `ScratchPayoutsModule` (`{ provide: ScratchPayoutHook, useClass: ScratchOffPortalRecorder }`), and the read-time
 * per-card status (`scratch-tds-status.ts`) is used by the payments overview and the history report.
 */
@Module({})
export class ScratchTdsModule {}
