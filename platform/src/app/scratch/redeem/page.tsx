'use client';

/**
 * /scratch/redeem — redeem scratch cards to an outlet (WP-W5, design §4.1–4.3, §6, §7.1). SALES only (OQ-3); the
 * backend re-checks everything (roles, tenant, live campaign, outlet-ID format, M4 list mobile, outlet↔mobile binding,
 * caps per outlet and per mobile, the rep's own held cards).
 *
 * Steps: outlet ID → look up (name locked when it came from the list; "not in list" otherwise; registered mobile
 * shown IN FULL — M4; owner 2026-11-30 F-e) → mobile + Send OTP / Verify → cumulative cases → Check cards (club + card count) → Submit & send
 * link → per-channel result (green only when every channel really sent; any failure named, with "Send a new link").
 * Changing the outlet clears the mobile, OTP and quote; changing the mobile clears the OTP and quote (D7).
 * SALES never see an amount or the outlet link (design §8.2). Below the form: the rep's own redemptions with the
 * delivery status per channel ("never sent" included) and a resend per row.
 * Built from components/ui (D24 restyle via the shell's `.scratch-theme`).
 *
 * Late answers (UI/UX audit): every lookup / send-OTP / verify / quote is tagged with the outlet ID, mobile and cases
 * it was asked for; an answer that arrives after the rep changed any of them is dropped (it would describe another
 * outlet / number / case count).
 *
 * Test server (audit 2026-11-30): with the fixed test OTP on, send-otp answers `{sent:false, testMode:true, message}` —
 * no SMS was sent. The page says so in amber (the server's message + "use the test OTP") instead of "OTP sent to …";
 * real sends are unchanged. Cap refusals (OTPs per rep per day, resends per day, outlet-name rules, staff phone) are
 * shown verbatim in the step where they happen.
 *
 * "Best of both worlds" pass (owner 2026-12-07, old-vs-new §3 R1–R9): the outlet is looked up by itself ~0.5 s after
 * the rep stops typing the ID, and the club + card count are checked by itself ~0.6 s after the cases stop changing
 * ("Look up" / "Check cards" stay as retry). Each runs under a latest-request guard AND the asked-for check above, so
 * an older reply never overwrites a newer one. The outlet-ID format rule itself is not sent to the browser (only its
 * human hint), so the format is checked by the lookup and its existing message is shown. Big per-club "in hand" tiles,
 * two big figures "Club" / "Cards now", a plain warning that given cards are used for good, and ONE plain status per
 * row in My redemptions (per-channel detail still shown under it).
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Info, Loader2, Lock, Send } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Modal } from '@/components/ui/modal';
import { scratchOutletsApi, type ScratchOutletLookup } from '@/lib/scratch/outlets';
import {
  casesProblem,
  CHANNEL_LABEL,
  deliveryBanner,
  deliveryText,
  deliveryTone,
  needsResend,
  newRequestKey,
  normaliseMobile,
  PROGRESS_LABEL,
  rememberedCampaign,
  rowStatus,
  tooManyChecks,
  scratchRedeemApi,
  type MessageOutcome,
  type RedeemCampaign,
  type RedeemQuote,
  type RedeemResult,
  type RedemptionView,
} from '@/lib/scratch/redeem';
import { appendUnique, useLatestRequest } from '@/lib/scratch/paging';
import { CampaignFallbackNote, usePageCampaign } from '../_components/scratch-shared';
import { useRefreshScratchMe } from '@/lib/scratch/me';

/**
 * The server refuses a submit whose outlet OTP verification is no longer usable (api/src/scratch/redeem
 * scratch-redeem.service.ts, 409): "The outlet mobile is not verified (or the OTP is older than 15 minutes) — verify
 * the OTP again." (expired) or "This OTP was already used for a redemption — verify the outlet mobile again."
 * Either way the rep must verify the SAME number again — the page resets step 2 for them.
 */
/** "1 card" / "3 cards" (staging screen pass 2026-12-04: no more "card(s)"). */
const cardsWord = (n: number) => `${n.toLocaleString('en-IN')} card${n === 1 ? '' : 's'}`;

