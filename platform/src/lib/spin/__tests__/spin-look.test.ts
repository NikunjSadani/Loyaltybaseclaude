import type { CampaignView } from '../spin-api';

vi.mock('next/font/google', () => ({ Poppins: () => ({ variable: 'font-spin' }) }));

import { GOLD_TIER_PALETTE, PLATINUM_TIER_PALETTE } from '@/components/spin';
import { brandOf, spinImageUrl, tierLookOf } from '../spin-look';

it('makes an address only from a public wheel image key', () => {
  expect(spinImageUrl('spin-public/a/b/2026-01/x-logo.png')).toBe('/api/public/spin/images/spin-public/a/b/2026-01/x-logo.png');
  for (const bad of [null, '', 'spin-private/a/pan.png', 'spin-public/../x', 'spin-public//x', 'spin-public/a b', 'https://x.test/a.png']) {
    expect(spinImageUrl(bad)).toBeNull();
  }
});

it('reads known colour names whatever their capitals, and ignores the rest', () => {
  const look = { logoKey: null, backgroundKey: null, labels: {}, colours: { PRIMARY: '#ffee00', accent: 'red', other: '#123456' } };
  const { colors } = brandOf({ name: 'x', look } as unknown as CampaignView);
  expect(colors).toMatchObject({ primary: '#ffee00', onPrimary: '#1a1a1a' });
  expect(colors).not.toHaveProperty('accent');
  expect(colors).not.toHaveProperty('other');
});

it('gives every tier a look', () => {
  expect(tierLookOf('Gold', {}).palette).toBe(GOLD_TIER_PALETTE);
  expect(tierLookOf('Platinum', null).palette).toBe(PLATINUM_TIER_PALETTE);
  expect(tierLookOf('Silver', { main: '#808080' }).palette).toMatchObject({ prizeFill: '#808080', winWord: '#acacac', accentText: '#5a5a5a' });
});
