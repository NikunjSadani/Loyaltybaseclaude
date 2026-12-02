/**
 * Which payout report the Points-engine Compute page offers for a tenant (owner decision 2026-12-02).
 *
 * A tenant with a payout-tracker config row (ProgramSetting `payoutTracker` — today: Bajaj) gets its OWN format: the
 * exact workbook the daily tracker email attaches (payout-tracker.generate), for the chosen month. Every other tenant
 * keeps the engine's standard payout report, unchanged.
 *
 * Switch = the ROW EXISTS with an object value — NOT `enabled: true`: pausing the daily email (enabled:false) or a bad
 * recipient list must never silently change which file the client is paid from. No row ⇒ standard (Deoleo has none).
 * The client format is MONTHLY only (the tracker is a month report); a quarter run keeps the standard payout report.
 */
import type { PrismaService } from '../../prisma/prisma.service';
import { parseQuarter } from '../../points-engine/points-engine.quarter';
import { PAYOUT_TRACKER_SETTING_KEY } from './payout-tracker.config';

export type PayoutReportFormat = 'CLIENT_TRACKER' | 'STANDARD';

export async function tenantHasTrackerFormat(prisma: Pick<PrismaService, 'programSetting'>, clientId: string): Promise<boolean> {
  const row = await prisma.programSetting.findUnique({
    where: { clientId_settingKey: { clientId, settingKey: PAYOUT_TRACKER_SETTING_KEY } },
    select: { settingValue: true },
  });
  const v = row?.settingValue;
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** The payout report format for (tenant, period): the client's own for a tracker tenant's MONTH run; else standard. */
export async function payoutReportFormat(prisma: Pick<PrismaService, 'programSetting'>, clientId: string, period: string): Promise<PayoutReportFormat> {
  if (parseQuarter(period)) return 'STANDARD';
  return (await tenantHasTrackerFormat(prisma, clientId)) ? 'CLIENT_TRACKER' : 'STANDARD';
}
