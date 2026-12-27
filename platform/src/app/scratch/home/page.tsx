'use client';

/**
 * /scratch/home — the tile Home: the landing for EVERY role (owner 2026-12-07 "best of both worlds": the old app's
 * simple tile menu — a field rep saw one big Redeem tile — with the portal's numbers one tap away under Summary).
 *
 * Tiles: one per screen the signed-in user can actually open — the SAME role gate + /scratch/me `nav` filtering as
 * the menu (scratch-nav.ts scratchHomeTiles), so a tile never appears for a screen the user can't open. If /me failed
 * the role menu is used (as the layout does; the layout shows the loud banner and the backend still refuses anything
 * not allowed). Order = the role's most-used first (SCRATCH_ROLE_PRIORITY); a rep's Redeem tile is the big one.
 *
 * Badges (like the old app's pending counts) come ONLY from APIs the screens already use — no new backend call:
 *   Redeem     = cards you hold in this campaign (sum of /scratch/me `clubs[].held`, no request);
 *   Approvals  = cards awaiting approval (the approvals list's `summary.pending.cards`, status PENDING — what the page opens on);
 *   Unclaimed  = links not yet scratched (the unclaimed list's `total`, same default scope as the page);
 *   Payments   = cards ready to pay (the payments overview's `totals.eligible.cards`).
 * A badge still loading shows nothing; one that FAILED shows nothing (never a made-up 0) and a visible "couldn't load
 * these counts" line with Retry (owner: no silent pass-through). The tiles always work.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { AlertTriangle, LoaderPinwheel } from 'lucide-react';
import { Card } from '@/components/ui/card';
import { getStoredUser } from '@/lib/auth-client';
import { useWheelTile, WHEEL_PORTAL_PATH } from '@/lib/wheel-landing';
import { LIVE_STATE_LABEL } from '@/lib/scratch/setup';
import { scratchRoleLabel, zonalZoneText, zoneIsSet, usePortalCampaign, useRefreshScratchMe, useScratchMe, type ScratchMe, type ScratchMeCampaign } from '@/lib/scratch/me';
import { scratchApprovalsApi } from '@/lib/scratch/approvals';
import { scratchHistoryApi } from '@/lib/scratch/history';
import { scratchPaymentsApi } from '@/lib/scratch/payments';
import type { FundResult } from '@/lib/fund';
import { Loading } from '../_components/scratch-shared';
import { ADMIN_DOWNLOADS_FROM_SCRATCH, ADMIN_HIERARCHY_FROM_SCRATCH, SCRATCH_APPROVERS_PATH, SCRATCH_DASHBOARD_PATH, SCRATCH_LOGIN_HISTORY_PATH, SCRATCH_OUTLETS_PATH, scratchHomeTiles, scratchKindOf, type ScratchNavItem } from '../scratch-nav';


/** Tile title + one plain line on what you do there. `sales` / `readOnly` pick the wording. Pure. (Not exported: a
 * Next page file may only export the page + route config.) */
function tileText(href: string, ctx: { sales: boolean; readOnly: boolean }): { title: string; description: string } {
  switch (href) {
    case '/scratch/redeem':
      return { title: 'Redeem', description: 'Give scratch cards to an outlet and send it the link.' };
    case '/scratch/allocate':
      return { title: 'Allocate', description: ctx.sales ? 'Pass cards to your team, or take them back.' : 'Hand cards out to the sales team, or take them back.' };
    case SCRATCH_DASHBOARD_PATH:
      return ctx.sales
        ? { title: 'My summary', description: 'Your and your team’s cards, redemptions and anything to check.' }
        : { title: 'Summary', description: 'Cards, redemptions, messages and anything that needs attention.' };
    case '/scratch/transactions':
      return { title: 'Transactions', description: 'Every redemption: the outlet, its cards and how far it has got.' };
    case '/scratch/unclaimed':
      return {
        title: 'Unclaimed',
        description: ctx.readOnly ? 'Links the outlet has not scratched yet.' : 'Links the outlet has not scratched yet — send a new one.',
      };
    case '/scratch/reports':
      return { title: 'Reports', description: 'Download the redemption history as an Excel file.' };
    case '/scratch/card-history':
      return {
        title: 'Card history',
        description: ctx.sales ? 'Where each of your team’s cards went, step by step.' : 'Where each card went — every hand-over, outlet, approval and payment.',
      };
    case '/scratch/approvals':
      return { title: 'Approvals', description: 'Approve or reject scratched cards before they are paid.' };
    case SCRATCH_APPROVERS_PATH:
      return { title: 'Approver access', description: 'Choose which MIS users may approve scratch cards.' };
    case '/scratch/payments':
      return { title: 'Payments', description: 'Make payment files and record the bank results.' };
    case '/scratch/setup':
      return { title: 'Setup', description: 'Campaigns, outlets, clubs and card designs.' };
    case SCRATCH_OUTLETS_PATH:
      return { title: 'Outlet list', description: 'Upload and check the outlets of a campaign.' };
    case ADMIN_HIERARCHY_FROM_SCRATCH:
      return { title: 'Employee hierarchy', description: 'Your sales team structure — who reports to whom.' };
    case SCRATCH_LOGIN_HISTORY_PATH:
      return { title: 'Login history', description: 'Who signed in when, and how many days each person used the app.' };
    case ADMIN_DOWNLOADS_FROM_SCRATCH:
      return { title: 'Downloads', description: 'Files made in the background for you, such as bulk-allocation and payment results.' };
    default:
      return { title: '', description: '' };
  }
}

