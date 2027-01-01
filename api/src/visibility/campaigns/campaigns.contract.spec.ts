/**
 * Visibility campaigns shared contract — pure helpers + copy (VISIBILITY-CAMPAIGNS-DESIGN.md, Phase 1).
 * Run: npx jest src/visibility/campaigns/campaigns.contract.spec.ts
 */
import {
  AUDIT_REVIEW_STATE_LABEL,
  CAMPAIGN_EVENT_ACTIONS,
  CAMPAIGN_EVENT_LABEL,
  CAMPAIGN_STATUS_LABEL,
  CLASH_LIST_LIMIT,
  OUTLET_PREVIEW_ADDABLE,
  OUTLET_PREVIEW_STATUSES,
  OUTLET_PREVIEW_STATUS_LABEL,
  auditReviewStateOf,
  campaignClashMessage,
  campaignDateEditClashMessage,
  currentIstMonth,
  deriveCampaignStatus,
  formatCampaignMonthRange,
  isCampaignMonth,
  isCampaignsOn,
  monthInRange,
  monthOfWindowKey,
  monthRangesOverlap,
  shiftCampaignMonth,
  STANDING_CAMPAIGN_FILTER,
  STANDING_CAMPAIGN_LABEL,
  CAMPAIGN_STREAM_NEEDS_OUTLET_MESSAGE,
  GIFSY_VIEW_ONLY_MESSAGE,
  campaignOnlyOutletMessage,
  outletNotInCampaignMessage,
} from './campaigns.contract';

