/// <reference types="vitest/globals" />
/**
 * Owner 2026-11-27: achievement-only KPIs (KpiDef.achievementOnly — e.g. Bajaj 'BSC CASES') are never shown to partners,
 * so the offer form's "show progress on" dropdown hides them. An offer that ALREADY links one keeps it visible, labelled
 * "(achievement-only — change it)", so the admin can fix it. A tenant with none (Deoleo) sees the same dropdown as before.
 * Run: npx vitest run src/app/admin/offers/__tests__/offer-kpi-achievement-only.test.tsx
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';

vi.mock('@/lib/api-client', () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), del: vi.fn() } }));

import { api } from '@/lib/api-client';
import { getOfferKpis, type OfferKpiOption, type OfferTileAdmin } from '@/lib/offers';
import { OfferForm } from '../_components/offer-form';

const KPIS: OfferKpiOption[] = [
  { code: 'ADHO50', label: 'ADHO 50 ml', unit: 'cases' },
  { code: 'BSC CASES', label: 'BSC Cases', unit: 'cases', achievementOnly: true },
];

const BASE_TILE = {
  group: 'TARGET_REWARD', valueType: 'POINTS', valueNumber: 100, valueText: null, unitLabel: null, product: null,
  label: 'Diwali offer', details: null, validFrom: '2026-11-01', validTo: '2026-11-30', sortOrder: 0, isActive: false,
  programNames: [], outletTypeCodes: [], zones: [], states: [],
};
function renderForm(tile: Partial<OfferTileAdmin> | null) {
  render(
    <OfferForm open tile={(tile ? { ...BASE_TILE, ...tile } : null) as never} month="2026-11"
      segmentOptions={{ programNames: [], zones: [], states: [] }}
      outletTypes={[] as never}
      kpis={KPIS} onClose={vi.fn()} onSaved={vi.fn()} />,
  );
}
const optionTexts = async () =>
  within(await screen.findByLabelText(/Show this outlet.s progress on/)).getAllByRole('option').map((o) => o.textContent);

describe('getOfferKpis — achievement-only flag', () => {
  beforeEach(() => vi.mocked(api.get).mockReset());
  it('carries achievementOnly: true only for flagged KPIs (others byte-identical to before)', async () => {
    vi.mocked(api.get).mockResolvedValue({
      success: true,
      data: [
        { code: 'ADHO50', label: 'ADHO 50 ml', unit: 'cases', enabled: true },
        { code: 'OFF', label: 'Off', unit: '', enabled: true, achievementOnly: false },
        { code: 'BSC CASES', label: 'BSC Cases', unit: 'cases', enabled: true, achievementOnly: true },
      ],
    } as never);
    expect(await getOfferKpis()).toEqual([
      { code: 'ADHO50', label: 'ADHO 50 ml', unit: 'cases' },
      { code: 'OFF', label: 'Off', unit: '' },
      { code: 'BSC CASES', label: 'BSC Cases', unit: 'cases', achievementOnly: true },
    ]);
  });
});

describe('offer form — achievement-only KPIs hidden from the dropdown', () => {
  it('a new offer never offers an achievement-only KPI', async () => {
    renderForm(null);
    expect(await optionTexts()).toEqual(['None', 'ADHO 50 ml']);
  });

  it('an existing offer linked to one keeps it, labelled so the admin changes it', async () => {
    renderForm({ id: 't1', kpiCode: 'BSC CASES' });
    expect(await optionTexts()).toEqual(['None', 'ADHO 50 ml', 'BSC Cases (achievement-only — change it)']);
    expect(screen.getByLabelText(/Show this outlet.s progress on/)).toHaveValue('BSC CASES');
  });

  it('an existing offer linked to a normal KPI → the same list as a new offer', async () => {
    renderForm({ id: 't1', kpiCode: 'ADHO50' });
    expect(await optionTexts()).toEqual(['None', 'ADHO 50 ml']);
  });
});
