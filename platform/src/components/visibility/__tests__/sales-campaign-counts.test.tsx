/// <reference types="vitest/globals" />
/**
 * SCC (U9) — the rep-facing campaign counts use en-IN digit grouping: the group header's outlet count.
 * (The "N outlets in your team are not in a campaign" banner is gone — campaigns are additive, owner 2027-01-01.)
 */

import React from 'react';
import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import { SalesCampaignCard } from '../SalesCampaignCard';
import * as capture from '@/lib/visibility-campaign-capture';

const card = { id: 'c1', name: 'Summer Cooler', startMonth: '2027-01', endMonth: '2027-03', instructions: null, sampleImages: [] };

describe('SCC — sales campaign counts', () => {
  it('group header groups the outlet count; 1 stays singular', () => {
    const { unmount } = render(<SalesCampaignCard campaign={card} compact outletCount={12345} />);
    expect(screen.getByText(/January 2027 – March 2027 · 12,345 outlets/)).toBeInTheDocument();
    unmount();
    render(<SalesCampaignCard campaign={card} compact outletCount={1} />);
    expect(screen.getByText(/· 1 outlet$/)).toBeInTheDocument();
  });

  it('the not-in-campaign banner helper no longer exists; campaign grouping keys off campaign rows only', () => {
    expect('notInCampaignBanner' in capture).toBe(false);
    expect(capture.hasCampaignRows({ outlets: [{ campaign: null }] })).toBe(false);
    expect(capture.hasCampaignRows({ outlets: [{}] })).toBe(false);
    expect(capture.hasCampaignRows({ outlets: [{ campaign: null }, { campaign: card }] })).toBe(true);
    expect(capture.hasCampaignRows(null)).toBe(false);
  });
});
