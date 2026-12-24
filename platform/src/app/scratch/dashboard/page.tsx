'use client';

/**
 * /scratch/dashboard — the scratch-card dashboard (WP-W7, design §6 rule 4, §7.1; owner Lane B #5 put it here).
 * Since 2026-12-07 it is "Summary" ("My summary" for SALES) — the landing is the tile Home (/scratch/home).
 *
 * Everyone in the portal (SALES, HO, Gifsy, MIS read-only). Scope comes from the server: SALES see themselves + their
 * team (removed reps included); HO / Gifsy / MIS the whole brand. LOUD by design (owner "no silent pass-through"):
 *   - messages that FAILED (incl. sent but reported NOT DELIVERED by the delivery report — §10A), were NEVER SENT
 *     (stuck > 2 min) and are WAITING (approved / credited message not due yet);
 *   - outlets "not in list" (D6); cards held by removed users (M3); UNZONED draws + off-ratio draws forced by the pool
 *     (HO / Gifsy / MIS only, §3.2 / §3.4); failed outlet OTP sends (HO / Gifsy / MIS).
 * Amounts: HO / Gifsy / MIS see issued + scratched values; SALES only scratched values (the server never sends them an
 * unrevealed amount — D1′ scope).
 * Copy (UI/UX audit): plain words for HO / MIS — no vendor names or internal codes; every count in Indian grouping;
 * each removed holder has its own Retrieve link that opens Allocate with that person pre-selected.
 * Flagged redemptions (security audit 2026-11-30): HO / Gifsy / MIS get `needsAttention.selfDealing` — flagged
 * redemptions, counts per rule (plain words, zero counts left out) and the server's rules text — with a link to
 * Transactions filtered to flagged rows. SALES get null and never see it. Heading is "Redemptions to check: N"; the card
 * is red and says "possible self-dealing" only when a staff-phone / staff-UPI / shared-UPI rule matched — a
 * "many not-in-list outlets" match alone is an amber card (audit 2026-12-04).
 * Rates + per-person / per-zone tables + redemptions-per-day and by-club charts (owner 2026-12-09): see
 * ./_components/summary-insights.tsx — counts only; the server decides scope and hides club data for tier-hidden logins.
 */

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { AlertTriangle, CheckCircle2, Layers, Link2, MessageSquareWarning, Ticket, UserX } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { StatsCard } from '@/components/ui/stats-card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { formatInrPaise } from '@/lib/money-format';
import { LIVE_STATE_LABEL } from '@/lib/scratch/setup';
import { scratchAccessNote, zonalZoneText, zoneIsSet, type ScratchMe, type ScratchMeCampaign } from '@/lib/scratch/me';
import { isSelfDealingCode, progressLabel, RISK_FLAG_CODES, riskFlagLabel, scratchReportsApi, zoneLabel, type ScratchDashboard, type ScratchZones } from '@/lib/scratch/reports';
import { ClosedBanner, ErrorBox, Loading, WithScratchCampaign } from '../_components/scratch-shared';
import { SummaryInsights } from './_components/summary-insights';

type Load<T> = { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; data: T };

export default function ScratchDashboardPage() {
  return (
    <WithScratchCampaign>
      {(me, campaign, picker) => <Dashboard key={campaign.id} me={me} campaign={campaign} picker={picker} />}
    </WithScratchCampaign>
  );
}