type BadgeKey = 'approvals' | 'unclaimed' | 'payments';
type BadgeState = { status: 'loading' } | { status: 'ready'; count: number } | { status: 'error'; message: string };
const BADGE_HREF: Record<BadgeKey, string> = { approvals: '/scratch/approvals', unclaimed: '/scratch/unclaimed', payments: '/scratch/payments' };
const BADGE_NAME: Record<BadgeKey, string> = { approvals: 'Approvals', unclaimed: 'Unclaimed', payments: 'Payments' };

const n = (v: number) => v.toLocaleString('en-IN');

/** Cards the rep holds in this campaign (sum over clubs), or null when /me sent no holdings (not SALES). Pure. */
function heldCards(campaign: Pick<ScratchMeCampaign, 'clubs' | 'cardsInHand'> | undefined): number | null {
  if (!campaign) return null;
  // Tier hidden from this rep (owner 2026-12-07): no clubs are sent — the server's combined total is the figure.
  if (campaign.clubs.length === 0 && typeof campaign.cardsInHand === 'number') return campaign.cardsInHand;
  const held = campaign.clubs.map((c) => c.held).filter((h): h is number => typeof h === 'number');
  return held.length ? held.reduce((a, b) => a + b, 0) : null;
}

export default function ScratchHomePage() {
  const state = useScratchMe();
  // Stored user is client-only: read after mount so SSR and hydration render the same thing.
  const [user, setUser] = useState<{ role?: string; name?: string } | null>(null);
  useEffect(() => setUser(getStoredUser()), []);
  // S3 (audit 2026-12-07): "cards in hand" comes from /scratch/me — re-read it whenever Home opens (e.g. back from a
  // redeem / allocate), in the background, so the badge is never stale.
  const refreshMe = useRefreshScratchMe();
  useEffect(() => {
    void refreshMe();
  }, [refreshMe]);

  if (state.status === 'loading') return <Loading label="Loading your scratch cards…" />;
  const me = state.status === 'ready' ? state.me : null;
  const role = me?.role ?? user?.role ?? '';
  if (!me && !role) return <Loading label="Loading…" />;
  return <Home me={me} role={role} userName={user?.name ?? ''} />;
}

