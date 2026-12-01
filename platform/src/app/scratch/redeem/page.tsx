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
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Loader2, Lock, Send } from 'lucide-react';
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
  needsResend,
  newRequestKey,
  normaliseMobile,
  PROGRESS_LABEL,
  rememberCampaign,
  rememberedCampaign,
  scratchRedeemApi,
  statusLabel,
  type MessageOutcome,
  type RedeemCampaign,
  type RedeemQuote,
  type RedeemResult,
  type RedemptionView,
} from '@/lib/scratch/redeem';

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

function deliveryVariant(status: string): 'success' | 'danger' | 'warning' {
  if (status === 'SENT') return 'success';
  if (status === 'QUEUED') return 'warning';
  return 'danger';
}

export default function ScratchRedeemPage() {
  const [campaigns, setCampaigns] = useState<Load<RedeemCampaign[]>>({ status: 'loading' });
  const [campaignId, setCampaignId] = useState<string>('');

  // Step 1 — outlet
  const [outletCode, setOutletCode] = useState('');
  const [lookup, setLookup] = useState<ScratchOutletLookup | null>(null);
  const [lookupBusy, setLookupBusy] = useState(false);
  const [lookupError, setLookupError] = useState<string | null>(null);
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
  // My redemptions
  const [mine, setMine] = useState<Load<{ items: RedemptionView[]; nextCursor: string | null }>>({ status: 'loading' });
  const [resendFor, setResendFor] = useState<RedemptionView | null>(null);
  const [resendBusy, setResendBusy] = useState(false);
  const [resendOutcome, setResendOutcome] = useState<{ id: string; ok: true; messages: MessageOutcome[]; allSent: boolean; anySent: boolean } | { id: string; ok: false; message: string } | null>(null);

  const loadCampaigns = useCallback(async () => {
    setCampaigns({ status: 'loading' });
    const r = await scratchRedeemApi.campaigns();
    if (!r.ok) {
      setCampaigns({ status: 'error', message: r.message });
      return;
    }
    const list = r.data.campaigns;
    setCampaigns({ status: 'ready', data: list });
    setCampaignId((cur) => {
      if (cur && list.some((c) => c.id === cur)) return cur;
      const remembered = rememberedCampaign();
      if (remembered && list.some((c) => c.id === remembered)) return remembered;
      return list.find((c) => c.live)?.id ?? list[0]?.id ?? '';
    });
  }, []);

  useEffect(() => {
    void loadCampaigns();
  }, [loadCampaigns]);

  const campaign = campaigns.status === 'ready' ? (campaigns.data.find((c) => c.id === campaignId) ?? null) : null;
  const heldTotal = campaign ? campaign.clubs.reduce((s, c) => s + c.held, 0) : 0;

  const loadMine = useCallback(async (id: string) => {
    if (!id) return;
    setMine({ status: 'loading' });
    const r = await scratchRedeemApi.mine(id);
    setMine(r.ok ? { status: 'ready', data: r.data } : { status: 'error', message: r.message });
  }, []);

  useEffect(() => {
    if (campaignId) void loadMine(campaignId);
  }, [campaignId, loadMine]);

  useEffect(() => {
    if (cooldown <= 0) return;
    const t = setTimeout(() => setCooldown((c) => c - 1), 1000);
    return () => clearTimeout(t);
  }, [cooldown]);

  // ── resets (D7: a change upstream clears everything downstream) ──
  const clearQuote = () => {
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
  const clearOutlet = () => {
    setLookup(null);
    setLookupError(null);
    setOutletName('');
    setMobile('');
    clearOtp();
  };
  const startOver = () => {
    setOutletCode('');
    clearOutlet();
    setCases('');
    setResult(null);
  };

  const onCampaign = (id: string) => {
    setCampaignId(id);
    rememberCampaign(id);
    startOver();
  };

  const code = outletCode.trim();
  const mobileOk = normaliseMobile(mobile);

  // What the form says RIGHT NOW — read by an answer when it arrives (refs, not the render it was asked in).
  const current = useRef({ campaignId: '', code: '', mobile: null as string | null, cases: '' });
  current.current = { campaignId, code, mobile: mobileOk, cases: cases.trim() };
  const seq = useRef({ lookup: 0, otp: 0, quote: 0 });
  type Asked = { campaignId: string; code: string; mobile?: string | null; cases?: string };
  const stillAsked = (a: Asked) =>
    current.current.campaignId === a.campaignId &&
    current.current.code === a.code &&
    (a.mobile === undefined || current.current.mobile === a.mobile) &&
    (a.cases === undefined || current.current.cases === a.cases);

  const doLookup = async () => {
    if (!campaign || !code) return;
    const n = ++seq.current.lookup;
    const asked: Asked = { campaignId: campaign.id, code };
    setLookupBusy(true);
    setLookupError(null);
    const r = await scratchOutletsApi.lookup(campaign.id, code);
    if (n !== seq.current.lookup) return;
    setLookupBusy(false);
    if (!stillAsked(asked)) return; // the rep typed another outlet ID meanwhile
    if (!r.ok) {
      setLookup(null);
      setLookupError(r.message);
      return;
    }
    setLookup(r.data);
    setOutletName(r.data.name ?? '');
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
    const n = ++seq.current.quote;
    const asked: Asked = { campaignId: campaign.id, code, mobile: mobileOk, cases: cases.trim() };
    setQuoteBusy(true);
    setQuoteError(null);
    setQuote(null);
    const r = await scratchRedeemApi.quote(campaign.id, { outletCode: code, mobile: mobileOk, cumulativeCases: cases.trim() });
    if (n !== seq.current.quote) return;
    setQuoteBusy(false);
    if (!stillAsked(asked)) return; // cases / outlet / mobile changed meanwhile — check again
    if (!r.ok) setQuoteError(r.message);
    else setQuote(r.data);
  };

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
    if (!r.ok) {
      setSubmitError(r.message);
      return;
    }
    setResult(r.data);
    void loadCampaigns();
    void loadMine(campaign.id);
  };

  const doResend = async () => {
    if (!resendFor) return;
    setResendBusy(true);
    const r = await scratchRedeemApi.resend(resendFor.id);
    setResendBusy(false);
    setResendOutcome(r.ok ? { id: resendFor.id, ok: true, messages: r.data.messages, allSent: r.data.allSent, anySent: r.data.anySent } : { id: resendFor.id, ok: false, message: r.message });
    setResendFor(null);
    if (campaignId) void loadMine(campaignId);
    if (result && r.ok && result.redemption.id === r.data.redemption.id) {
      setResult({ ...result, redemption: r.data.redemption, messages: r.data.messages, allSent: r.data.allSent, anySent: r.data.anySent, failures: r.data.failures });
    }
  };

  const casesErr = cases ? casesProblem(cases) : null;
  const live = !!campaign?.live;

  const campaignOptions = useMemo(() => (campaigns.status === 'ready' ? campaigns.data : []), [campaigns]);

  return (
    <div className="max-w-3xl mx-auto px-4 py-6 space-y-6">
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

      {campaignOptions.length > 0 && (
        <div className="space-y-2">
          <label htmlFor="redeem-campaign" className="block text-sm font-medium text-gray-700">
            Campaign
          </label>
          <select
            id="redeem-campaign"
            className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
            value={campaignId}
            onChange={(e) => onCampaign(e.target.value)}
          >
            {campaignOptions.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name} ({c.code}){c.live ? '' : ' — closed'}
              </option>
            ))}
          </select>
          {campaign && (
            <div className="flex flex-wrap gap-2 text-sm text-gray-700">
              {campaign.clubs.map((k) => (
                <Badge key={k.id} variant={k.held > 0 ? 'info' : 'default'}>
                  {k.name}: you hold {k.held.toLocaleString('en-IN')}
                </Badge>
              ))}
            </div>
          )}
        </div>
      )}

      {campaign && !live && <ErrorBox message={`${campaign.closedReason ?? 'This campaign is closed.'} You can't redeem cards in it.`} />}
      {campaign && live && heldTotal === 0 && (
        <ErrorBox message="You hold no cards for this campaign. Ask your manager to allocate cards before redeeming." />
      )}

      {campaign && live && heldTotal > 0 && !result && (
        <Card>
          <CardHeader>
            <CardTitle>New redemption</CardTitle>
            <CardDescription>All four steps are checked again on the server when you submit.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-6">
            {/* Step 1 — outlet */}
            <section aria-labelledby="step-outlet" className="space-y-2">
              <h2 id="step-outlet" className="text-sm font-semibold text-gray-900">
                1. Outlet
              </h2>
              <div className="flex gap-2 items-end">
                <div className="flex-1">
                  <Input
                    label="Outlet ID"
                    id="redeem-outlet-id"
                    value={outletCode}
                    autoComplete="off"
                    onChange={(e) => {
                      setOutletCode(e.target.value);
                      clearOutlet();
                    }}
                    placeholder={campaign.outletIdHint ?? undefined}
                  />
                </div>
                <Button variant="outline" onClick={doLookup} disabled={!code || lookupBusy} loading={lookupBusy}>
                  Look up
                </Button>
              </div>
              {campaign.outletIdHint && <p className="text-xs text-gray-500">Format: {campaign.outletIdHint}</p>}
              {lookupError && <ErrorBox message={lookupError} />}
              {lookup && !lookup.format.ok && !lookup.exists && <ErrorBox message={lookup.format.reason ?? 'This outlet ID does not match the campaign format.'} />}
              {lookup && (lookup.exists || lookup.format.ok) && (
                <div className="rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-sm space-y-1" data-testid="outlet-summary">
                  <div className="flex flex-wrap gap-2 items-center">
                    {lookup.inList ? <Badge variant="success">In the outlet list</Badge> : <Badge variant="warning">Not in list</Badge>}
                    {!lookup.exists && <span className="text-gray-600">New outlet — it will be added as “not in list”.</span>}
                    {lookup.club && <Badge variant="info">Club: {lookup.club.name}</Badge>}
                    {lookup.exists && (
                      <span className="text-gray-600">
                        {lookup.cumulativeCases} cases so far · {lookup.cardsIssued.toLocaleString('en-IN')} card(s) given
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
                    <Input label="Outlet name (optional)" id="redeem-outlet-name" value={outletName} onChange={(e) => setOutletName(e.target.value)} maxLength={60} />
                  )}
                </div>
              )}
            </section>

            {/* Step 2 — mobile + OTP */}
            {lookup && (lookup.exists || lookup.format.ok) && (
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
                      disabled={!!otpRef}
                      onChange={(e) => {
                        setMobile(e.target.value);
                        clearOtp();
                      }}
                      error={mobile && !mobileOk ? 'Enter a 10-digit mobile number.' : undefined}
                    />
                  </div>
                  <Button variant="outline" onClick={sendOtp} disabled={!mobileOk || otpBusy || cooldown > 0 || !!otpRef} loading={otpBusy && !otpSentTo}>
                    {otpSentTo ? (cooldown > 0 ? `Resend in ${cooldown}s` : 'Resend OTP') : 'Send OTP'}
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
                  <div className="flex gap-2 items-end">
                    <div className="flex-1">
                      <Input label={otpTestNote ? `Test OTP for ${otpSentTo}` : `OTP sent to ${otpSentTo}`} id="redeem-otp" inputMode="numeric" autoComplete="one-time-code" value={otp} onChange={(e) => setOtp(e.target.value)} maxLength={8} />
                    </div>
                    <Button onClick={verifyOtp} disabled={!/^\d{4,8}$/.test(otp.trim()) || otpBusy} loading={otpBusy}>
                      Verify
                    </Button>
                  </div>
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
                {otpError && <ErrorBox message={otpError} />}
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
                      onChange={(e) => {
                        setCases(e.target.value);
                        clearQuote();
                      }}
                      error={casesErr ?? undefined}
                    />
                  </div>
                  <Button variant="outline" onClick={checkCards} disabled={!cases || !!casesErr || quoteBusy} loading={quoteBusy}>
                    Check cards
                  </Button>
                </div>
                {quoteError && <ErrorBox message={quoteError} />}
                {quote && !quote.ok && <ErrorBox message={quote.message ?? 'No cards can be given for these cases.'} />}
                {quote && quote.ok && (
                  <div className="rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-sm text-blue-900" data-testid="quote">
                    <p className="font-medium">
                      {quote.club?.name}: {quote.cardCount} card(s) for this outlet now
                    </p>
                    <p>
                      {quote.casesBefore} → {quote.casesAfter} cases · earns {quote.entitlement} in total, {quote.alreadyIssued} already given · you hold {quote.youHold}
                    </p>
                    {quote.limitedBy === 'OUTLET_CAP' && <p>Limited by the club cap of {quote.club?.capPerOutlet} cards per outlet.</p>}
                    {quote.limitedBy === 'MOBILE_CAP' && <p>Limited by the cap of {quote.club?.capPerOutlet} cards per mobile.</p>}
                  </div>
                )}
              </section>
            )}

            {/* Step 4 — submit */}
            {quote?.ok && (
              <section aria-labelledby="step-submit" className="space-y-2">
                <h2 id="step-submit" className="text-sm font-semibold text-gray-900">
                  4. Give the cards
                </h2>
                <Button onClick={submit} disabled={submitBusy} loading={submitBusy}>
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
        <Card>
          <CardHeader>
            <CardTitle>
              {result.redemption.cardCount} {result.redemption.club.name} card(s) given to {result.redemption.outletName ?? result.redemption.outletCode}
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
      )}

      {campaign && (
        <Card>
          <CardHeader>
            <CardTitle>My redemptions</CardTitle>
            <CardDescription>Amounts stay hidden until the outlet scratches.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            {resendOutcome && !resendOutcome.ok && <ErrorBox message={resendOutcome.message} />}
            {resendOutcome && resendOutcome.ok && <DeliveryResult result={resendOutcome} />}
            {mine.status === 'loading' && <p className="text-sm text-gray-500">Loading…</p>}
            {mine.status === 'error' && <ErrorBox message={mine.message} onRetry={() => loadMine(campaign.id)} />}
            {mine.status === 'ready' && mine.data.items.length === 0 && <p className="text-sm text-gray-600">No redemptions yet.</p>}
            {mine.status === 'ready' && mine.data.items.length > 0 && (
              <ul className="divide-y divide-gray-100" aria-label="My redemptions">
                {mine.data.items.map((r) => (
                  <li key={r.id} className="py-2 text-sm flex flex-wrap items-center gap-2 justify-between">
                    <div>
                      <p className="font-medium text-gray-900">
                        {r.outletName ?? r.outletCode} <span className="text-gray-500 font-normal">({r.outletCode})</span>
                        {!r.inList && (
                          <Badge variant="warning" className="ml-2">
                            Not in list
                          </Badge>
                        )}
                      </p>
                      <p className="text-gray-600">
                        {r.ref} · {r.club.name} · {r.cardCount} card(s) · {r.mobile} · {PROGRESS_LABEL[r.outletProgress]}
                      </p>
                      <div className="flex flex-wrap gap-1 mt-1">
                        {r.delivery.length === 0 && <Badge variant="danger">No link message recorded</Badge>}
                        {r.delivery.map((d) => (
                          <Badge key={d.channel} variant={deliveryVariant(d.status)} title={d.error ?? undefined}>
                            {CHANNEL_LABEL[d.channel]}: {statusLabel(d.status)}
                          </Badge>
                        ))}
                      </div>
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
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      )}

      <Modal
        open={!!resendFor}
        onOpenChange={(o) => !o && setResendFor(null)}
        title="Send a new link?"
        description={
          resendFor
            ? `To ${resendFor.outletName ?? resendFor.outletCode} (${resendFor.outletCode}, ref ${resendFor.ref}) on ${resendFor.mobile}. The outlet's current link will stop working. A new link goes out on WhatsApp and SMS.`
            : undefined
        }

      >
        <div className="flex justify-end gap-2 pt-2">
          <Button variant="outline" onClick={() => setResendFor(null)} disabled={resendBusy}>
            Cancel
          </Button>
          <Button onClick={doResend} loading={resendBusy} disabled={resendBusy}>
            Send new link
          </Button>
        </div>
      </Modal>
    </div>
  );
}