function Dashboard({ me, campaign, picker }: { me: ScratchMe; campaign: ScratchMeCampaign; picker: React.ReactNode }) {
  const [state, setState] = useState<Load<ScratchDashboard>>({ status: 'loading' });
  const load = useCallback(async () => {
    setState({ status: 'loading' });
    const r = await scratchReportsApi.dashboard(campaign.id);
    setState(r.ok ? { status: 'ready', data: r.data } : { status: 'error', message: r.message });
  }, [campaign.id]);
  useEffect(() => {
    void load();
  }, [load]);
  // The API names the switch first, so an ended AND switched-off campaign needs the end date checked here.
  const ended = campaign.liveState === 'ENDED' || Date.now() > Date.parse(campaign.endsAt);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end gap-3">
        <div>
          {/* "Summary" in the menu (owner 2026-12-07: the tile Home is the landing; this page is one tap away). */}
          <h1 className="text-xl font-semibold text-gray-900">{me.kind === 'SALES' ? 'My summary' : 'Summary'}</h1>
          <p className="text-sm text-gray-500">
            {me.sales?.zonal ? zonalZoneText(me.sales.zonal) : me.kind === 'SALES' ? 'You and your team' : 'Whole brand'}
            {scratchAccessNote(me) ? ` · ${scratchAccessNote(me)}` : ''}
          </p>
        </div>
        <div className="w-full min-w-0 sm:ml-auto sm:w-auto">{picker}</div>
      </div>
      {!campaign.live && (
        <ClosedBanner
          reason={ended ? 'This campaign has ended.' : campaign.closedReason}
          what={
            // Same rule as the Allocate page: head office / Gifsy may move cards while it is off / not started, never after the end date.
            me.kind !== 'SALES' && campaign.liveState !== 'MODULE_OFF' && !ended
              ? 'Redemption and new links are closed; head office and Gifsy can still allocate and retrieve cards. Figures below stay available.'
              : 'Redemption, allocation and new links are closed; figures below stay available.'
          }
        />
      )}
      {state.status === 'loading' && <Loading label="Loading the dashboard…" />}
      {state.status === 'error' && <ErrorBox message={state.message} onRetry={load} />}
      {state.status === 'ready' && <DashboardBody me={me} d={state.data} />}
    </div>
  );
}

/** Indian digit grouping for every count. */
const inr = (n: number | null | undefined) => (n ?? 0).toLocaleString('en-IN');

function Attention({
  tone,
  title,
  detail,
  href,
  linkLabel,
  children,
  testId,
}: {
  testId?: string;
  tone: 'danger' | 'warning' | 'ok';
  title: string;
  detail?: string;
  href?: string;
  linkLabel?: string;
  children?: React.ReactNode;
}) {
  const cls =
    tone === 'danger'
      ? 'border-red-200 bg-red-50 text-red-900'
      : tone === 'warning'
        ? 'border-amber-200 bg-amber-50 text-amber-900'
        : 'border-emerald-200 bg-emerald-50 text-emerald-900';
  const Icon = tone === 'ok' ? CheckCircle2 : AlertTriangle;
  return (
    <li className={`rounded-lg border px-3 py-2 text-sm flex items-start gap-2 ${cls}`} data-testid={testId}>
      <Icon className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
      <div className="flex-1">
        <p className="font-medium">{title}</p>
        {detail && <p className="text-xs mt-0.5 opacity-90">{detail}</p>}
        {children}
      </div>
      {href && (
        <Link href={href} className="inline-flex min-h-11 items-center text-xs font-semibold underline whitespace-nowrap sm:min-h-0">
          {linkLabel ?? 'View'}
        </Link>
      )}
    </li>
  );
}

/** Rules that point at the rep paying themselves / staff — only these make the card red and say "self-dealing". */
const SELF_DEALING_CODES = RISK_FLAG_CODES.filter(isSelfDealingCode);

function plural(n: number, word: string) {
  return `${n.toLocaleString('en-IN')} ${word}${n === 1 ? '' : 's'}`;
}

