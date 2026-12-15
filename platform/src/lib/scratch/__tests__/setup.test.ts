// @vitest-environment node
/// <reference types="vitest/globals" />
import { describe, it, expect, vi, afterEach } from 'vitest';
import { SCRATCH_TEMPLATE_TOKENS, istDateOf, problemsOf, scratchSetupApi } from '../setup';

function reply(status: number, body: unknown) {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  return vi.fn(async (_url: string, _init?: RequestInit) => ({ ok: status < 400, status, json: async () => body }) as unknown as Response);
}

afterEach(() => vi.unstubAllGlobals());

describe('lib/scratch/setup', () => {
  it('problemsOf returns every listed reason, else the message', () => {
    expect(problemsOf({ ok: false, message: 'x', details: { problems: ['a', 'b'] } })).toEqual(['a', 'b']);
    expect(problemsOf({ ok: false, message: 'only' })).toEqual(['only']);
    expect(problemsOf({ ok: true, data: 1 })).toEqual([]);
  });

  it('template variable list matches the API (api/src/scratch/scratch.types.ts) — incl. amountNumber, totalAmount kept', () => {
    expect([...SCRATCH_TEMPLATE_TOKENS]).toEqual([
      'outletName',
      'outletCode',
      'campaignName',
      'productLabel',
      'club',
      'cardCount',
      'ref',
      'endDate',
      'totalAmount',
      'amountNumber',
      'link',
    ]);
  });

  it('istDateOf gives the IST calendar day', () => {
    expect(istDateOf('2026-11-30T18:30:00.000Z')).toBe('2026-12-01');
    expect(istDateOf('2026-12-31T18:29:59.999Z')).toBe('2026-12-31');
  });

  it('switch posts {on} to the campaign switch route and keeps the refusal details', async () => {
    const f = reply(422, { success: false, error: 'Campaign not switched on.', details: { problems: ['OTP template is not set.'] } });
    vi.stubGlobal('fetch', f);
    const r = await scratchSetupApi.switchCampaign('c 1', true);
    expect(f).toHaveBeenCalledWith('/api/scratch/setup/campaigns/c%201/switch', expect.objectContaining({ method: 'POST', body: JSON.stringify({ on: true }) }));
    expect(problemsOf(r)).toEqual(['OTP template is not set.']);
  });

  it('club / band routes', async () => {
    const f = reply(200, { success: true, data: { club: {}, warnings: [] } });
    vi.stubGlobal('fetch', f);
    await scratchSetupApi.updateClub('k1', { capPerOutlet: 2 });
    await scratchSetupApi.addBand('k1', { minCases: 20, cards: 2 });
    await scratchSetupApi.deleteBand('b1');
    expect(f.mock.calls.map((c) => [c[0], (c[1] as RequestInit).method])).toEqual([
      ['/api/scratch/setup/clubs/k1', 'PATCH'],
      ['/api/scratch/setup/clubs/k1/bands', 'POST'],
      ['/api/scratch/setup/bands/b1', 'DELETE'],
    ]);
  });
});
