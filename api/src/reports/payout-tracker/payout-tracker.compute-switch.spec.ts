// Which payout report the Compute page downloads (owner 2026-12-02). Run: npx jest payout-tracker.compute-switch
import { payoutReportFormat, tenantHasTrackerFormat } from './payout-tracker.compute-switch';

const prismaWith = (settingValue: unknown) => ({
  programSetting: { findUnique: jest.fn().mockResolvedValue(settingValue === undefined ? null : { settingValue }) },
});

describe('payout report format switch', () => {
  it('a payoutTracker row (enabled OR paused, even with a bad recipient list) ⇒ the client format for a MONTH run', async () => {
    for (const v of [{ enabled: true, recipients: ['a@b.co'] }, { enabled: false }, { enabled: true, recipients: ['not-an-email'] }]) {
      const p = prismaWith(v);
      await expect(payoutReportFormat(p as never, 'bajaj', '2026-11')).resolves.toBe('CLIENT_TRACKER');
      expect(p.programSetting.findUnique).toHaveBeenCalledWith({
        where: { clientId_settingKey: { clientId: 'bajaj', settingKey: 'payoutTracker' } },
        select: { settingValue: true },
      });
    }
  });
  it('no row / a non-object value ⇒ standard (Deoleo has no row); a quarter run is always standard (no query)', async () => {
    for (const v of [undefined, null, 'x', [1]]) await expect(tenantHasTrackerFormat(prismaWith(v) as never, 'deoleo')).resolves.toBe(false);
    const p = prismaWith({ enabled: true });
    await expect(payoutReportFormat(p as never, 'bajaj', '2026-Q3')).resolves.toBe('STANDARD');
    expect(p.programSetting.findUnique).not.toHaveBeenCalled();
  });
});
