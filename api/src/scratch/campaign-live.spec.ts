import { campaignLiveState, isCampaignLive, scratchFlagsOf, CAMPAIGN_LIVE_MESSAGES } from './campaign-live';

const HOUR = 3_600_000;
const now = new Date();
const live = { redemptionOn: true, startsAt: new Date(now.getTime() - 24 * HOUR), endsAt: new Date(now.getTime() + 24 * HOUR) };
const on = { scratchCards: true };

describe('scratchFlagsOf — only an explicit boolean true counts', () => {
  it('reads both flags strictly', () => {
    expect(scratchFlagsOf({ scratchCards: true, scratchOnly: true })).toEqual({ scratchCards: true, scratchOnly: true });
    expect(scratchFlagsOf({ scratchCards: 'true', scratchOnly: 1 })).toEqual({ scratchCards: false, scratchOnly: false });
    expect(scratchFlagsOf(null)).toEqual({ scratchCards: false, scratchOnly: false });
    expect(scratchFlagsOf(undefined)).toEqual({ scratchCards: false, scratchOnly: false });
    expect(scratchFlagsOf([true])).toEqual({ scratchCards: false, scratchOnly: false });
  });
});

describe('isCampaignLive (§4.4) = tenant flag && switch && startsAt ≤ now ≤ endsAt', () => {
  it('live when all four hold', () => {
    expect(isCampaignLive(live, on, now)).toBe(true);
    expect(campaignLiveState(live, on, now)).toBe('LIVE');
  });
  it('tenant module off ⇒ not live (owner: links stop when the module is switched off)', () => {
    expect(isCampaignLive(live, { scratchCards: false }, now)).toBe(false);
    expect(isCampaignLive(live, {}, now)).toBe(false);
    expect(isCampaignLive(live, null, now)).toBe(false);
    expect(campaignLiveState(live, {}, now)).toBe('MODULE_OFF');
  });
  it('switch off ⇒ not live', () => {
    expect(campaignLiveState({ ...live, redemptionOn: false }, on, now)).toBe('SWITCHED_OFF');
  });
  it('before start / after end ⇒ not live; both bounds inclusive', () => {
    expect(campaignLiveState({ ...live, startsAt: new Date(now.getTime() + 1) }, on, now)).toBe('NOT_STARTED');
    expect(campaignLiveState({ ...live, endsAt: new Date(now.getTime() - 1) }, on, now)).toBe('ENDED');
    expect(isCampaignLive({ ...live, startsAt: now, endsAt: now }, on, now)).toBe(true);
  });
  it('every non-live state has a human message', () => {
    for (const k of ['MODULE_OFF', 'SWITCHED_OFF', 'NOT_STARTED', 'ENDED'] as const) {
      expect(CAMPAIGN_LIVE_MESSAGES[k].length).toBeGreaterThan(10);
    }
  });
  it('defaults now to the current time', () => {
    expect(isCampaignLive(live, on)).toBe(true);
  });
});