const OTP_EXPIRED_RE = /not verified \(or the OTP is older than|verify the OTP again/i;
const OTP_USED_RE = /OTP was already used for a redemption/i;
const OTP_EXPIRED_COPY = "The outlet's OTP expired — verify the number again.";

/** Pause after the last keystroke before the outlet is looked up by itself (old app: 0.5 s). */
const LOOKUP_DEBOUNCE_MS = 500;
/** Pause after the last change to the cases before the cards are checked by itself (quote is 10/min per rep). */
const QUOTE_DEBOUNCE_MS = 1000;

const GIVEN_FOR_GOOD_COPY =
  'Cards you give are used up for good — even if the company later rejects this redemption, they do not come back to you.';

const STATUS_CLS: Record<'success' | 'info' | 'warning' | 'danger', string> = {
  success: 'text-green-800',
  info: 'text-blue-800',
  warning: 'text-amber-900',
  danger: 'text-red-700',
};

type Load<T> = { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; data: T };

function ErrorBox({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 flex items-start gap-2">
      <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
      <div className="flex-1">{message}</div>
      {onRetry && (
        <Button size="sm" variant="outline" onClick={onRetry}>
          Retry
        </Button>
      )}
    </div>
  );
}

/** Amber notice for a normal-but-important state (not a failure) — e.g. no cards in hand, cards are used for good. */
function InfoBox({ children, testId }: { children: React.ReactNode; testId?: string }) {
  return (
    <div role="status" data-testid={testId} className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 flex items-start gap-2">
      <Info className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
      <div className="flex-1">{children}</div>
    </div>
  );
}

function DeliveryResult({ result }: { result: Pick<RedeemResult, 'messages' | 'allSent' | 'anySent'> }) {
  const b = deliveryBanner(result);
  const cls =
    b.tone === 'success'
      ? 'border-green-200 bg-green-50 text-green-800'
      : b.tone === 'warning'
        ? 'border-amber-200 bg-amber-50 text-amber-900'
        : 'border-red-200 bg-red-50 text-red-800';
  return (
    <div role={b.tone === 'success' ? 'status' : 'alert'} className={`rounded-lg border px-4 py-3 text-sm ${cls}`}>
      <div className="flex items-start gap-2">
        {b.tone === 'success' ? <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" /> : <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />}
        <span className="font-medium">{b.title}</span>
      </div>
      {b.lines.length > 0 && (
        <ul className="mt-1 ml-6 list-disc">
          {b.lines.map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

export default function ScratchRedeemPage() {
  const [campaigns, setCampaigns] = useState<Load<RedeemCampaign[]>>({ status: 'loading' });
  // The campaign is the ONE portal choice (header switch, `?c=` / remembered) — Redeem keeps its own list only for
  // `held` per club. A choice that isn't in this list falls back like the header does, with a plain note on screen.
  const page = usePageCampaign(campaigns.status === 'ready' ? campaigns.data : null);
  const campaignId = page.id;

  // Step 1 — outlet
  const [outletCode, setOutletCode] = useState('');
  const [lookup, setLookup] = useState<ScratchOutletLookup | null>(null);
  const [lookupBusy, setLookupBusy] = useState(false);
  const [lookupError, setLookupError] = useState<string | null>(null);
  /** The current look-up answer came from the AUTOMATIC look-up (not the Look up button) — see step 1 below. */
  const [lookupWasAuto, setLookupWasAuto] = useState(false);
  /** The background re-read of the campaigns (cards in hand) failed — shown as a small amber note with Retry. */
  const [heldRefreshError, setHeldRefreshError] = useState<string | null>(null);
  const refreshMe = useRefreshScratchMe();
  const [outletName, setOutletName] = useState('');
  // Step 2 — mobile + OTP
  const [mobile, setMobile] = useState('');
  const [otpSentTo, setOtpSentTo] = useState<string | null>(null);
  /** Set when the server said no SMS went out (test server) — its own message. */
  const [otpTestNote, setOtpTestNote] = useState<string | null>(null);
  const [otp, setOtp] = useState('');
  const [otpRef, setOtpRef] = useState<string | null>(null);
  const [otpBusy, setOtpBusy] = useState(false);
  const [otpError, setOtpError] = useState<string | null>(null);
  const [cooldown, setCooldown] = useState(0);
  // Step 3 — cases + quote
  const [cases, setCases] = useState('');
  const [quote, setQuote] = useState<RedeemQuote | null>(null);
  const [quoteBusy, setQuoteBusy] = useState(false);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  // Step 4 — submit
  const [requestKey, setRequestKey] = useState(() => newRequestKey());
  const [submitBusy, setSubmitBusy] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [result, setResult] = useState<RedeemResult | null>(null);
  // The success box sits above the list; on a phone the submit button is far below it, so bring it into view (and
  // focus it for screen readers) whenever a new result arrives (staging screen pass 2026-12-04).
  const resultRef = useRef<HTMLDivElement | null>(null);
  const otpErrorRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!result || !resultRef.current) return;
    resultRef.current.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    resultRef.current.focus?.({ preventScroll: true });
  }, [result?.redemption.id]); // eslint-disable-line react-hooks/exhaustive-deps
  // My redemptions
  const [mine, setMine] = useState<Load<{ items: RedemptionView[]; nextCursor: string | null }>>({ status: 'loading' });
  const [resendFor, setResendFor] = useState<RedemptionView | null>(null);
  const [resendBusy, setResendBusy] = useState(false);
  const [mineMore, setMineMore] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null });
  const [resendOutcome, setResendOutcome] = useState<
    | { id: string; label: string; ok: true; messages: MessageOutcome[]; allSent: boolean; anySent: boolean }
    | { id: string; label: string; ok: false; message: string }
    | null
  >(null);

  // `background`: keep the current list on screen while re-reading (after a submit) — no unmount/remount of the page
  // under the success box while it scrolls into view (audit 2026-12-04, m2).
  const loadCampaigns = useCallback(async (background = false) => {
    if (!background) setCampaigns({ status: 'loading' });
    const r = await scratchRedeemApi.campaigns();
    if (!r.ok) {
      if (!background) setCampaigns({ status: 'error', message: r.message });
      else setHeldRefreshError(r.message);
      return;
    }
    setHeldRefreshError(null);
    const list = r.data.campaigns;
    setCampaigns({ status: 'ready', data: list });
    // One-time migration of the old Redeem-only key → the portal key (announces it, so the header follows).
    rememberedCampaign();
  }, []);

  useEffect(() => {
    void loadCampaigns();
  }, [loadCampaigns]);

  const campaign = page.campaign;
  const heldTotal = campaign ? campaign.clubs.reduce((s, c) => s + c.held, 0) : 0;

  // "Latest request wins" for My redemptions: a reload (campaign switch, after a submit / resend) and "Show more"
  // share one guard, so a slow older reply never overwrites the newer list.
  const beginMine = useLatestRequest();
  const loadMine = useCallback(
    async (id: string) => {
      if (!id) return;
      const req = beginMine();
      setMine({ status: 'loading' });
      setMineMore({ busy: false, error: null });
      const r = await scratchRedeemApi.mine(id);
      if (!req.isLatest()) return;
      setMine(r.ok ? { status: 'ready', data: r.data } : { status: 'error', message: r.message });
    },
    [beginMine],
  );
  const loadMoreMine = async () => {
    if (!campaignId || mine.status !== 'ready' || !mine.data.nextCursor || mineMore.busy) return;
    const req = beginMine();
    setMineMore({ busy: true, error: null });
    const r = await scratchRedeemApi.mine(campaignId, mine.data.nextCursor);
    if (!req.isLatest()) return; // the list was reloaded meanwhile — this page belongs to the old list
    if (!r.ok) return setMineMore({ busy: false, error: r.message });
    setMine((s) => (s.status === 'ready' ? { status: 'ready', data: { items: appendUnique(s.data.items, r.data.items, (i) => i.id), nextCursor: r.data.nextCursor } } : s));
    setMineMore({ busy: false, error: null });
  };

  useEffect(() => {
    if (campaignId) void loadMine(campaignId);
  }, [campaignId, loadMine]);

  useEffect(() => {
    if (cooldown <= 0) return;
    const t = setTimeout(() => setCooldown((c) => c - 1), 1000);
    return () => clearTimeout(t);
  }, [cooldown]);

  // "Latest request wins" for the outlet lookup and the card check (auto + button share one guard each). A reset
  // starts a new "request" too, so a reply still in flight for the old input is dropped and never leaves the
  // spinner stuck.
  const beginLookup = useLatestRequest();
  const beginQuote = useLatestRequest();

  // ── resets (D7: a change upstream clears everything downstream) ──
  const clearQuote = () => {
    beginQuote();
    setQuoteBusy(false);
    setQuote(null);
    setQuoteError(null);
    setSubmitError(null);
    setRequestKey(newRequestKey());
  };
  const clearOtp = () => {
    setOtpSentTo(null);
    setOtpTestNote(null);
    setOtp('');
    setOtpRef(null);
    setOtpError(null);
    clearQuote();
  };
  // Another outlet → its own cases (S2, audit 2026-12-07): outlet A's cases must never be offered for outlet B.
  // (Only the same-outlet "verify the OTP again" path, clearOtp, keeps the cases.)
  const clearOutlet = () => {
    beginLookup();
    setLookupBusy(false);
    setLookup(null);
    setLookupError(null);
    setLookupWasAuto(false);
    setOutletName('');
    setMobile('');
    setCases('');
    clearOtp();
  };
  const startOver = () => {
    setOutletCode('');
    clearOutlet();
    setResult(null);
  };

  // A campaign switch (header) starts the form over — never carry an outlet / OTP / cases into another campaign.
  const shownCampaign = useRef('');
  useEffect(() => {
    if (shownCampaign.current && shownCampaign.current !== campaignId) startOver();
    shownCampaign.current = campaignId;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only on a campaign change
  }, [campaignId]);

  const code = outletCode.trim();
  const mobileOk = normaliseMobile(mobile);

  // What the form says RIGHT NOW — read by an answer when it arrives (refs, not the render it was asked in).
  const current = useRef({ campaignId: '', code: '', mobile: null as string | null, cases: '' });
  current.current = { campaignId, code, mobile: mobileOk, cases: cases.trim() };
  const seq = useRef({ otp: 0 });
  type Asked = { campaignId: string; code: string; mobile?: string | null; cases?: string };
  const stillAsked = (a: Asked) =>
    current.current.campaignId === a.campaignId &&
    current.current.code === a.code &&
    (a.mobile === undefined || current.current.mobile === a.mobile) &&
    (a.cases === undefined || current.current.cases === a.cases);

  const doLookup = async (auto = false) => {
    if (!campaign || !code) return;
    const req = beginLookup();
    const asked: Asked = { campaignId: campaign.id, code };
    setLookupBusy(true);
    setLookupError(null);
    const r = await scratchOutletsApi.lookup(campaign.id, code);
    if (!req.isLatest()) return; // a newer lookup (or a reset) started meanwhile
    setLookupBusy(false);
    if (!stillAsked(asked)) return; // the rep typed another outlet ID meanwhile
    if (!r.ok) {
      setLookup(null);
      setLookupError(r.status === 429 ? tooManyChecks('Look up') : r.message);
      return;
    }
    setLookupWasAuto(auto);
    setLookup(r.data);
    setOutletName(r.data.name ?? '');
    // The OTP must go to the registered list mobile — pre-fill it (still editable; the server re-checks it).
    if (r.data.hasListMobile && r.data.listMobile) setMobile(r.data.listMobile);
  };

  const sendOtp = async () => {
    if (!campaign || !lookup || !mobileOk) return;
    const n = ++seq.current.otp;
    const asked: Asked = { campaignId: campaign.id, code, mobile: mobileOk };
    setOtpBusy(true);
    setOtpError(null);
    const r = await scratchRedeemApi.sendOtp(campaign.id, { outletCode: code, mobile: mobileOk });
    if (n !== seq.current.otp) return;
    setOtpBusy(false);
    if (!stillAsked(asked)) return; // outlet or number changed meanwhile — this OTP is for something else
    if (!r.ok) {
      setOtpError(r.message);
      return;
    }
    setOtpSentTo(r.data.mobile);
    setOtpTestNote(r.data.sent === false || r.data.testMode ? (r.data.message?.trim() || 'No SMS was sent.') : null);
    setOtpRef(null);
    setOtp('');
    setCooldown(r.data.resendAfterSeconds);
  };

  const verifyOtp = async () => {
    if (!campaign || !mobileOk) return;
    const n = ++seq.current.otp;
    const asked: Asked = { campaignId: campaign.id, code, mobile: mobileOk };
    setOtpBusy(true);
    setOtpError(null);
    const r = await scratchRedeemApi.verifyOtp(campaign.id, { outletCode: code, mobile: mobileOk, otp: otp.trim() });
    if (n !== seq.current.otp) return;
    setOtpBusy(false);
    if (!stillAsked(asked)) return;
    if (!r.ok) {
      setOtpError(r.message);
      return;
    }
    setOtpRef(r.data.otpRef);
  };

  const checkCards = async () => {
    if (!campaign || !mobileOk || casesProblem(cases)) return;
    const req = beginQuote();
    const asked: Asked = { campaignId: campaign.id, code, mobile: mobileOk, cases: cases.trim() };
    setQuoteBusy(true);
    setQuoteError(null);
    setQuote(null);
    const r = await scratchRedeemApi.quote(campaign.id, { outletCode: code, mobile: mobileOk, cumulativeCases: cases.trim() });
    if (!req.isLatest()) return; // a newer check (or a reset) started meanwhile
    setQuoteBusy(false);
    if (!stillAsked(asked)) return; // cases / outlet / mobile changed meanwhile — check again
    if (!r.ok) setQuoteError(r.status === 429 ? tooManyChecks('Check cards') : r.message);
    else setQuote(r.data);
  };

  // ── automatic look-up / card check (R1, R2) — the buttons stay as retry ──
  const formOpen = !!campaign && !!campaign.live && heldTotal > 0 && !result;
  const autoRef = useRef({ doLookup, checkCards });
  autoRef.current = { doLookup, checkCards };

  // Outlet: once the rep pauses typing. Not again after an answer or a failure for the same ID (Look up = retry);
  // never while a lookup is already running (a manual Look up cancels the pending timer via `lookupBusy`).
  const autoLookupDue = formOpen && !!code && !lookup && !lookupError && !lookupBusy;
  useEffect(() => {
    if (!autoLookupDue) return;
    const t = setTimeout(() => void autoRef.current.doLookup(true), LOOKUP_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [autoLookupDue, code, campaignId]);

  // Cards: once the cases are a valid number and the rep pauses. Not again after an answer / refusal / failure for
  // the same cases ("Check cards" = retry).
  const casesNow = cases.trim();
  // Only once the cases are above the outlet's known total — typing "125" over 100 passes "1" and "12" without a red
  // refusal (UI/UX audit 2026-12-07); "Check cards" still checks any value on demand.
  const aboveKnownTotal = !!lookup && Number(casesNow) > Number(lookup.cumulativeCases);
  const autoQuoteDue =
    formOpen && !!otpRef && !!mobileOk && !!casesNow && !casesProblem(cases) && aboveKnownTotal && !quote && !quoteError && !quoteBusy;
  useEffect(() => {
    if (!autoQuoteDue) return;
    const t = setTimeout(() => void autoRef.current.checkCards(), QUOTE_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [autoQuoteDue, casesNow, otpRef]);

  const submit = async () => {
    if (!campaign || !mobileOk || !otpRef || !quote?.ok) return;
    setSubmitBusy(true);
    setSubmitError(null);
    const typed = outletName.trim();
    const r = await scratchRedeemApi.redeem(campaign.id, {
      idempotencyKey: requestKey,
      outletCode: code,
      ...(lookup?.nameLocked || !typed ? {} : { outletName: typed }),
      mobile: mobileOk,
      otpRef,
      cumulativeCases: cases.trim(),
    });
    setSubmitBusy(false);
    if (current.current.campaignId !== campaign.id) {
      // The campaign was switched (header) while this was sending — its form is gone; only refresh the figures.
      void loadCampaigns(true);
      if (r.ok) void refreshMe();
      return;
    }
    if (!r.ok) {
      const expired = OTP_EXPIRED_RE.test(r.message);
      if (expired || OTP_USED_RE.test(r.message)) {
        // The verification can't be used any more: reset step 2 for the SAME number (mobile kept) so Send OTP /
        // Verify are offered again right there — the rep does not have to find "Change number".
        clearOtp();
        setCooldown(0);
        setOtpError(
          `${expired ? OTP_EXPIRED_COPY : `${r.message} Send a new OTP to the same number.`} Your cases are kept — the cards are checked again once you verify.`,
        );
        // The Submit button just disappeared: take the rep to the message (audit 2026-12-04, m1).
        requestAnimationFrame(() => otpErrorRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'center' }));
        return;
      }
      setSubmitError(r.message);
      return;
    }
    setResult(r.data);
    void loadCampaigns(true);
    void loadMine(campaign.id);
    void refreshMe(); // S3: "cards in hand" on Home / the shell come from /scratch/me — never stale after a redeem
  };

  const doResend = async () => {
    if (!resendFor) return;
    setResendBusy(true);
    const label = `${resendFor.outletName ?? resendFor.outletCode} (${resendFor.outletCode}, ref ${resendFor.ref})`;
    const askedIn = current.current.campaignId;
    const r = await scratchRedeemApi.resend(resendFor.id);
    setResendBusy(false);
    if (current.current.campaignId !== askedIn) {
      // Switched campaign meanwhile: the outcome belongs to the other campaign's list — don't show it in this one.
      setResendFor(null);
      return;
    }
    setResendOutcome(
      r.ok
        ? { id: resendFor.id, label, ok: true, messages: r.data.messages, allSent: r.data.allSent, anySent: r.data.anySent }
        : { id: resendFor.id, label, ok: false, message: r.message },
    );
    setResendFor(null);
    if (askedIn) void loadMine(askedIn);
    if (result && r.ok && result.redemption.id === r.data.redemption.id) {
      setResult({ ...result, redemption: r.data.redemption, messages: r.data.messages, allSent: r.data.allSent, anySent: r.data.anySent, failures: r.data.failures });
    }
  };

  const casesErr = cases ? casesProblem(cases) : null;
  const live = !!campaign?.live;

  const campaignOptions = useMemo(() => (campaigns.status === 'ready' ? campaigns.data : []), [campaigns]);

  return (
    <div className="max-w-3xl mx-auto space-y-6">
      <div>
        <h1 className="text-xl font-semibold text-gray-900">Redeem to an outlet</h1>
        <p className="text-sm text-gray-600 mt-1">Give your scratch cards to an outlet. The outlet gets a link on WhatsApp and SMS to scratch them.</p>
      </div>

      {campaigns.status === 'loading' && (
        <p role="status" className="text-sm text-gray-500">
          <Loader2 className="w-4 h-4 animate-spin inline mr-2" aria-hidden="true" />
          Loading campaigns…
        </p>
      )}
      {campaigns.status === 'error' && <ErrorBox message={campaigns.message} onRetry={loadCampaigns} />}
      {campaigns.status === 'ready' && campaignOptions.length === 0 && (
        <p className="text-sm text-gray-600">There are no scratch-card campaigns for your brand yet.</p>
      )}

      {campaign && (
        <p className="text-sm text-gray-700" data-testid="redeem-campaign">
          Campaign: <span className="font-semibold text-gray-900">{campaign.name}</span> ({campaign.code}){campaign.live ? '' : ' — closed'}
        </p>
      )}
      <CampaignFallbackNote notice={page.notice} />

      {/* R4: big per-club "cards you have" tiles (old app), from the same clubs[].held data. */}
      {campaign && campaign.clubs.length > 0 && (
        <section aria-labelledby="redeem-in-hand" className="space-y-2">
          <h2 id="redeem-in-hand" className="text-sm font-semibold text-gray-900">
            Cards in hand
          </h2>
          <ul className="grid grid-cols-2 sm:grid-cols-3 gap-2" aria-label="Cards in hand per club">
            {campaign.clubs.map((k) => (
              <li
                key={k.id}
                data-testid="held-tile"
                className={`min-w-0 rounded-lg border px-3 py-3 ${k.held > 0 ? 'border-blue-200 bg-blue-50 text-blue-900' : 'border-gray-200 bg-gray-50 text-gray-600'}`}
              >
                <p className="text-sm font-medium break-words">{k.name}</p>
                <p className="text-3xl font-bold leading-tight tabular-nums">{k.held.toLocaleString('en-IN')}</p>
                <p className="text-xs">in hand</p>
              </li>
            ))}
          </ul>
          {heldRefreshError && (
            <p role="status" data-testid="held-refresh-failed" className="flex flex-wrap items-center gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              Couldn&apos;t refresh your cards ({heldRefreshError}).
              <button type="button" className="min-h-11 sm:min-h-0 font-medium underline" onClick={() => void loadCampaigns(true)}>
                Retry
              </button>
            </p>
          )}
        </section>
      )}

      {campaign && !live && <ErrorBox message={`${campaign.closedReason ?? 'This campaign is closed.'} You can't redeem cards in it.`} />}
      {campaign && live && heldTotal === 0 && (
        <InfoBox testId="no-cards">No cards in hand for this campaign. Ask your manager to allocate cards before redeeming.</InfoBox>
      )}

      {campaign && live && heldTotal > 0 && !result && (
        <Card>
          <CardHeader>
            <CardTitle>New redemption</CardTitle>
            <CardDescription>Fill the steps in order. Nothing is given until you press Submit.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-6">
            {/* Step 1 — outlet */}
            <section aria-labelledby="step-outlet" className="space-y-2">
              <h2 id="step-outlet" className="text-sm font-semibold text-gray-900">
                1. Outlet
              </h2>
              <form
                className="flex gap-2 items-end"
                aria-label="Look up the outlet"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!code || lookupBusy) return; // Enter while a lookup is running does not send a second one
                  void doLookup();
                }}
              >
                <div className="flex-1">
                  <Input
                    label="Outlet ID"
                    id="redeem-outlet-id"
                    value={outletCode}
                    disabled={submitBusy}
                    autoComplete="off"
                    onChange={(e) => {
                      setOutletCode(e.target.value);
                      clearOutlet();
                    }}
                    placeholder={campaign.outletIdHint ?? undefined}
                  />
                </div>
                <Button type="submit" variant="outline" disabled={!code || lookupBusy || submitBusy} loading={lookupBusy}>
                  Look up
                </Button>
              </form>
              {campaign.outletIdHint && <p className="text-xs text-gray-500">Format: {campaign.outletIdHint}</p>}
              {lookupBusy && (
                <p role="status" className="text-sm text-gray-600" data-testid="lookup-busy">
                  <Loader2 className="w-4 h-4 animate-spin inline mr-2" aria-hidden="true" />
                  Finding the outlet…
                </p>
              )}
              <div aria-live="polite" className="space-y-2">
              {lookupError && <ErrorBox message={lookupError} />}
              {/* An AUTOMATIC look-up of a half-typed ID is not an error: grey hint; red only after "Look up". */}
              {lookup && !lookup.format.ok && !lookup.exists && (lookupWasAuto ? (
                <p className="text-sm text-gray-600" data-testid="lookup-format-hint">{lookup.format.reason ?? 'This outlet ID does not match the campaign format.'}</p>
              ) : (
                <ErrorBox message={lookup.format.reason ?? 'This outlet ID does not match the campaign format.'} />
              ))}
              {/* A NEW outlet found only by the automatic look-up may be a half-typed ID — ask for "Look up" first. */}
              {lookup && !lookup.exists && lookup.format.ok && lookupWasAuto && (
                <p className="text-sm text-gray-600" data-testid="lookup-new-confirm">
                  No outlet with this ID yet. Finish typing the ID, then press Look up to add it as a new outlet.
                </p>
              )}
              {lookup && (lookup.exists || (lookup.format.ok && !lookupWasAuto)) && (
                <div className="rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-sm space-y-1" data-testid="outlet-summary">
                  <div className="flex flex-wrap gap-2 items-center">
                    {lookup.inList ? <Badge variant="success">In the outlet list</Badge> : <Badge variant="warning">Not in list</Badge>}
                    {!lookup.exists && <span className="text-gray-600">New outlet — it will be added as “not in list”.</span>}
                    {lookup.club && <Badge variant="info">Club: {lookup.club.name}</Badge>}
                    {lookup.exists && (
                      <span className="text-gray-600">
                        {lookup.cumulativeCases} cases so far · {cardsWord(lookup.cardsIssued)} given
                        {lookup.capPerOutlet != null ? ` of ${lookup.capPerOutlet}` : ''}
                      </span>
                    )}
                  </div>
                  {lookup.hasListMobile && (
                    <p className="text-gray-700">
                      <Lock className="w-3.5 h-3.5 inline mr-1" aria-hidden="true" />
                      Registered mobile {lookup.listMobile} — the OTP must go to that number.
                    </p>
                  )}
                  {!lookup.hasListMobile && lookup.boundMobile && (
                    <p className="text-gray-700">Linked to mobile {lookup.boundMobile} for this campaign.</p>
                  )}
                  {lookup.nameLocked ? (
                    <p className="text-gray-900">
                      <Lock className="w-3.5 h-3.5 inline mr-1" aria-hidden="true" />
                      {lookup.name}
                    </p>
                  ) : (
                    <Input label="Outlet name (optional)" id="redeem-outlet-name" value={outletName} disabled={submitBusy} onChange={(e) => setOutletName(e.target.value)} maxLength={60} />
                  )}
                </div>
              )}
              </div>
            </section>

            {/* Step 2 — mobile + OTP */}
            {lookup && (lookup.exists || (lookup.format.ok && !lookupWasAuto)) && (
              <section aria-labelledby="step-otp" className="space-y-2">
                <h2 id="step-otp" className="text-sm font-semibold text-gray-900">
                  2. Outlet mobile
                </h2>
                <div className="flex gap-2 items-end">
                  <div className="flex-1">
                    <Input
                      label="Outlet mobile number"
                      id="redeem-mobile"
                      inputMode="numeric"
                      value={mobile}
                      disabled={!!otpRef || submitBusy}
                      onChange={(e) => {
                        setMobile(e.target.value);
                        clearOtp();
                      }}
                      error={mobile && !mobileOk ? 'Enter a 10-digit mobile number.' : undefined}
                    />
                  </div>
                  <Button type="button" variant="outline" onClick={sendOtp} disabled={!mobileOk || otpBusy || cooldown > 0 || !!otpRef} loading={otpBusy && !otpSentTo}>
                    {otpRef ? 'Verified' : otpSentTo ? (cooldown > 0 ? `Resend in ${cooldown}s` : 'Resend OTP') : 'Send OTP'}
                  </Button>
                </div>
                {otpSentTo && !otpRef && otpTestNote && (
                  <div role="status" data-testid="otp-test-mode" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
                    <div>
                      <p className="font-medium">{otpTestNote}</p>
                      <p>No SMS went to {otpSentTo} — this is a test server. Enter the test OTP below.</p>
                    </div>
                  </div>
                )}
                {otpSentTo && !otpRef && (
                  <form
                    className="flex gap-2 items-end"
                    aria-label="Verify the OTP"
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (otpBusy || !/^\d{4,8}$/.test(otp.trim())) return; // no double verify on Enter
                      void verifyOtp();
                    }}
                  >
                    <div className="flex-1">
                      <Input label={otpTestNote ? `Test OTP for ${otpSentTo}` : `OTP sent to ${otpSentTo}`} id="redeem-otp" inputMode="numeric" autoComplete="one-time-code" value={otp} onChange={(e) => setOtp(e.target.value)} maxLength={8} />
                    </div>
                    <Button type="submit" disabled={!/^\d{4,8}$/.test(otp.trim()) || otpBusy} loading={otpBusy}>
                      Verify
                    </Button>
                  </form>
                )}
                {otpRef && (
                  <p role="status" className="text-sm text-green-700">
                    <CheckCircle2 className="w-4 h-4 inline mr-1" aria-hidden="true" />
                    Mobile verified.{' '}
                    <button type="button" className="underline" onClick={clearOtp}>
                      Change number
                    </button>
                  </p>
                )}
                {otpError && (
                  <div ref={otpErrorRef}>
                    <ErrorBox message={otpError} />
                  </div>
                )}
              </section>
            )}

            {/* Step 3 — cases + quote */}
            {otpRef && (
              <section aria-labelledby="step-cases" className="space-y-2">
                <h2 id="step-cases" className="text-sm font-semibold text-gray-900">
                  3. Cases sold
                </h2>
                <div className="flex gap-2 items-end">
                  <div className="flex-1">
                    <Input
                      label="Cumulative cases sold (this campaign)"
                      id="redeem-cases"
                      inputMode="decimal"
                      value={cases}
                      disabled={submitBusy}
                      onChange={(e) => {
                        setCases(e.target.value);
                        clearQuote();
                      }}
                      error={casesErr ?? undefined}
                      aria-describedby="redeem-cases-help"
                    />
                  </div>
                  <Button variant="outline" onClick={checkCards} disabled={!cases || !!casesErr || quoteBusy || submitBusy} loading={quoteBusy}>
                    Check cards
                  </Button>
                </div>
                <p id="redeem-cases-help" className="text-xs text-gray-600" data-testid="cases-help">
                  The outlet&apos;s total cases so far in this campaign
                  {lookup ? ` — must be more than ${lookup.cumulativeCases}` : ''}.
                </p>
                <div aria-live="polite" className="space-y-2">
                  {quoteBusy && (
                    <p className="text-sm text-gray-600" data-testid="quote-busy">
                      <Loader2 className="w-4 h-4 animate-spin inline mr-2" aria-hidden="true" />
                      Checking cards…
                    </p>
                  )}
                  {quote && quote.ok && (
                    <div className="rounded-lg border border-blue-200 bg-blue-50 px-3 py-3 text-sm text-blue-900 space-y-2" data-testid="quote">
                      {/* R3: the two numbers the rep needs, big and labelled; every other fact small underneath. */}
                      <dl className="grid grid-cols-2 gap-2">
                        <div className="min-w-0 rounded-md bg-white/70 px-3 py-2">
                          <dt className="text-xs font-medium uppercase tracking-wide">Club</dt>
                          <dd className="text-lg sm:text-2xl font-bold leading-tight break-words" data-testid="quote-club">
                            {quote.club?.name ?? '—'}
                          </dd>
                        </div>
                        <div className="min-w-0 rounded-md bg-white/70 px-3 py-2">
                          <dt className="text-xs font-medium uppercase tracking-wide">Cards now</dt>
                          <dd className="text-lg sm:text-2xl font-bold leading-tight tabular-nums" data-testid="quote-cards">
                            {(quote.cardCount ?? 0).toLocaleString('en-IN')}
                          </dd>
                        </div>
                      </dl>
                      <p className="text-xs" data-testid="quote-detail">
                        {cardsWord(quote.cardCount ?? 0)} for this outlet now · cases {quote.casesBefore} → {quote.casesAfter} · earns {quote.entitlement} in total,{' '}
                        {quote.alreadyIssued} already given · you have {quote.youHold} in hand
                      </p>
                      {quote.limitedBy === 'OUTLET_CAP' && <p className="text-xs">Limited by the club cap of {quote.club?.capPerOutlet} cards per outlet.</p>}
                      {quote.limitedBy === 'MOBILE_CAP' && <p className="text-xs">Limited by the cap of {quote.club?.capPerOutlet} cards per mobile.</p>}
                    </div>
                  )}
                </div>
                {quoteError && <ErrorBox message={quoteError} />}
                {quote && !quote.ok && <ErrorBox message={quote.message ?? 'No cards can be given for these cases.'} />}
              </section>
            )}

            {/* Step 4 — submit */}
            {quote?.ok && (
              <section aria-labelledby="step-submit" className="space-y-2">
                <h2 id="step-submit" className="text-sm font-semibold text-gray-900">
                  4. Give the cards
                </h2>
                {/* R5 (old app): say it BEFORE the rep gives the cards. */}
                <InfoBox testId="redeem-warning">{GIVEN_FOR_GOOD_COPY}</InfoBox>
                <Button onClick={submit} disabled={submitBusy} loading={submitBusy} className="min-h-11 w-full sm:w-auto">
                  <Send className="w-4 h-4 mr-1" aria-hidden="true" />
                  Submit and send the link
                </Button>
                {submitError && <ErrorBox message={submitError} />}
              </section>
            )}
          </CardContent>
        </Card>
      )}

      {result && (
        <div ref={resultRef} tabIndex={-1} aria-live="polite" className="outline-none scroll-mt-32">
        <Card>
          <CardHeader>
            <CardTitle>
              {cardsWord(result.redemption.cardCount)} ({result.redemption.club.name}) given to {result.redemption.outletName ?? result.redemption.outletCode}
            </CardTitle>
            <CardDescription>
              Ref {result.redemption.ref} · mobile {result.redemption.mobile}
              {result.redemption.inList ? '' : ' · not in list'}
              {result.replayed ? ' · this redemption was already saved — showing it again' : ''}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <DeliveryResult result={result} />
            <div className="flex flex-wrap gap-2">
              {!result.allSent && (
                <Button variant="outline" onClick={() => setResendFor(result.redemption)}>
                  Send a new link
                </Button>
              )}
              <Button onClick={startOver}>Redeem another outlet</Button>
            </div>
          </CardContent>
        </Card>
        </div>
      )}

      {campaign && (
        <Card>
          <CardHeader>
            <CardTitle>My redemptions</CardTitle>
            <CardDescription>Amounts stay hidden until the outlet scratches.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            {resendOutcome && !resendOutcome.ok && <ErrorBox message={`New link for ${resendOutcome.label} was not sent: ${resendOutcome.message}`} />}
            {resendOutcome && resendOutcome.ok && (
              <div className="space-y-1" data-testid="resend-outcome">
                <p className="text-sm font-medium text-gray-900">New link for {resendOutcome.label}</p>
                <DeliveryResult result={resendOutcome} />
              </div>
            )}
            {mine.status === 'loading' && <p className="text-sm text-gray-500">Loading…</p>}
            {mine.status === 'error' && <ErrorBox message={mine.message} onRetry={() => loadMine(campaign.id)} />}
            {mine.status === 'ready' && mine.data.items.length === 0 && <p className="text-sm text-gray-600">No redemptions yet.</p>}
            {mine.status === 'ready' && mine.data.items.length > 0 && (
              <ul className="divide-y divide-gray-100" aria-label="My redemptions">
                {mine.data.items.map((r) => {
                  const st = rowStatus(r, { closed: !live });
                  const anyFailed = r.delivery.length === 0 || r.delivery.some((d) => deliveryTone(d.status) === 'danger');
                  return (
                  <li key={r.id} className="py-2 text-sm flex flex-wrap items-center gap-2 justify-between">
                    <div className="min-w-0">
                      <p className="font-medium text-gray-900">
                        {r.outletName ?? r.outletCode} <span className="text-gray-500 font-normal">({r.outletCode})</span>
                        {!r.inList && (
                          <Badge variant="warning" className="ml-2">
                            Not in list
                          </Badge>
                        )}
                      </p>
                      <p className="text-gray-600">
                        {r.ref} · {r.club.name} · {cardsWord(r.cardCount)} · {r.mobile} · {PROGRESS_LABEL[r.outletProgress]}
                      </p>
                      {/* R9: ONE plain status for the rep; the per-channel detail stays visible (smaller) under it. */}
                      <p className={`mt-1 font-semibold ${STATUS_CLS[st.tone]}`} data-testid="row-status">
                        {st.tone === 'success' ? (
                          <CheckCircle2 className="w-4 h-4 inline mr-1 -mt-0.5" aria-hidden="true" />
                        ) : st.tone === 'danger' ? (
                          <AlertTriangle className="w-4 h-4 inline mr-1 -mt-0.5" aria-hidden="true" />
                        ) : null}
                        {st.label}
                      </p>
                      {st.note && <p className="text-xs text-gray-600">{st.note}</p>}
                      <details className="mt-1 text-xs" open={anyFailed} data-testid="delivery-details">
                        <summary className="cursor-pointer text-gray-600">Delivery details</summary>
                        <div className="flex flex-wrap gap-1 mt-1" aria-label="Per-channel delivery">
                          {r.delivery.length === 0 && <Badge variant="danger">No link message recorded</Badge>}
                          {r.delivery.map((d) => (
                            <Badge key={d.channel} variant={deliveryTone(d.status)} title={d.error ?? undefined}>
                              {CHANNEL_LABEL[d.channel]}: {deliveryText(d)}
                            </Badge>
                          ))}
                        </div>
                      </details>
                    </div>
                    {r.outletProgress !== 'SCRATCHED' && live && (
                      <Button
                        size="sm"
                        className="min-h-11 sm:min-h-0"
                        variant={needsResend(r) ? 'primary' : 'outline'}
                        onClick={() => setResendFor(r)}
                      >
                        Send a new link
                      </Button>
                    )}
                  </li>
                  );
                })}
              </ul>
            )}
            {mine.status === 'ready' && mine.data.items.length > 0 && (
              <p className="text-xs text-gray-600" role="status">
                Showing {mine.data.items.length.toLocaleString('en-IN')} redemption{mine.data.items.length === 1 ? '' : 's'}
                {mine.data.nextCursor ? ' — there are more' : ' — all shown'}
              </p>
            )}
            {mineMore.error && <ErrorBox message={`Could not load more redemptions: ${mineMore.error}`} onRetry={() => void loadMoreMine()} />}
            {mine.status === 'ready' && mine.data.nextCursor && (
              <Button type="button" variant="outline" size="sm" onClick={() => void loadMoreMine()} disabled={mineMore.busy} loading={mineMore.busy}>
                Show more
              </Button>
            )}
          </CardContent>
        </Card>
      )}

      <Modal
        open={!!resendFor}
        // Closable even while sending (a stalled network must not trap the rep — audit 2026-12-04, m3): the outcome
        // still lands in the banner above My redemptions when the reply comes.
        onOpenChange={(o) => !o && setResendFor(null)}
        title="Send a new link?"
        description={
          resendFor
            ? `To ${resendFor.outletName ?? resendFor.outletCode} (${resendFor.outletCode}, ref ${resendFor.ref}) on ${resendFor.mobile}. The outlet's current link will stop working. A new link goes out on WhatsApp and SMS.`
            : undefined
        }

      >
        <div className="flex justify-end gap-2 pt-2">
          <Button variant="outline" onClick={() => setResendFor(null)}>
            {resendBusy ? 'Close (still sending — the result shows below)' : 'Cancel'}
          </Button>
          <Button onClick={doResend} loading={resendBusy} disabled={resendBusy}>
            Send new link
          </Button>
        </div>
      </Modal>
    </div>
  );
}