describe('campaigns.contract', () => {
  it('isCampaignsOn is strict === true', () => {
    expect(isCampaignsOn({ campaigns: true })).toBe(true);
    for (const v of [false, undefined, 'true', 1, null]) expect(isCampaignsOn({ campaigns: v as never })).toBe(false);
    expect(isCampaignsOn(null)).toBe(false);
    expect(isCampaignsOn(undefined)).toBe(false);
    expect(isCampaignsOn({} as never)).toBe(false);
  });

  it('currentIstMonth uses the IST month (00:00–05:30 IST on the 1st is already the new month)', () => {
    // 2027-01-31T19:00Z = 2027-02-01 00:30 IST
    expect(currentIstMonth(new Date('2027-01-31T19:00:00Z'))).toBe('2027-02');
    // 2027-01-31T18:00Z = 2027-01-31 23:30 IST
    expect(currentIstMonth(new Date('2027-01-31T18:00:00Z'))).toBe('2027-01');
    // Default = now (relative, never a hard-coded date)
    expect(isCampaignMonth(currentIstMonth())).toBe(true);
  });

  it('month helpers', () => {
    expect(isCampaignMonth('2027-01')).toBe(true);
    for (const v of ['2027-13', '2027-1', '27-01', 202701, null]) expect(isCampaignMonth(v)).toBe(false);
    expect(shiftCampaignMonth('2027-01', -1)).toBe('2026-12');
    expect(shiftCampaignMonth('2026-12', 1)).toBe('2027-01');
    expect(monthOfWindowKey('2027-03-P1')).toBe('2027-03');
    expect(monthRangesOverlap('2027-01', '2027-03', '2027-03', '2027-05')).toBe(true);
    expect(monthRangesOverlap('2027-01', '2027-02', '2027-03', '2027-05')).toBe(false);
    expect(monthRangesOverlap('2027-04', '2027-04', '2027-01', '2027-12')).toBe(true);
    expect(monthInRange('2027-02', '2027-01', '2027-02')).toBe(true);
    expect(monthInRange('2027-03', '2027-01', '2027-02')).toBe(false);
  });

  it('deriveCampaignStatus: archived wins, then whole months with an inclusive end', () => {
    const c = { startMonth: '2027-02', endMonth: '2027-04', archivedAt: null };
    expect(deriveCampaignStatus(c, '2027-01')).toBe('SCHEDULED');
    expect(deriveCampaignStatus(c, '2027-02')).toBe('LIVE');
    expect(deriveCampaignStatus(c, '2027-04')).toBe('LIVE');
    expect(deriveCampaignStatus(c, '2027-05')).toBe('ENDED');
    expect(deriveCampaignStatus({ ...c, archivedAt: new Date() }, '2027-03')).toBe('ARCHIVED');
    expect(CAMPAIGN_STATUS_LABEL).toEqual({ SCHEDULED: 'Scheduled', LIVE: 'Live', ENDED: 'Ended', ARCHIVED: 'Archived' });
  });

  it('additive model (owner 2027-01-01): the standing label + filter value', () => {
    expect(STANDING_CAMPAIGN_LABEL).toBe('Standing');
    expect(STANDING_CAMPAIGN_FILTER).toBe('STANDING');
  });

  it('two capture streams + Gifsy view-only (owner 2027-01-01): the exact words', () => {
    expect(outletNotInCampaignMessage('Diwali endcaps')).toBe('This outlet is not in the campaign "Diwali endcaps" this month.');
    expect(campaignOnlyOutletMessage('Diwali endcaps')).toBe(
      'This outlet has no standing visibility capture — it is only in the campaign "Diwali endcaps" this month. Capture it under that campaign.',
    );
    expect(CAMPAIGN_STREAM_NEEDS_OUTLET_MESSAGE).toBe('Choose the outlet to load this campaign’s photo form.');
    expect(GIFSY_VIEW_ONLY_MESSAGE).toBe(
      'This client reviews its own visibility photos (Visibility Auditor and head office). Gifsy can view these captures but cannot approve, reject or review photos.',
    );
  });

  it('clash message names the outlet, the other campaign and both month ranges', () => {
    expect(
      campaignClashMessage({
        outletCode: 'D123',
        otherCampaignName: 'Summer shelf',
        otherFromMonth: '2027-01',
        otherToMonth: '2027-03',
        fromMonth: '2027-03',
        toMonth: '2027-03',
      }),
    ).toBe(
      'Outlet D123 is already in the campaign "Summer shelf" for January 2027 – March 2027, which overlaps March 2027. ' +
        'An outlet can be in only one live campaign at a time.',
    );
    expect(formatCampaignMonthRange('2027-01', '2027-01')).toBe('January 2027');
  });

  it('date-edit clash summary gives the total and says the first 20 are listed only when there are more', () => {
    expect(campaignDateEditClashMessage(1)).toBe('This change would put 1 outlet in two live campaigns at once. Nothing was changed.');
    expect(campaignDateEditClashMessage(CLASH_LIST_LIMIT)).not.toContain('first');
    expect(campaignDateEditClashMessage(57)).toBe(
      'This change would put 57 outlets in two live campaigns at once. Nothing was changed. The first 20 are listed.',
    );
  });

  it('audit review state: On hold = SUBMITTED + holdAt (not a status)', () => {
    expect(auditReviewStateOf({ status: 'SUBMITTED', holdAt: null })).toBe('PENDING');
    expect(auditReviewStateOf({ status: 'SUBMITTED', holdAt: new Date() })).toBe('ON_HOLD');
    expect(auditReviewStateOf({ status: 'APPROVED', holdAt: null })).toBe('APPROVED');
    expect(auditReviewStateOf({ status: 'REJECTED', holdAt: null })).toBe('REJECTED');
    expect(auditReviewStateOf({ status: 'CHANGES_REQUESTED', holdAt: null })).toBe('CHANGES_REQUESTED');
    expect(AUDIT_REVIEW_STATE_LABEL.ON_HOLD).toBe('On hold');
  });

  it('every preview status and event action has a label; only Will add + the warning row are addable', () => {
    for (const s of OUTLET_PREVIEW_STATUSES) expect(OUTLET_PREVIEW_STATUS_LABEL[s]).toBeTruthy();
    for (const a of CAMPAIGN_EVENT_ACTIONS) expect(CAMPAIGN_EVENT_LABEL[a]).toBeTruthy();
    expect([...OUTLET_PREVIEW_ADDABLE].sort()).toEqual(['NOT_CAPTURABLE_WARN', 'WILL_ADD']);
  });
});