function Home({ me, role, userName }: { me: ScratchMe | null; role: string; userName: string }) {
  const tiles = useMemo(() => scratchHomeTiles(role, me), [role, me]);
  // Client also has Spin the Wheel (SPIN-WHEEL-MODULE-PLAN §9 P5): one more tile, last. Every role here may open /wheel.
  const wheelTile = useWheelTile();
  const kind = me?.kind ?? scratchKindOf(role);
  const sales = kind === 'SALES';
  const readOnly = me?.readOnly ?? kind === 'MIS';

  // Campaign — the ONE portal choice made in the header (`?c=` / remembered, else the first live one).
  const campaigns = me?.campaigns ?? null;
  const [campaignId] = usePortalCampaign(campaigns);
  const campaign = campaigns?.find((c) => c.id === campaignId);

  const wanted = useMemo(
    () => (Object.keys(BADGE_HREF) as BadgeKey[]).filter((k) => tiles.some((t) => t.href === BADGE_HREF[k])),
    [tiles],
  );
  const badges = useBadges(campaign?.id ?? null, wanted, sales);
  const held = sales ? heldCards(campaign) : null;

  // One shared label (lib/scratch/me.ts) — "MIS (view + approvals)" for an MIS user head office allowed to approve.
  const who = me?.sales
    ? `${me.sales.name}${me.sales.levelName ? ` · ${me.sales.levelName}` : ''}`
    : [userName, scratchRoleLabel(role, me) || (sales ? 'Sales' : '')].filter(Boolean).join(' · ');
  const campaignText = campaign
    ? `${campaign.name}${campaign.live ? '' : ` (${LIVE_STATE_LABEL[campaign.liveState]})`}`
    : me && me.campaigns.length === 0
      ? 'No campaign yet'
      : '';
  const failed = wanted.filter((k) => badges.state[k]?.status === 'error');

  const badgeFor = (t: ScratchNavItem): React.ReactNode => {
    if (t.href === '/scratch/redeem') {
      if (held == null) return null;
      return (
        <span className="inline-flex items-center rounded-full bg-gray-100 px-2.5 py-0.5 text-xs font-semibold text-gray-800" data-testid="badge-redeem">
          {n(held)} card{held === 1 ? '' : 's'} in hand
        </span>
      );
    }
    const key = (Object.keys(BADGE_HREF) as BadgeKey[]).find((k) => BADGE_HREF[k] === t.href);
    const b = key ? badges.state[key] : undefined;
    if (!key || !b || b.status !== 'ready' || b.count <= 0) return null;
    const text = key === 'approvals' ? `${n(b.count)} card${b.count === 1 ? '' : 's'} to approve` : key === 'unclaimed' ? `${n(b.count)} not scratched yet` : `${n(b.count)} ready to pay`;
    return (
      // Work waiting, not a problem → amber (red is kept for real failures — UI/UX audit 2026-12-07).
      <span className="inline-flex items-center rounded-full border border-amber-300 bg-amber-100 px-2.5 py-0.5 text-xs font-semibold text-amber-900" data-testid={`badge-${key}`}>
        {text}
      </span>
    );
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold text-gray-900">Home</h1>
          <p className="text-sm text-gray-500" data-testid="home-who">
            {[campaignText, who].filter(Boolean).join(' · ')}
          </p>
          {/* Zonal admin (ZTMSE): its zone — or, loudly, that head office has not set it yet — and its own stock. */}
          {me?.sales?.zonal && (
            <p
              className={`text-sm ${zoneIsSet(me.sales.zonal) ? 'text-gray-700' : 'rounded-md border border-amber-300 bg-amber-50 px-2 py-1 text-amber-900'}`}
              data-testid="home-zone"
              role={zoneIsSet(me.sales.zonal) ? undefined : 'alert'}
            >
              {zonalZoneText(me.sales.zonal)}
              {held != null ? ` · ${n(held)} card${held === 1 ? '' : 's'} in your stock` : ''}
            </p>
          )}
        </div>
      </div>

      <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2" aria-label="Your screens" data-testid="home-tiles">
        {tiles.map((t, i) => {
          // A zonal admin (ZTMSE) only views Unclaimed links — never "send a new one" (resend is refused for them).
          const { title, description } = tileText(t.href, { sales, readOnly: readOnly || !!me?.sales?.zonal });
          const primary = i === 0 && t.href === '/scratch/redeem';
          const Icon = t.icon;
          return (
            <li key={t.href} className={primary ? 'sm:col-span-2' : undefined}>
              <Link
                href={t.href}
                data-testid={`tile-${t.href.split('?')[0].split('/').pop()}`}
                className="group block h-full rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)] focus-visible:ring-offset-2"
              >
                <Card
                  className={`flex h-full min-h-[44px] items-start gap-4 transition-colors group-hover:border-gray-300 group-hover:shadow-md ${
                    primary ? 'border-2 border-[var(--brand-primary)] p-6' : 'p-4'
                  }`}
                >
                  <span
                    className={`flex shrink-0 items-center justify-center rounded-lg bg-[var(--brand-primary)]/10 text-[var(--brand-primary)] ${
                      primary ? 'h-14 w-14' : 'h-11 w-11'
                    }`}
                    aria-hidden="true"
                  >
                    <Icon className={primary ? 'h-7 w-7' : 'h-5 w-5'} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className={`block font-semibold text-gray-900 ${primary ? 'text-xl' : 'text-base'}`}>{title}</span>
                    <span className="mt-0.5 block text-sm text-gray-600">{description}</span>
                    {badgeFor(t) && <span className="mt-2 block">{badgeFor(t)}</span>}
                  </span>
                </Card>
              </Link>
            </li>
          );
        })}
        {wheelTile && (
          <li>
            <Link
              href={WHEEL_PORTAL_PATH}
              data-testid="tile-wheel"
              className="group block h-full rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)] focus-visible:ring-offset-2"
            >
              <Card className="flex h-full min-h-[44px] items-start gap-4 p-4 transition-colors group-hover:border-gray-300 group-hover:shadow-md">
                <span
                  className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-[var(--brand-primary)]/10 text-[var(--brand-primary)]"
                  aria-hidden="true"
                >
                  <LoaderPinwheel className="h-5 w-5" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-base font-semibold text-gray-900">Spin the Wheel</span>
                  <span className="mt-0.5 block text-sm text-gray-600">Open the Spin the Wheel pages.</span>
                </span>
              </Card>
            </Link>
          </li>
        )}
      </ul>

      {failed.length > 0 && (
        <div role="alert" data-testid="home-badges-failed" className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <div className="flex-1">
            Couldn&apos;t load the counts for{' '}
            {failed
              .map((k) => {
                const b = badges.state[k];
                return `${BADGE_NAME[k]}${b?.status === 'error' && b.message ? ` (${b.message})` : ''}`;
              })
              .join(', ')}
            . The tiles still work — open the screen to see the numbers.
          </div>
          <button type="button" onClick={badges.retry} className="min-h-11 px-3 py-1 text-xs font-medium border border-amber-300 rounded-md hover:bg-amber-100">
            Retry
          </button>
        </div>
      )}
    </div>
  );
}

