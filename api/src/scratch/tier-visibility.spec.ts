/**
 * "Hide the tier from reps and outlets" (owner 2026-12-07) — pure rules.
 * Run: npx jest src/scratch/tier-visibility.spec.ts
 */
import { clubVariableErrors, hidesTierFor, refusalFor, scratchHideTierOn, TIER_NEUTRAL_REFUSALS } from './tier-visibility';

describe('tier visibility', () => {
  it('OFF unless the stored value is exactly true — every other tenant is a no-op', () => {
    for (const f of [undefined, null, {}, { scratchHideTier: false }, { scratchHideTier: 'true' }, { scratchHideTier: 1 }, [], 'x']) {
      expect(scratchHideTierOn(f)).toBe(false);
    }
    expect(scratchHideTierOn({ scratchHideTier: true })).toBe(true);
  });

  it('only the lowest rung (SALES_ISR) is hidden; SO and above, HO, Gifsy, MIS see tiers', () => {
    const on = { scratchHideTier: true };
    expect(hidesTierFor('SALES_ISR', on)).toBe(true);
    for (const role of ['SALES_SO', 'SALES_ASM', 'SALES_STATE_HEAD', 'SALES_HO', 'CLIENT_ADMIN', 'GIFSY_ADMIN', 'MIS_USER']) {
      expect(hidesTierFor(role, on)).toBe(false);
    }
    expect(hidesTierFor('SALES_ISR', {})).toBe(false);
  });

  it('tier-neutral refusals never name a club; OFF keeps the rule’s own words', () => {
    for (const m of Object.values(TIER_NEUTRAL_REFUSALS)) expect(m).not.toMatch(/club|tier|Classic|Privilege|Elite|Gold/i);
    expect(refusalFor('NOT_ENOUGH_CARDS', 'This outlet gets 2 Elite card(s)…', false)).toBe('This outlet gets 2 Elite card(s)…');
    expect(refusalFor('NOT_ENOUGH_CARDS', 'This outlet gets 2 Elite card(s)…', true)).toBe(
      "You don't have the right cards for this outlet's cases — ask your manager to allocate more.",
    );
  });

  it('setup: the club template variable is refused only while the tier is hidden', () => {
    const settings = { whatsapp: { link: { templateName: 't', bodyVars: ['outletName', 'club', 'link'] } }, sms: { link: { vars: { a: 'link', b: 'club' } } } };
    expect(clubVariableErrors(settings, false)).toEqual([]);
    const errs = clubVariableErrors(settings, true);
    expect(errs).toHaveLength(2);
    expect(errs[0]).toMatch(/WhatsApp "link" template: .*club \(tier\) variable/);
    expect(errs[1]).toMatch(/^SMS link template:/);
    expect(clubVariableErrors({ whatsapp: { link: { bodyVars: ['link'] } } }, true)).toEqual([]);
  });
});
