/// <reference types="vitest/globals" />
/**
 * SCC (U9) — the rep-facing campaign counts use en-IN digit grouping: the group header's outlet count and the
 * "N outlets in your team are not in a campaign" banner.
 */

import React from 'react';
import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import { SalesCampaignCard } from '../SalesCampaignCard';
import { notInCampaignBanner } from '@/lib/visibility-campaign-capture';

const card = { id: 'c1', name: 'Summer Cooler', startMonth: '2027-01', endMonth: '2027-03', instructions: null, sampleImages: [] };

describe('SCC — sales campaign counts', () => {
  it('group header groups the outlet count; 1 stays singular', () => {
    const { unmount } = render(<SalesCampaignCard campaign={card} compact outletCount={12345} />);
    expect(screen.getByText(/January 2027 – March 2027 · 12,345 outlets/)).toBeInTheDocument();
    unmount();
    render(<SalesCampaignCard campaign={card} compact outletCount={1} />);
    expect(screen.getByText(/· 1 outlet$/)).toBeInTheDocument();
  });

  it('not-in-campaign banner groups the count', () => {
    expect(notInCampaignBanner(1)).toBe('1 outlet in your team is not in a campaign this month.');
    expect(notInCampaignBanner(12)).toBe('12 outlets in your team are not in a campaign this month.');
    expect(notInCampaignBanner(123456)).toBe('1,23,456 outlets in your team are not in a campaign this month.');
  });
});
