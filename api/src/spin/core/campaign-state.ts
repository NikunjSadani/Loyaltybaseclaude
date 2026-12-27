/**
 * Spin-the-Wheel — is a campaign open? (SPIN-WHEEL-MODULE-PLAN.md §7.4, §14.1). THE only place that compares dates.
 *
 *   stopped = closedAt is set OR (not DRAFT AND now >= endAt)      (the end instant itself IS stopped)
 *
 * A DRAFT was never live, so a passed end date does not stop it: Gifsy can move the dates and switch it on later. That is
 * safe only because no campaign ever RETURNS to DRAFT, which would revive forfeited wins. So `status` may be written only
 * with the `next` of `checkCampaignAction`, whose type excludes DRAFT.
 *
 * The stop beats everything else and is final. LIVE / PAUSED matter only while not stopped. Switching the client's wheel
 * off acts as a pause; the end date still applies. Nothing depends on a scheduled job.
 *
 * `now`: a WRITE must pass the clock read after its locks (`lockSpinRows(...).now`), never a time taken before them.
 */
import type { SpinCampaignStatus } from '@prisma/client';
import { refuse, type RuleCheck } from './rule-check';

/** The SpinCampaign columns that decide whether it is open. */
export interface SpinCampaignTimes {
  status: SpinCampaignStatus;
  startAt: Date | null;
  endAt: Date | null;
  closedAt: Date | null;
}

export type SpinCampaignState = 'STOPPED' | 'DRAFT' | 'MODULE_OFF' | 'PAUSED' | 'NOT_STARTED' | 'LIVE';

/** Outlet-facing wording for every state that refuses a request. */
export const SPIN_CAMPAIGN_STATE_MESSAGES: Record<Exclude<SpinCampaignState, 'LIVE'>, string> = {
  STOPPED: 'This campaign has closed.',
  DRAFT: 'This campaign is not open.',
  MODULE_OFF: 'This campaign is paused. Please try again later.',
  PAUSED: 'This campaign is paused. Please try again later.',
  NOT_STARTED: 'This campaign has not started yet.',
};

/** The columns that decide the stop. `status` is needed because a draft is never stopped by its end date. */
export type SpinStopTimes = Pick<SpinCampaignTimes, 'status' | 'endAt' | 'closedAt'>;

export function isCampaignStopped(c: SpinStopTimes, now: Date): boolean {
  return c.closedAt != null || (c.status !== 'DRAFT' && c.endAt != null && now.getTime() >= c.endAt.getTime());
}

/** Is there an end date, still in the future? Needed to switch on; the stop itself is `isCampaignStopped`. */
export function endIsAhead(c: Pick<SpinCampaignTimes, 'endAt'>, now: Date): boolean {
  return c.endAt != null && now.getTime() < c.endAt.getTime();
}

/** `wheelOn` = the client's `spinWheel` switch. Outlet writes and OTPs are allowed only when this is LIVE. */
export function effectiveCampaignState(c: SpinCampaignTimes, wheelOn: boolean, now: Date): SpinCampaignState {
  if (isCampaignStopped(c, now)) return 'STOPPED';
  if (c.status === 'DRAFT') return 'DRAFT';
  if (!wheelOn) return 'MODULE_OFF';
  if (c.status === 'PAUSED') return 'PAUSED';
  // Fail closed: only an explicit LIVE status with a start that has been reached is open.
  if (c.status !== 'LIVE' || c.startAt == null || now.getTime() < c.startAt.getTime()) return 'NOT_STARTED';
  return 'LIVE';
}

export type SpinCampaignAction = 'GO_LIVE' | 'PAUSE' | 'RESUME' | 'CLOSE';

/** Every status an action can lead to. Never DRAFT (see the top of this file). */
export type SpinCampaignNextStatus = Exclude<SpinCampaignStatus, 'DRAFT'>;

/**
 * May Gifsy do this now, and what status results? GO_LIVE and RESUME also need `switchOnGaps(...)` to be empty.
 * CLOSE stays available after the end date (it only stores the forfeits), but not twice.
 */
export function checkCampaignAction(
  action: SpinCampaignAction,
  c: SpinCampaignTimes,
  now: Date,
): RuleCheck<{ next: SpinCampaignNextStatus }> {
  if (action === 'CLOSE') {
    return c.closedAt != null ? refuse('This campaign is already closed.') : { ok: true, warnings: [], next: 'CLOSED' };
  }
  if (isCampaignStopped(c, now)) return refuse('This campaign has stopped. It cannot be switched on, paused or re-opened.');
  const from: Record<typeof action, SpinCampaignStatus> = { GO_LIVE: 'DRAFT', PAUSE: 'LIVE', RESUME: 'PAUSED' };
  if (c.status !== from[action]) {
    const why = {
      GO_LIVE: 'Only a draft campaign can be switched on.',
      PAUSE: 'Only a live campaign can be paused.',
      RESUME: 'Only a paused campaign can be resumed.',
    };
    return refuse(why[action]);
  }
  if (action === 'GO_LIVE' && !endIsAhead(c, now)) return refuse('Set an end date in the future before switching this campaign on.');
  return { ok: true, warnings: [], next: action === 'PAUSE' ? 'PAUSED' : 'LIVE' };
}
