/**
 * Where each "not ready to switch on" line is fixed. The API sends plain sentences without codes
 * (api/src/spin/core/switch-on.ts), so they are matched by their wording. A line that is not recognised is still shown,
 * with a link to the campaign page: a gap is never hidden.
 */
import { nameKey } from './convert';
import { paths, type Tier } from './setup-api';

export interface Fix {
  /** Null = nothing on these screens can fix it. */
  href: string | null;
  label: string;
}

export function fixFor(gap: string, campaignId: string, tiers: readonly Pick<Tier, 'id' | 'name'>[]): Fix {
  const campaign = paths.campaign(campaignId);
  const tiersPage = paths.tiers(campaignId);
  if (/IP address/i.test(gap)) return { href: null, label: 'Only the technical team can fix this' };
  if (/outlet list is empty/i.test(gap)) return { href: paths.add(campaignId), label: 'Add outlets' };
  if (/at least one tier/i.test(gap)) return { href: `${tiersPage}#add-tier`, label: 'Add a tier' };

  // The longest name wins, so tier "Gold" is not taken for tier "Gold Plus". Quotes are part of the match.
  const tier = tiers.filter((t) => gap.includes(`ier "${t.name}"`)).sort((a, b) => b.name.length - a.name.length)[0];
  if (tier) {
    const zone = /, zone "(.*)"\.$/.exec(gap)?.[1];
    if (zone) {
      const query = new URLSearchParams({ tier: tier.id, zone }).toString();
      return { href: `${tiersPage}?${query}#add-zone-${tier.id}`, label: `Set it for ${tier.name}, ${zone}` };
    }
    if (/(caps|winner limits) add up/i.test(gap)) return { href: `${tiersPage}#tier-${tier.id}`, label: `Change winner limits or stock of ${tier.name}` };
    return { href: `${tiersPage}#gifts-${tier.id}`, label: `Go to the gifts of ${tier.name}` };
  }

  // After the tiers: a tier may be called "Start date".
  if (/terms and conditions/i.test(gap)) return { href: `${campaign}#terms`, label: 'Add the terms' };
  if (/message template/i.test(gap)) return { href: `${campaign}#messages`, label: 'Add the template' };
  if (/start date|end date|end must be/i.test(gap)) return { href: `${campaign}#dates`, label: 'Set the dates' };
  return { href: campaign, label: 'Open the campaign' };
}

/** The chance and cap that apply to an outlet of this tier and zone. */
export function ruleFor(tiers: readonly Tier[], tierId: string, zoneName: string) {
  return tiers.find((t) => t.id === tierId)?.rules.find((r) => nameKey(r.zoneName) === nameKey(zoneName));
}