function DashboardBody({ me, d }: { me: ScratchMe; d: ScratchDashboard }) {
  const sales = d.kind === 'SALES';
  const issued = d.clubs.reduce((n, c) => n + c.issued, 0);
  const revealed = d.clubs.reduce((n, c) => n + c.revealed, 0);
  const m = d.messages;
  const canRetrieve = me.nav.allocate && !me.readOnly;

  const attention: React.ReactNode[] = [];
  const selfDealing = sales ? null : (d.needsAttention?.selfDealing ?? null);
  if (selfDealing && selfDealing.redemptions > 0) {
    const counts = RISK_FLAG_CODES.filter((c) => (selfDealing.byRule[c] ?? 0) > 0);
    // Honest heading (audit 2026-12-04): a redemption flagged only for "rep has many not-in-list outlets" is a pattern
    // to check, not self-dealing. The card is red + names self-dealing only when a staff-phone / staff-UPI / shared-UPI
    // rule matched; otherwise it is an amber "to check" card. Same filtered list either way.
    const selfDealingHits = SELF_DEALING_CODES.reduce((n, c) => n + (selfDealing.byRule[c] ?? 0), 0);
    attention.push(
      <Attention
        key="self-dealing"
        testId="attention-self-dealing"
        tone={selfDealingHits > 0 ? 'danger' : 'warning'}
        title={`Redemptions to check: ${inr(selfDealing.redemptions)}`}
        detail={`${
          selfDealingHits > 0
            ? 'Some look like the rep may have given cards to themselves or another staff member (possible self-dealing). '
            : 'None matched a staff phone or UPI — they match a pattern worth checking. '
        }A redemption can match more than one rule, so the lines below can add up to more than the total. Check them before approval.`}
        href="/scratch/transactions?flagged=true"
        linkLabel="See flagged redemptions"
      >
        <ul className="mt-1 space-y-0.5 text-xs" aria-label="Flagged redemptions by rule">
          {counts.map((c) => (
            <li key={c}>
              {riskFlagLabel(c)}: {inr(selfDealing.byRule[c])}
            </li>
          ))}
        </ul>
        {selfDealing.rules.length > 0 && (
          <div className="mt-1 text-xs">
            <p className="font-medium">How a redemption gets flagged:</p>
            <ul className="ml-4 list-disc" aria-label="Flagging rules">
              {selfDealing.rules.map((r) => (
                <li key={r}>{r}</li>
              ))}
            </ul>
          </div>
        )}
      </Attention>,
    );
  }
  // Message cards — head office, Gifsy and MIS only: SALES get `messages: null` (owner 2026-12-07 — no WhatsApp / SMS
  // delivery status for the sales team).
  if (m) {
    // Link-message cards: the count, the words and "See them" (`?delivery=problem` = current-link problems) all mean
    // the same set. The other outlet updates (amount / approved / credited) get their own card — no list to open.
    const link = m.link;
    if (link.failed > 0) {
      attention.push(
        <Attention
          key="failed"
          tone="danger"
          title={`${plural(link.failed, 'link message')} failed`}
          detail={`${
            link.deliveryFailed > 0
              ? `${plural(link.deliveryFailed, 'link message')} went out but the delivery report says NOT delivered (wrong number or template problem). `
              : ''
          }The outlet may not have its link — send a new one from Transactions.`}
          href="/scratch/transactions?delivery=problem"
          linkLabel="See them"
        />,
      );
    }
    if (link.noReport > 0) {
      attention.push(
        <Attention
          key="noreport"
          tone="danger"
          title={`${plural(link.noReport, 'link message')} with no delivery report after 24 h`}
          detail="The messaging service accepted these, but no delivery report came back within 24 hours — the outlet may not have its link. Check with the outlet or send a new link from Transactions."
          href="/scratch/transactions?delivery=problem"
          linkLabel="See them"
        />,
      );
    }
    if (link.neverSent > 0) {
      attention.push(
        <Attention
          key="never"
          tone="danger"
          title={`${plural(link.neverSent, 'link message')} never sent`}
          detail="The send step did not finish (stuck for more than 2 minutes). Open Transactions and use “Send a new link”."
          href="/scratch/transactions?delivery=problem"
          linkLabel="See them"
        />,
      );
    }
    const otherProblems = m.other.failed + m.other.noReport + m.other.neverSent;
    if (otherProblems > 0) {
      const parts = [
        m.other.failed > 0
          ? `${inr(m.other.failed)} failed${m.other.deliveryFailed > 0 ? ` (${inr(m.other.deliveryFailed)} reported NOT delivered)` : ''}`
          : null,
        m.other.noReport > 0 ? `${inr(m.other.noReport)} with no delivery report after 24 h` : null,
        m.other.neverSent > 0 ? `${inr(m.other.neverSent)} never sent` : null,
      ].filter(Boolean);
      attention.push(
        <Attention
          key="other"
          tone="warning"
          title={`${plural(otherProblems, 'outlet update')} did not reach the outlet`}
          detail={`The amount / approved / credited messages: ${parts.join(' · ')}. The outlet’s link is not affected. If this keeps growing, ask your Gifsy account manager to check the message set-up.`}
        />,
      );
    }
    if (m.waiting.total > 0) {
      const parts = [
        m.waiting.approval > 0 ? `“approved” message waits for head-office approval of ${plural(m.waiting.approvalCards, 'card')} (${plural(m.waiting.approval, 'redemption')})` : null,
        m.waiting.payment > 0 ? `“credited” message waits for payment of ${plural(m.waiting.unpaidCards, 'card')} (${plural(m.waiting.payment, 'redemption')})` : null,
      ].filter(Boolean);
      attention.push(<Attention key="waiting" tone="warning" title={`${plural(m.waiting.total, 'message')} waiting`} detail={parts.join(' · ')} />);
    }
  }
  if (d.notInList.redemptions > 0) {
    attention.push(
      <Attention
        key="nil"
        tone="warning"
        title={`${plural(d.notInList.outlets, 'outlet')} not in the outlet list`}
        detail={`${plural(d.notInList.redemptions, 'redemption')} went to outlets created on the spot — check them against the sales system before approval.`}
        href="/scratch/transactions?inList=false"
      />,
    );
  }
  if (d.removedHolders.total > 0) {
    attention.push(
      <Attention
        key="removed"
        tone="warning"
        title={`Cards held by removed users: ${d.removedHolders.total.toLocaleString('en-IN')}`}
      >
        <ul className="mt-1 space-y-1 text-xs" aria-label="Removed users holding cards">
          {d.removedHolders.rows.map((r) => (
            <li key={`${r.salesUserId}-${r.clubId}`} className="flex flex-wrap items-center gap-x-2">
              <span>
                {r.name}
                {r.employeeCode ? ` (${r.employeeCode})` : ''} — {inr(r.count)} {r.clubName}
              </span>
              {canRetrieve && (
                <Link
                  href={`/scratch/allocate?campaign=${encodeURIComponent(d.campaign.id)}&club=${encodeURIComponent(r.clubId)}&retrieveFrom=${encodeURIComponent(r.salesUserId)}`}
                  className="inline-flex min-h-11 items-center font-semibold underline sm:min-h-0"
                  aria-label={`Retrieve ${r.clubName} cards from ${r.name}`}
                >
                  Retrieve
                </Link>
              )}
            </li>
          ))}
        </ul>
      </Attention>,
    );
  }
  if (d.zones && d.zones.unzonedRedemptions > 0) {
    attention.push(
      <Attention
        key="unzoned"
        tone="warning"
        title={`${plural(d.zones.unzonedRedemptions, 'redemption')} drawn with no zone (${plural(d.zones.unzonedCards, 'card')})`}
        detail={`These reps had no ${d.zones.zoneLevelLabel} above them in the sales hierarchy, or their reporting chain was broken, so their cards could not be balanced by zone. Add the missing ${d.zones.zoneLevelLabel} in the Employee Hierarchy (Show zones below lists anyone with a broken chain) — redemptions after that will be balanced by zone; cards already drawn keep no zone.`}
      />,
    );
  }
  if (d.zones && d.zones.forcedOffRatio > 0) {
    attention.push(
      <Attention
        key="offratio"
        tone="warning"
        title={`${plural(d.zones.forcedOffRatio, 'draw')} made outside the zone's planned mix of card values`}
        detail="One card value ran out in the stock, so these draws could not follow the zone's planned mix of values."
      />,
    );
  }
  if (m && m.otpFailed != null && m.otpFailed > 0) {
    attention.push(
      <Attention
        key="otp"
        tone="warning"
        title={`${plural(m.otpFailed, 'outlet OTP')} could not be sent`}
        detail="The rep saw the error at the time. If this keeps growing, ask your Gifsy account manager to check the OTP message set-up."
      />,
    );
  }

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3" data-testid="dashboard-stats-grid">
        <StatsCard className="min-w-0" icon={<Ticket className="w-5 h-5" />} title="Redemptions" value={d.redemptions.total.toLocaleString('en-IN')} />
        <StatsCard className="min-w-0" icon={<Link2 className="w-5 h-5" />} title="Links not yet scratched" value={d.redemptions.pendingLinks.toLocaleString('en-IN')} />
        <StatsCard className="min-w-0" icon={<Layers className="w-5 h-5" />} title="Cards issued" value={issued.toLocaleString('en-IN')} />
        <StatsCard className="min-w-0" icon={<CheckCircle2 className="w-5 h-5" />} title="Cards scratched" value={revealed.toLocaleString('en-IN')} />
      </div>

      <section aria-label="Needs attention">
        <h2 className="text-sm font-semibold text-gray-700 mb-2">Needs attention</h2>
        <ul className="space-y-2" data-testid="attention">
          {attention.length ? attention : <Attention tone="ok" title="Nothing needs attention right now." />}
        </ul>
      </section>

      {/* Rates, people / zone tables, charts (owner 2026-12-09) — absent from an older server, then nothing is drawn. */}
      {d.insights && (
        <SummaryInsights
          insights={d.insights}
          zoneName={me.sales?.zonal && zoneIsSet(me.sales.zonal) ? (me.sales.zonal.znm?.name || 'your ZNM') : null}
        />
      )}

      <Card>
        <CardHeader>
          <CardTitle>Cards by club</CardTitle>
          <CardDescription>
            {sales ? 'Cards in hand with you and your team, issued and scratched.' : 'Every card of the campaign, from the pool to the outlet.'}
            {sales ? ' Amounts appear only once an outlet has scratched.' : ''}
          </CardDescription>
        </CardHeader>
        <CardContent className="overflow-x-auto">
          {d.clubs.length === 0 ? (
            <p className="text-sm text-gray-600">This campaign has no clubs yet.</p>
          ) : (
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs uppercase text-gray-500 border-b">
                  <th className="py-2 pr-3">Club</th>
                  {sales ? (
                    <>
                      <th className="py-2 px-2 text-right">In hand (you)</th>
                      <th className="py-2 px-2 text-right">In hand (your team)</th>
                    </>
                  ) : (
                    <>
                      <th className="py-2 px-2 text-right">Created</th>
                      <th className="py-2 px-2 text-right">In pool</th>
                      <th className="py-2 px-2 text-right">In hand with sales</th>
                    </>
                  )}
                  <th className="py-2 px-2 text-right">Issued</th>
                  <th className="py-2 px-2 text-right">Scratched</th>
                  {!sales && <th className="py-2 px-2 text-right">Issued value</th>}
                  <th className="py-2 pl-2 text-right">Scratched value</th>
                </tr>
              </thead>
              <tbody>
                {d.clubs.map((c) => (
                  <tr key={c.id} className="border-b last:border-0">
                    <td className="py-2 pr-3 font-medium text-gray-900">{c.name}</td>
                    {sales ? (
                      <>
                        <td className="py-2 px-2 text-right">{inr(c.held)}</td>
                        <td className="py-2 px-2 text-right">{inr(c.heldByTeam)}</td>
                      </>
                    ) : (
                      <>
                        <td className="py-2 px-2 text-right">{inr(c.created)}</td>
                        <td className="py-2 px-2 text-right">{inr(c.inPool)}</td>
                        <td className="py-2 px-2 text-right">{inr(c.held)}</td>
                      </>
                    )}
                    <td className="py-2 px-2 text-right">{inr(c.issued)}</td>
                    <td className="py-2 px-2 text-right">{inr(c.revealed)}</td>
                    {!sales && <td className="py-2 px-2 text-right">{formatInrPaise(c.issuedValuePaise ?? '0')}</td>}
                    <td className="py-2 pl-2 text-right">{formatInrPaise(c.revealedValuePaise)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </CardContent>
      </Card>

      {/* min-w-0 on every grid child: a grid item defaults to min-width:auto, so the wide messages table used to stretch
          its card to ~590 px on a 375 px phone and the page clipped it (no scroll). Now the table's overflow-x-auto
          wrapper is what scrolls (staging 2026-12-04). */}
      <div className="grid gap-4 md:grid-cols-2" data-testid="dashboard-progress-grid">
        <Card className="min-w-0">
          <CardHeader>
            <CardTitle>Outlet progress</CardTitle>
            <CardDescription>Where each redemption’s outlet has got to.</CardDescription>
          </CardHeader>
          <CardContent>
            <ul className="space-y-1 text-sm">
              {d.redemptions.byProgress.map((p) => (
                <li key={p.progress} className="flex flex-wrap justify-between gap-x-3">
                  <Link href={`/scratch/transactions?progress=${p.progress}`} className="min-w-0 break-words text-gray-700 hover:underline">
                    {progressLabel(p.progress)}
                  </Link>
                  <span className="text-gray-900 font-medium">
                    {plural(p.redemptions, 'redemption')} · {plural(p.cards, 'card')}
                  </span>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
        {m && (
          <Card className="min-w-0">
            <CardHeader>
              <CardTitle>Messages to outlets</CardTitle>
              <CardDescription>
                Latest message of each kind per outlet and channel. “Delivered” counts only messages the delivery report confirmed. “Waiting for
                report” went out and its report has not come yet; “Not tracked” went out while delivery reports were switched off, so its delivery
                can’t be confirmed here.{m.reportGone > 0 ? ' “Report expired” went out, but its delivery report has since been removed.' : ''}
              </CardDescription>
            </CardHeader>
            <CardContent className="overflow-x-auto">
              <table className="w-full text-sm" aria-label="Message counters">
                <thead>
                  <tr className="text-left text-xs uppercase text-gray-500 border-b">
                    <th className="py-1 pr-2">Channel</th>
                    <th className="py-1 px-2 text-right">Delivered</th>
                    <th className="py-1 px-2 text-right">Sent — waiting for report</th>
                    <th className="py-1 px-2 text-right">No report after 24 h</th>
                    <th className="py-1 px-2 text-right">Sent — not tracked</th>
                    {m.reportGone > 0 && <th className="py-1 px-2 text-right">Report expired</th>}
                    <th className="py-1 px-2 text-right">Sending</th>
                    <th className="py-1 px-2 text-right">Failed</th>
                    <th className="py-1 pl-2 text-right">Never sent</th>
                  </tr>
                </thead>
                <tbody>
                  {(['WHATSAPP', 'SMS'] as const).map((ch) => (
                    <tr key={ch} className="border-b last:border-0">
                      <td className="py-1 pr-2">{ch === 'WHATSAPP' ? 'WhatsApp' : 'SMS'}</td>
                      <td className="py-1 px-2 text-right">{inr(m.byChannel[ch].delivered)}</td>
                      <td className="py-1 px-2 text-right">{inr(m.byChannel[ch].sent)}</td>
                      <td className={`py-1 px-2 text-right ${m.byChannel[ch].noReport ? 'text-red-700 font-semibold' : ''}`}>{inr(m.byChannel[ch].noReport)}</td>
                      <td className="py-1 px-2 text-right">{inr(m.byChannel[ch].untracked)}</td>
                      {m.reportGone > 0 && <td className="py-1 px-2 text-right">{inr(m.byChannel[ch].reportGone)}</td>}
                      <td className="py-1 px-2 text-right">{inr(m.byChannel[ch].sending)}</td>
                      <td className={`py-1 px-2 text-right ${m.byChannel[ch].failed ? 'text-red-700 font-semibold' : ''}`}>{inr(m.byChannel[ch].failed)}</td>
                      <td className={`py-1 pl-2 text-right ${m.byChannel[ch].neverSent ? 'text-red-700 font-semibold' : ''}`}>{inr(m.byChannel[ch].neverSent)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="text-xs text-gray-500 mt-2">
                Waiting: {inr(m.waiting.total)} ({inr(m.waiting.approval)} for approval, {inr(m.waiting.payment)} for payment)
              </p>
            </CardContent>
          </Card>
        )}
      </div>

      {d.zones && <ZonesCard campaignId={d.campaign.id} levelLabel={d.zones.zoneLevelLabel} />}
      <p className="text-xs text-gray-400">
        Campaign {d.campaign.name} ({d.campaign.code}) · <Badge variant={d.campaign.live ? 'success' : 'default'}>{LIVE_STATE_LABEL[d.campaign.liveState]}</Badge>
      </p>
    </div>
  );
}

/** HO / Gifsy / MIS: the zone list on demand (§3.2 — a missing zone is visible before and during the campaign). */
function ZonesCard({ campaignId, levelLabel }: { campaignId: string; levelLabel: string }) {
  const [state, setState] = useState<Load<ScratchZones> | null>(null);
  const load = async () => {
    setState({ status: 'loading' });
    const r = await scratchReportsApi.zones(campaignId);
    setState(r.ok ? { status: 'ready', data: r.data } : { status: 'error', message: r.message });
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle>Zones</CardTitle>
        <CardDescription>
          Each rep&apos;s cards count under the {levelLabel} above them in the sales hierarchy. Reps with no {levelLabel} above them, or with a
          broken reporting chain, count under &quot;No zone&quot;. A zone is fixed when the cards are drawn — changing the hierarchy later
          only affects new redemptions.
        </CardDescription>
      </CardHeader>
      <CardContent className="overflow-x-auto">
        {state === null && (
          <Button size="sm" variant="outline" onClick={() => void load()}>
            Show zones
          </Button>
        )}
        {state?.status === 'loading' && <Loading label="Loading zones…" />}
        {state?.status === 'error' && <ErrorBox message={state.message} onRetry={() => void load()} />}
        {state?.status === 'ready' && (
          <table className="w-full text-sm" aria-label="Zones">
            <thead>
              <tr className="text-left text-xs uppercase text-gray-500 border-b">
                <th className="py-1 pr-2">Zone</th>
                <th className="py-1 px-2 text-right">Active people (incl. managers)</th>
                <th className="py-1 px-2 text-right">Redemptions</th>
                <th className="py-1 pl-2 text-right">Cards</th>
              </tr>
            </thead>
            <tbody>
              {state.data.zones.map((z) => (
                <tr key={z.zoneKey} className="border-b">
                  <td className="py-1 pr-2">{zoneLabel(z.zoneKey, z.zoneLabel)}</td>
                  <td className="py-1 px-2 text-right">{inr(z.salesUsers)}</td>
                  <td className="py-1 px-2 text-right">{inr(z.redemptions)}</td>
                  <td className="py-1 pl-2 text-right">{inr(z.cards)}</td>
                </tr>
              ))}
              <tr className={state.data.unzoned.salesUsers || state.data.unzoned.redemptions ? 'text-amber-800 font-medium' : ''}>
                <td className="py-1 pr-2 flex items-center gap-1">
                  {(state.data.unzoned.salesUsers > 0 || state.data.unzoned.redemptions > 0) && <UserX className="w-3 h-3" aria-hidden="true" />}
                  No zone
                </td>
                <td className="py-1 px-2 text-right">{inr(state.data.unzoned.salesUsers)}</td>
                <td className="py-1 px-2 text-right">{inr(state.data.unzoned.redemptions)}</td>
                <td className="py-1 pl-2 text-right">{inr(state.data.unzoned.cards)}</td>
              </tr>
            </tbody>
          </table>
        )}
        {state?.status === 'ready' && state.data.brokenChains.total > 0 && (
          <div className="mt-3 rounded border border-amber-300 bg-amber-50 p-2 text-sm text-amber-900" data-testid="broken-chains" role="status">
            <p className="font-medium flex items-center gap-1">
              <UserX className="w-4 h-4" aria-hidden="true" />
              {state.data.brokenChains.total.toLocaleString('en-IN')} {state.data.brokenChains.total === 1 ? 'person has' : 'people have'} a broken reporting chain
            </p>
            <p className="text-xs mt-1">
              Their cards are drawn with no zone until the chain is fixed in the Employee Hierarchy. Not counted in the rows above.
            </p>
            <ul className="mt-1 list-disc pl-5 text-xs">
              {state.data.brokenChains.items.map((b) => (
                <li key={b.salesUserId}>
                  {b.person} — {b.detail}
                </li>
              ))}
            </ul>
            {state.data.brokenChains.truncated && (
              <p className="text-xs mt-1">
                Showing the first {state.data.brokenChains.items.length} of {state.data.brokenChains.total}.
              </p>
            )}
          </div>
        )}
        {state?.status === 'ready' && state.data.forcedOffRatio > 0 && (
          <p className="mt-2 text-xs text-amber-800 flex items-center gap-1">
            <MessageSquareWarning className="w-3 h-3" aria-hidden="true" />
            Draws made outside the zone&apos;s planned mix (a card value ran out): {inr(state.data.forcedOffRatio)}

          </p>
        )}
      </CardContent>
    </Card>
  );
}
