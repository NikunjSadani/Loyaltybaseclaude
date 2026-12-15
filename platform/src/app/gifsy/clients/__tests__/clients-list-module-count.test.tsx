/// <reference types="vitest/globals" />
/**
 * Gifsy clients list — the "x/5" modules column counts EXACTLY the five module keys the console overview counts
 * (api gifsy.service.ts MODULE_FEATURE_KEYS). Other flags in the list response (scratchCards, added for the scratch
 * client picker) must never change it.
 * Run: npx vitest run src/app/gifsy/clients/__tests__/clients-list-module-count.test.tsx
 */
import React, { act } from 'react';
import { render, screen } from '@testing-library/react';
import { vi, describe, it, expect, afterEach } from 'vitest';

vi.mock('@/lib/auth-client', () => ({ getToken: () => null }));

import GifsyClientsPage from '../page';

const ALL_FIVE = { visibilityInvoiceModule: true, kycApprovalFlow: true, walletModule: true, salesTeamApp: true, referralModule: true };
const CLIENTS = [
  { slug: 'full', internalName: 'Full Co', status: 'ACTIVE', onboardedAt: null, features: { ...ALL_FIVE, scratchCards: true } },
  { slug: 'two', internalName: 'Two Co', status: 'ACTIVE', onboardedAt: null, features: { kycApprovalFlow: true, walletModule: true, scratchCards: true } },
  { slug: 'none', internalName: 'None Co', status: 'ACTIVE', onboardedAt: null, features: { scratchCards: true } },
];

afterEach(() => { vi.unstubAllGlobals(); });

describe('Gifsy clients list — modules count', () => {
  it('scratch cards on does not change the x/5 module count', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ ok: true, json: async () => ({ success: true, data: { clients: CLIENTS } }) })));
    await act(async () => { render(<GifsyClientsPage />); });
    const rowFor = (name: string) => (screen.getAllByText(name)[0].closest('tr') as HTMLElement).textContent ?? '';
    expect(rowFor('Full Co')).toContain('5/5');
    expect(rowFor('Full Co')).not.toContain('6/5');
    expect(rowFor('Two Co')).toContain('2/5');
    expect(rowFor('None Co')).toContain('0/5');
  });
});