/** Loads the wanted badge counts for the campaign (in parallel). Only the newest load's answers are applied. */
function useBadges(campaignId: string | null, wanted: BadgeKey[], sales: boolean) {
  const [state, setState] = useState<Partial<Record<BadgeKey, BadgeState>>>({});
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((a) => a + 1), []);
  const wantedKey = wanted.join(',');

  useEffect(() => {
    if (!campaignId || !wantedKey) {
      setState({});
      return;
    }
    let cancelled = false;
    const keys = wantedKey.split(',') as BadgeKey[];
    setState(Object.fromEntries(keys.map((k) => [k, { status: 'loading' }])));
    const load: Record<BadgeKey, () => Promise<FundResult<number>>> = {
      approvals: async () => {
        const r = await scratchApprovalsApi.list(campaignId, { status: 'PENDING' });
        if (!r.ok) return r;
        // The first page always carries the summary; a missing one is a failure, never a guessed 0.
        return r.data.summary ? { ok: true, data: r.data.summary.pending.cards } : { ok: false, message: 'No summary in the reply' };
      },
      unclaimed: async () => {
        const r = await scratchHistoryApi.unclaimed(campaignId, { scope: sales ? 'team' : 'all' });
        return r.ok ? { ok: true, data: r.data.total } : r;
      },
      payments: async () => {
        const r = await scratchPaymentsApi.overview(campaignId);
        return r.ok ? { ok: true, data: r.data.totals.eligible.cards } : r;
      },
    };
    for (const k of keys) {
      void load[k]()
        .catch((): FundResult<number> => ({ ok: false, message: 'Network error' }))
        .then((r) => {
          if (cancelled) return;
          const good = r.ok && typeof r.data === 'number' && Number.isFinite(r.data);
          // The real reason is kept (e.g. "You are not allowed to approve…" when the approve right was turned off).
          setState((cur) => ({
            ...cur,
            [k]: good ? { status: 'ready', count: (r as { data: number }).data } : { status: 'error', message: r.ok ? 'Unexpected reply' : r.message },
          }));
        });
    }
    return () => {
      cancelled = true;
    };
  }, [campaignId, wantedKey, sales, attempt]);

  return { state, retry };
}
