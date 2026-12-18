"use client";

/**
 * /scratch/redeem — redeem scratch cards to an outlet (WP-W5, design §4.1–4.3, §6, §7.1). SALES only (OQ-3); the
 * backend re-checks everything (roles, tenant, live campaign, outlet-ID format, M4 list mobile, outlet↔mobile binding,
 * caps per outlet and per mobile, the rep's own held cards, the OTP itself).
 *
 * ONE screen (owner 2026-12-09, contract "Redeem one-screen"): every box is visible from the start —
 *   Outlet (live search by name or ID: "Name · ID · Beat"; a picked outlet shows its beat read-only; the last option
 *   "Not in the list — add “<typed>”" opens the new outlet's own boxes right there: mapping switch ON → Outlet name
 *   (pre-filled with the typed text) + Beat name, blank outlet ID; OFF → Outlet ID (pre-filled) + optional name)
 *   → Outlet mobile + Send OTP (the ONLY extra tap; enabled once the outlet + a valid mobile are there) → OTP box
 *   (disabled until sent; resend timer) → Cases (club + cards worked out live ~1 s after the cases stop changing, as
 *   soon as outlet + mobile are valid — no OTP needed) → "used for good" warning → Submit.
 * There is NO Verify button: Submit sends the OTP WITH the redemption (`otp`) and the server verifies it and gives the
 * cards in one go — all or nothing. Every problem is shown NEXT TO ITS BOX (client checks on Submit, and the server's
 * `details.field`); focus moves to the first box in error; everything typed is kept. Submit is double-tap safe (a busy
 * guard + the same idempotency key until something changes or the server definitely refused).
 * Changing the outlet clears the OTP and the card check (an OTP is for one outlet + number); picking ANOTHER outlet
 * also clears the cases and mobile (S2 — outlet A's cases must never be offered for outlet B); changing the mobile
 * clears the OTP and the card check (D7).
 * SALES never see an amount or the outlet link (design §8.2). Below the form: the rep's own redemptions with the
 * outlet's progress (Link sent / Opened / UPI given / Scratched) and a resend per row on WhatsApp / SMS / both (owner
 * 2026-12-07; every choice rotates the link — the old one stops on every channel). NO WhatsApp / SMS delivery status
 * anywhere on this screen (owner 2026-12-07: "It will create confusion") — the server never sends it to SALES; the
 * submit / resend just say which channel(s) the link went to.
 * Built from components/ui (D24 restyle via the shell's `.scratch-theme`).
 *
 * UI/UX audit 2026-12-09: a refused card check is never repeated by itself for the same outlet + mobile + cases (no
 * loop into 429); the resend cooldown belongs to the outlet + number it was sent to (another number → Send OTP at
 * once; a running gap always reads "Resend in Ns"); Submit runs / waits for the card check itself and is blocked while
 * it shows an error; mobile / cases are grey hints while typing, red after leaving the box or on Submit; a wiped OTP
 * says why; "Change outlet" keeps the current outlet until another is picked ("Keep …" / Escape go back); new outlet →
 * "Search again" → picking an existing outlet keeps the mobile + cases (same shop, now found in the list); the
 * registered mobile is shown once (lookup summary, in full); no club anywhere when the tier is hidden.
 *
 * Late answers (UI/UX audit): every lookup / send-OTP / quote is tagged with the outlet, mobile and cases it was asked
 * for; an answer that arrives after the rep changed any of them is dropped. Lookup and card check each also run under
 * a latest-request guard.
 *
 * Test server (audit 2026-11-30): with the fixed test OTP on, send-otp answers `{sent:false, testMode:true, message}` —
 * no SMS was sent. The page says so in amber (the server's message + "use the test OTP") instead of "OTP sent to …".
 *
 * Tier hidden (owner 2026-12-07): a tier-hidden rep sees ONE "Cards in hand" total and no club anywhere.
 */

import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Info,
  Loader2,
  Lock,
  Send,
} from "lucide-react";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Modal } from "@/components/ui/modal";
import {
  scratchOutletsApi,
  isLookupRefused,
  type ScratchOutletLookup,
} from "@/lib/scratch/outlets";
import {
  NEW_OUTLET_NO_ID,
  outletIdLine,
  outletListLabel,
} from "@/lib/scratch/outlet-id";
import {
  NEW_OUTLET_BEAT_MAX,
  FREE_OUTLET_NAME_INPUT_MAX,
  outletNameLength,
  outletNameMax,
  outletNameSlice,
  looksLikeOutletId,
  OutletSearchSelect,
  type OutletSearchSelection,
} from "../_components/outlet-search-select";
import {
  channelsText,
  errorField,
  newRequestKey,
  normaliseMobile,
  rememberedCampaign,
  rowStatus,
  tooManyChecks,
  scratchRedeemApi,
  type RedeemCampaign,
  type RedeemField,
  type RedeemQuote,
  type RedeemOutletTarget,
  type RedeemResult,
  type RedemptionView,
} from "@/lib/scratch/redeem";
import { appendUnique, useLatestRequest } from "@/lib/scratch/paging";
import {
  channelsOf,
  choiceWords,
  ResendButtons,
  resendConfirmText,
  resendConfirmTitle,
  type ResendChoice,
} from "../_components/resend-choice";
import {
  CampaignFallbackNote,
  usePageCampaign,
} from "../_components/scratch-shared";
import { useRefreshScratchMe, useScratchMe } from "@/lib/scratch/me";
import {
  centsOfDecimal,
  formatMeasure,
  measureInputCents,
  measureOf,
  measureProblem,
  normaliseMeasureInput,
} from "@/lib/scratch/measure";

/** "1 card" / "3 cards" (staging screen pass 2026-12-04: no more "card(s)"). */
const cardsWord = (n: number) =>
  `${n.toLocaleString("en-IN")} card${n === 1 ? "" : "s"}`;

/**
 * An older server (no `details.field`) refuses a used / expired OTP with these words — they belong next to the OTP.
 */
const OTP_EXPIRED_RE =
  /not verified \(or the OTP is older than|verify the OTP again/i;
const OTP_USED_RE = /OTP was already used for a redemption/i;

/** Pause after the last keystroke of a typed outlet ID (switch off, new outlet) before it is looked up (0.5 s). */
const LOOKUP_DEBOUNCE_MS = 500;
/** Pause after the last change to the cases before the cards are checked by itself (quote is 10/min per rep). */
const QUOTE_DEBOUNCE_MS = 1000;

const GIVEN_FOR_GOOD_COPY =
  "Cards you give are used up for good — even if the company later rejects this redemption, they do not come back to you.";

const STATUS_CLS: Record<"success" | "info" | "warning" | "danger", string> = {
  success: "text-green-800",
  info: "text-blue-800",
  warning: "text-amber-900",
  danger: "text-red-700",
};

/** The boxes on the form, in screen order — Submit focuses the first one in error. */
type Field = Exclude<RedeemField, "campaign">;
const FIELD_ORDER: readonly Field[] = [
  "outlet",
  "newOutletName",
  "newOutletBeat",
  "mobile",
  "otp",
  "cases",
];
type FieldErrors = Partial<Record<Field, string>>;

/** Element ids (labels, aria-describedby, focus). */
const IDS = {
  newCode: "redeem-outlet-id",
  newName: "redeem-outlet-name",
  newBeat: "redeem-outlet-beat",
  mobile: "redeem-mobile",
  sendOtp: "redeem-send-otp",
  otp: "redeem-otp",
  cases: "redeem-cases",
} as const;
const errId = (f: Field) => `redeem-${f}-error`;
const describedBy = (...ids: Array<string | null | false | undefined>) =>
  ids.filter(Boolean).join(" ") || undefined;

/** Collapse runs of spaces + trim (the server canonicalises the same way). */
const clean = (s: string) => s.replace(/\s+/g, " ").trim();

type Load<T> =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; data: T };

function ErrorBox({
  message,
  onRetry,
  testId,
}: {
  message: string;
  onRetry?: () => void;
  testId?: string;
}) {
  return (
    <div
      role="alert"
      data-testid={testId}
      className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 flex items-start gap-2"
    >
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

/** A problem with ONE box, right under it; linked to the box with aria-describedby. */
function FieldError({ field, message }: { field: Field; message?: string | null }) {
  if (!message) return null;
  return (
    <p
      id={errId(field)}
      data-testid={errId(field)}
      className="text-sm text-red-700 flex items-start gap-1"
    >
      <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
      <span>{message}</span>
    </p>
  );
}

/** Amber notice for a normal-but-important state (not a failure) — e.g. no cards in hand, cards are used for good. */
function InfoBox({
  children,
  testId,
}: {
  children: React.ReactNode;
  testId?: string;
}) {
  return (
    <div
      role="status"
      data-testid={testId}
      className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 flex items-start gap-2"
    >
      <Info className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
      <div className="flex-1">{children}</div>
    </div>
  );
}

/**
 * The link went out — on which channel(s) only. Owner 2026-12-07: "we dont need to show whatsapp and sms delivery status
 * to the sales team. It will create confusion." The rep never sees delivered / failed / waiting; head office follows
 * delivery on Transactions / Unclaimed.
 */
function LinkSentNote({ text, testId }: { text: string; testId?: string }) {
  return (
    <div
      role="status"
      data-testid={testId}
      className="rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-800 flex items-start gap-2"
    >
      <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
      <span className="font-medium">{text}</span>
    </div>
  );
}

/**
 * The zonal admin (ZTMSE, owner 2026-12-10) never redeems: the menu has no Redeem for it and the server refuses every
 * redeem call — an old link / bookmark lands here on a plain explanation, without calling the redeem APIs at all.
 */
function zonalRedeemText(label: string): string {
  return `A ${label || "Zonal admin"} gives and takes back cards in their zone but cannot redeem — give the cards to a rep.`;
}

export default function ScratchRedeemPage() {
  const me = useScratchMe();
  const zonal = me.status === "ready" ? me.me.sales?.zonal : undefined;
  if (zonal) {
    return (
      <div className="space-y-3" data-testid="redeem-zonal-refusal">
        <h1 className="text-xl font-semibold text-gray-900">Redeem</h1>
        <p className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900" role="alert">
          {zonalRedeemText(zonal.label)}
        </p>
      </div>
    );
  }
  return <RedeemScreen />;
}

function RedeemScreen() {
  const [campaigns, setCampaigns] = useState<Load<RedeemCampaign[]>>({
    status: "loading",
  });
  // The campaign is the ONE portal choice (header switch, `?c=` / remembered) — Redeem keeps its own list only for
  // `held` per club. A choice that isn't in this list falls back like the header does, with a plain note on screen.
  const page = usePageCampaign(
    campaigns.status === "ready" ? campaigns.data : null,
  );
  const campaignId = page.id;

  // Outlet
  /** The outlet picked in the search list, or "not in the list" (its own boxes below). */
  const [pick, setPick] = useState<OutletSearchSelection | null>(null);
  /** New outlet: name (switch ON: required; OFF: optional), beat (ON only), typed outlet ID (OFF only). */
  const [newName, setNewName] = useState("");
  const [newBeat, setNewBeat] = useState("");
  const [newCode, setNewCode] = useState("");
  const [lookup, setLookup] = useState<ScratchOutletLookup | null>(null);
  const [lookupBusy, setLookupBusy] = useState(false);
  /** The lookup itself failed (network / 429) — information only; the server re-checks on every step. */
  const [lookupError, setLookupError] = useState<string | null>(null);
  /** Mapping switch: the rep may NOT give this outlet cards — the server's plain refusal (blocks the form). */
  const [lookupRefusal, setLookupRefusal] = useState<string | null>(null);
  /** The background re-read of the campaigns (cards in hand) failed — shown as a small amber note with Retry. */
  const [heldRefreshError, setHeldRefreshError] = useState<string | null>(null);
  const refreshMe = useRefreshScratchMe();
  // Who adds a new outlet decides its mapping (owner 2026-12-08): an ISR ⇒ mapped to them; a manager ⇒ left open.
  const meNow = useScratchMe();
  const creatorIsIsr = meNow.status === "ready" && meNow.me.role === "SALES_ISR";
  // Mobile + OTP
  const [mobile, setMobile] = useState("");
  const [otpSentTo, setOtpSentTo] = useState<string | null>(null);
  /** Set when the server said no SMS went out (test server) — its own message. */
  const [otpTestNote, setOtpTestNote] = useState<string | null>(null);
  const [otp, setOtp] = useState("");
  const [otpBusy, setOtpBusy] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  /**
   * Which outlet + mobile the running resend cooldown belongs to (audit M2): the server's resend gap is per number, so
   * a different number / outlet can be sent to at once.
   */
  const [cooldownFor, setCooldownFor] = useState<string | null>(null);
  /** A sent OTP was wiped because the outlet / mobile changed — say so next to the OTP (audit m6). */
  const [otpWiped, setOtpWiped] = useState(false);
  /** Mobile / cases: grey hint while typing, red only after leaving the box or on Submit (audit m5). */
  const [touched, setTouched] = useState<{ mobile: boolean; cases: boolean }>({
    mobile: false,
    cases: false,
  });
  // Cases + quote
  const [cases, setCases] = useState("");
  const [quote, setQuote] = useState<RedeemQuote | null>(null);
  const [quoteBusy, setQuoteBusy] = useState(false);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  /**
   * The outlet + mobile + cases the server last REFUSED to check (any field — audit M1): no automatic re-check for the
   * same inputs (it would loop until 429); "Check cards" can still retry by hand.
   */
  const [quoteRefusedFor, setQuoteRefusedFor] = useState<string | null>(null);
  /** Move focus to the Outlet box once the form is back ("Redeem another outlet" — audit m11). */
  const focusOutletNext = useRef(false);
  // Submit
  const [requestKey, setRequestKey] = useState(() => newRequestKey());
  const [submitBusy, setSubmitBusy] = useState(false);
  /** Synchronous double-tap guard (state updates are not visible to a second tap in the same frame). */
  const submitting = useRef(false);
  const [errors, setErrors] = useState<FieldErrors>({});
  /** A refusal that is not about one box (`details.field` campaign / null) — shown above Submit. */
  const [formError, setFormError] = useState<string | null>(null);
  /** Submit had to work the cards out first — it stopped so the rep sees them (audit M-A). */
  const [checkFirstNote, setCheckFirstNote] = useState(false);
  /** "Change outlet" is open over a chosen outlet (audit m-2): Submit waits for a pick or "Keep …". */
  const [outletEditing, setOutletEditing] = useState(false);
  const [result, setResult] = useState<RedeemResult | null>(null);
  const outletFocus = useRef<(() => void) | null>(null);
  // The success box sits above the list; on a phone the submit button is far below it, so bring it into view (and
  // focus it for screen readers) whenever a new result arrives (staging screen pass 2026-12-04).
  const resultRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!result || !resultRef.current) return;
    resultRef.current.scrollIntoView?.({ behavior: "smooth", block: "start" });
    resultRef.current.focus?.({ preventScroll: true });
  }, [result?.redemption.id]); // eslint-disable-line react-hooks/exhaustive-deps
  // "Redeem another outlet": the form is back — put the rep in the Outlet box (the child registers its focus first).
  useEffect(() => {
    if (result || !focusOutletNext.current) return;
    focusOutletNext.current = false;
    outletFocus.current?.();
  }, [result]);
  // My redemptions
  const [mine, setMine] = useState<
    Load<{ items: RedemptionView[]; nextCursor: string | null }>
  >({ status: "loading" });
  const [resendFor, setResendFor] = useState<RedemptionView | null>(null);
  // Which channel(s) the new link goes by (owner 2026-12-07) — every choice rotates the link (the old one stops).
  const [resendChoice, setResendChoice] = useState<ResendChoice>("BOTH");
  const askResend = (r: RedemptionView, choice: ResendChoice) => {
    setResendChoice(choice);
    setResendFor(r);
  };
  const [resendBusy, setResendBusy] = useState(false);
  const [mineMore, setMineMore] = useState<{
    busy: boolean;
    error: string | null;
  }>({ busy: false, error: null });
  const [resendOutcome, setResendOutcome] = useState<
    | { id: string; label: string; ok: true; text: string }
    | { id: string; label: string; ok: false; message: string }
    | null
  >(null);

  // `background`: keep the current list on screen while re-reading (after a submit) — no unmount/remount of the page
  // under the success box while it scrolls into view (audit 2026-12-04, m2).
  const loadCampaigns = useCallback(async (background = false) => {
    if (!background) setCampaigns({ status: "loading" });
    const r = await scratchRedeemApi.campaigns();
    if (!r.ok) {
      if (!background) setCampaigns({ status: "error", message: r.message });
      else setHeldRefreshError(r.message);
      return;
    }
    setHeldRefreshError(null);
    const list = r.data.campaigns;
    setCampaigns({ status: "ready", data: list });
    // One-time migration of the old Redeem-only key → the portal key (announces it, so the header follows).
    rememberedCampaign();
  }, []);

  useEffect(() => {
    void loadCampaigns();
  }, [loadCampaigns]);

  const campaign = page.campaign;
  // What the campaign measures outlets by (owner 2026-12-17, Pladis): cumulative CASES (default) or the total sales
  // VALUE in rupees. Only the words, formats and the typed-value clean-up change — the API fields stay the same.
  const measure = measureOf(campaign);
  const valueMode = measure === "VALUE_INR";
  /**
   * The rep's typed value as sent to the server: trimmed only, in both modes. ₹: the rep's own text (₹ / Rs / grouping
   * commas and all) — the server parses it; the phone only mirrors its rules (`measureProblem`).
   */
  const casesValue = normaliseMeasureInput(cases, measure);
  /**
   * What "the same value" means when answers / refusals are matched to the form: CASES the trimmed text (as before);
   * ₹ the parsed paise, so "15,000" and "15000" are the same value.
   */
  const typedCents = valueMode ? measureInputCents(cases, measure) : null;
  const casesKey = valueMode
    ? typedCents !== null
      ? `₹${typedCents}`
      : `raw:${casesValue}`
    : casesValue;
  const casesProblemNow = (raw: string) => measureProblem(raw, measure);
  const noCardsText = valueMode
    ? "No cards can be given for this sales value."
    : "No cards can be given for these cases.";
  // "Hide the tier from reps and outlets" (owner 2026-12-07): a tier-hidden rep gets no clubs — one combined total.
  const tierHidden = campaign?.tierHidden === true;
  const heldTotal = campaign
    ? tierHidden
      ? (campaign.cardsInHand ?? 0)
      : campaign.clubs.reduce((s, c) => s + c.held, 0)
    : 0;

  // "Latest request wins" for My redemptions: a reload (campaign switch, after a submit / resend) and "Show more"
  // share one guard, so a slow older reply never overwrites the newer list.
  const beginMine = useLatestRequest();
  const loadMine = useCallback(
    async (id: string) => {
      if (!id) return;
      const req = beginMine();
      setMine({ status: "loading" });
      setMineMore({ busy: false, error: null });
      const r = await scratchRedeemApi.mine(id);
      if (!req.isLatest()) return;
      setMine(
        r.ok
          ? { status: "ready", data: r.data }
          : { status: "error", message: r.message },
      );
    },
    [beginMine],
  );
  const loadMoreMine = async () => {
    if (
      !campaignId ||
      mine.status !== "ready" ||
      !mine.data.nextCursor ||
      mineMore.busy
    )
      return;
    const req = beginMine();
    setMineMore({ busy: true, error: null });
    const r = await scratchRedeemApi.mine(campaignId, mine.data.nextCursor);
    if (!req.isLatest()) return; // the list was reloaded meanwhile — this page belongs to the old list
    if (!r.ok) return setMineMore({ busy: false, error: r.message });
    setMine((s) =>
      s.status === "ready"
        ? {
            status: "ready",
            data: {
              items: appendUnique(s.data.items, r.data.items, (i) => i.id),
              nextCursor: r.data.nextCursor,
            },
          }
        : s,
    );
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

  // "Latest request wins" for the outlet lookup and the card check. A reset starts a new "request" too, so a reply
  // still in flight for the old input is dropped and never leaves the spinner stuck.
  const beginLookup = useLatestRequest();
  const beginQuote = useLatestRequest();
  const seq = useRef({ otp: 0 });

  const dropErrors = (...fields: Field[]) =>
    setErrors((e) => {
      if (!fields.some((f) => e[f])) return e;
      const next = { ...e };
      for (const f of fields) delete next[f];
      return next;
    });

  // ── resets (D7: a change upstream clears what depends on it) ──
  const clearQuote = () => {
    beginQuote();
    setQuoteBusy(false);
    setQuote(null);
    setQuoteError(null);
    setFormError(null);
    setCheckFirstNote(false);
    setRequestKey(newRequestKey());
  };
  /**
   * An OTP belongs to one outlet + number: any change to either makes it useless. `say`: tell the rep why it went
   * (audit m6) when one had been sent.
   */
  const clearOtp = (say = false) => {
    seq.current.otp++;
    setOtpBusy(false);
    if (say && otpSentTo) setOtpWiped(true);
    setOtpSentTo(null);
    setOtpTestNote(null);
    setOtp("");
    dropErrors("otp");
  };
  const clearLookup = () => {
    beginLookup();
    setLookupBusy(false);
    setLookup(null);
    setLookupError(null);
    setLookupRefusal(null);
  };
  /** The outlet changed. `another`: a DIFFERENT outlet than the one chosen before — its cases / mobile go too (S2). */
  const outletChanged = (another: boolean) => {
    clearLookup();
    clearOtp(true);
    clearQuote();
    dropErrors("outlet", "newOutletName", "newOutletBeat");
    if (another) {
      setCases("");
      setMobile("");
      setTouched({ mobile: false, cases: false });
      dropErrors("cases", "mobile");
    }
  };
  /** Everything back to an empty form (campaign switch, "Redeem another outlet"): new key, no cooldown, no notes. */
  const startOver = () => {
    setPick(null);
    setNewName("");
    setNewBeat("");
    setNewCode("");
    outletChanged(true);
    setOtpWiped(false);
    setCooldown(0);
    setCooldownFor(null);
    setQuoteRefusedFor(null);
    setErrors({});
    setFormError(null);
    setResult(null);
  };

  // A campaign switch (header) starts the form over — never carry an outlet / OTP / cases into another campaign.
  const shownCampaign = useRef("");
  useEffect(() => {
    if (shownCampaign.current && shownCampaign.current !== campaignId)
      startOver();
    shownCampaign.current = campaignId;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only on a campaign change
  }, [campaignId]);

  // Mapping switch ON: a picked outlet is sent by its internal id; a new one by name + beat (no ID).
  // OFF: a picked outlet by its outlet ID; a new one by the typed outlet ID.
  const mapping = campaign?.outletMapping === true;
  // "Outlet name is free text" (owner 2026-12-16, Pladis): any characters, up to 100. Off ⇒ the 60-character rule.
  const freeName = campaign?.freeOutletName === true;
  const nameMax = outletNameMax(freeName);
  const nameInputMax = freeName ? FREE_OUTLET_NAME_INPUT_MAX : nameMax;
  const isNew = pick?.kind === "new";
  const newNameT = clean(newName);
  const newBeatT = clean(newBeat);
  const newCodeT = newCode.trim();
  const target: RedeemOutletTarget | null =
    pick?.kind === "existing"
      ? mapping || !pick.outlet.outletCode
        ? { outletId: pick.outlet.id }
        : { outletCode: pick.outlet.outletCode }
      : pick?.kind === "new"
        ? mapping
          ? newNameT &&
            newBeatT &&
            outletNameLength(newNameT, freeName) <= nameMax &&
            newBeatT.length <= NEW_OUTLET_BEAT_MAX
            ? { newOutletName: newNameT, newOutletBeat: newBeatT }
            : null
          : newCodeT
            ? { outletCode: newCodeT }
            : null
        : null;
  /** One string for "which outlet" — every answer is checked against it when it lands. */
  const code = target ? JSON.stringify(target) : "";
  const formatBad = !!lookup && !lookup.exists && !lookup.format.ok;
  const outletReady = !!target && !lookupRefusal && !formatBad;
  const mobileOk = normaliseMobile(mobile);
  /** "This outlet + this number" — the resend cooldown belongs to it (M2). */
  const otpKey = code && mobileOk ? `${code}|${mobileOk}` : "";
  const cooldownNow = cooldownFor && cooldownFor === otpKey ? cooldown : 0;
  /** "This outlet + number + cases" — a refused card check is not repeated by itself for it (M1). */
  const quoteKey = otpKey ? `${otpKey}|${casesKey}` : "";

  // What the form says RIGHT NOW — read by an answer when it arrives (refs, not the render it was asked in).
  const current = useRef({
    campaignId: "",
    code: "",
    mobile: null as string | null,
    mobileRaw: "",
    cases: "",
  });
  current.current = {
    campaignId,
    code,
    mobile: mobileOk,
    mobileRaw: mobile,
    cases: casesKey,
  };
  type Asked = {
    campaignId: string;
    code: string;
    mobile?: string | null;
    cases?: string;
  };
  const stillAsked = (a: Asked) =>
    current.current.campaignId === a.campaignId &&
    current.current.code === a.code &&
    (a.mobile === undefined || current.current.mobile === a.mobile) &&
    (a.cases === undefined || current.current.cases === a.cases);

  /** A server field that has no box in this mode goes to the outlet box. */
  const boxFor = (f: RedeemField | null): Field | null => {
    if (!f || f === "campaign") return null;
    if (f === "newOutletBeat" && !(isNew && mapping)) return "outlet";
    if (f === "newOutletName" && !isNew) return "outlet";
    return f;
  };
  const focusField = (f: Field) => {
    const byId = (id: string) =>
      (document.getElementById(id) as HTMLElement | null)?.focus();
    switch (f) {
      case "outlet":
        if (isNew && !mapping) byId(IDS.newCode);
        else outletFocus.current?.();
        return;
      case "newOutletName":
        return byId(IDS.newName);
      case "newOutletBeat":
        return byId(IDS.newBeat);
      case "mobile":
        return byId(IDS.mobile);
      case "otp": {
        if (otpSentTo) return byId(IDS.otp);
        // A disabled Send OTP (resend gap running) can't take focus — go to the countdown line instead (m-4).
        const send = document.getElementById(IDS.sendOtp) as HTMLButtonElement | null;
        return byId(send && !send.disabled ? IDS.sendOtp : "redeem-otp-hint");
      }
      case "cases":
        return byId(IDS.cases);
    }
  };
  /** Put a server refusal next to its box (and move there); a general one above Submit. */
  const placeError = (f: Field | null, message: string, focus = false) => {
    if (!f) {
      setFormError(message);
      return;
    }
    setErrors((e) => ({ ...e, [f]: message }));
    // After the re-render: the boxes are disabled while Submit is busy and can't take focus until then.
    if (focus) setTimeout(() => focusField(f), 0);
  };

  const doLookup = async () => {
    if (!campaign || !target) return;
    const req = beginLookup();
    const asked: Asked = { campaignId: campaign.id, code };
    setLookupBusy(true);
    setLookupError(null);
    const r =
      "outletId" in target
        ? await scratchOutletsApi.lookupById(campaign.id, target.outletId)
        : "outletCode" in target
          ? await scratchOutletsApi.lookup(campaign.id, target.outletCode)
          : null;
    if (!req.isLatest()) return; // a newer lookup (or a reset) started meanwhile
    setLookupBusy(false);
    if (!r || !stillAsked(asked)) return; // the rep chose / typed another outlet meanwhile
    if (!r.ok) {
      setLookup(null);
      setLookupError(
        r.status === 429
          ? "Too many checks — wait a minute, then press Try again."
          : r.message,
      );
      return;
    }
    // Mapping switch: an outlet mapped to another ISR — the server's plain refusal, and no further steps.
    if (isLookupRefused(r.data)) {
      setLookup(null);
      setLookupRefusal(
        r.data.mapping.refusal ??
          "This outlet is mapped to another ISR — only they or their managers can give it cards.",
      );
      return;
    }
    setLookup(r.data);
    // The OTP must go to the registered list mobile — pre-fill it when the rep hasn't typed one (still editable;
    // the server re-checks it).
    if (
      r.data.hasListMobile &&
      r.data.listMobile &&
      !current.current.mobileRaw.trim()
    )
      setMobile(r.data.listMobile);
  };

  const sendOtp = async () => {
    if (!campaign || !target || !outletReady || !mobileOk || otpBusy) return;
    const n = ++seq.current.otp;
    const asked: Asked = { campaignId: campaign.id, code, mobile: mobileOk };
    setOtpBusy(true);
    dropErrors("otp", "mobile");
    const r = await scratchRedeemApi.sendOtp(campaign.id, {
      ...target,
      mobile: mobileOk,
    });
    if (n !== seq.current.otp) return;
    setOtpBusy(false);
    if (!stillAsked(asked)) return; // outlet or number changed meanwhile — this OTP is for something else
    if (!r.ok) {
      // A send refusal without a box of its own stays next to the mobile (where the button is).
      placeError(boxFor(errorField(r) ?? "mobile") ?? "mobile", r.message);
      return;
    }
    setOtpSentTo(r.data.mobile);
    setOtpTestNote(
      r.data.sent === false || r.data.testMode
        ? r.data.message?.trim() || "No SMS was sent."
        : null,
    );
    setOtp("");
    setOtpWiped(false);
    setCooldown(r.data.resendAfterSeconds);
    setCooldownFor(`${code}|${mobileOk}`);
    // The OTP box is enabled now — take the rep there.
    setTimeout(() => document.getElementById(IDS.otp)?.focus(), 0);
  };

  /**
   * Work out the cards for what is on the form. Returns what happened (null = superseded / not asked) so Submit can
   * wait for it (audit m3). Any refusal marks these inputs so the automatic check doesn't repeat it (M1).
   */
  const checkCards = async (): Promise<
    { quote: RedeemQuote } | { box: Field; message: string } | null
  > => {
    if (!campaign || !target || !outletReady || !mobileOk || casesProblemNow(cases))
      return null;
    const askedKey = quoteKey;
    const req = beginQuote();
    const asked: Asked = {
      campaignId: campaign.id,
      code,
      mobile: mobileOk,
      cases: casesKey,
    };
    setQuoteBusy(true);
    setQuoteError(null);
    setQuote(null);
    const r = await scratchRedeemApi.quote(campaign.id, {
      ...target,
      mobile: mobileOk,
      cumulativeCases: casesValue,
    });
    if (!req.isLatest()) return null; // a newer check (or a reset) started meanwhile
    setQuoteBusy(false);
    if (!stillAsked(asked)) return null; // cases / outlet / mobile changed meanwhile — check again
    if (!r.ok) {
      setQuoteRefusedFor(askedKey);
      const box = boxFor(errorField(r) ?? "cases") ?? "cases";
      const message =
        r.status === 429 ? tooManyChecks("Check cards") : r.message;
      if (box === "cases") setQuoteError(message);
      else placeError(box, r.message);
      return { box, message: box === "cases" ? message : r.message };
    }
    if (!r.data.ok) setQuoteRefusedFor(askedKey);
    setQuote(r.data);
    return { quote: r.data };
  };

  // ── automatic look-up / card check — "Check cards" stays as retry ──
  const formOpen = !!campaign && !!campaign.live && heldTotal > 0 && !result;
  const autoRef = useRef({ doLookup, checkCards });
  autoRef.current = { doLookup, checkCards };

  // Outlet: a pick is looked up at once; a typed outlet ID (switch off, new outlet) once the rep pauses. A new outlet
  // with the switch on has nothing to look up (no ID, no history yet).
  const lookupDue =
    formOpen &&
    !!target &&
    !(isNew && mapping) &&
    !lookup &&
    !lookupError &&
    !lookupRefusal &&
    !lookupBusy;
  useEffect(() => {
    if (!lookupDue) return;
    const t = setTimeout(
      () => void autoRef.current.doLookup(),
      isNew ? LOOKUP_DEBOUNCE_MS : 0,
    );
    return () => clearTimeout(t);
  }, [lookupDue, code, campaignId, isNew]);

  // Cards: once the outlet + mobile are valid and the cases are a valid number above the outlet's known total
  // (typing "125" over 100 passes "1" and "12" without a red refusal — UI/UX audit 2026-12-07). No OTP needed.
  const casesNow = casesKey;
  // ₹: compare paise (the typed "1,45,000" vs the server's "30000"); CASES exactly as before.
  const knownCents = valueMode && lookup?.exists ? centsOfDecimal(lookup.cumulativeCases) : null;
  const aboveKnownTotal = !lookup?.exists
    ? true
    : valueMode
      ? typedCents !== null && knownCents !== null
        ? typedCents > knownCents
        : true // not a valid value yet — measureProblem says so; nothing to compare
      : Number(casesValue) > Number(lookup.cumulativeCases);
  const autoQuoteDue =
    formOpen &&
    outletReady &&
    !!mobileOk &&
    !!casesValue &&
    !casesProblemNow(cases) &&
    aboveKnownTotal &&
    !quote &&
    !quoteError &&
    !quoteBusy &&
    quoteRefusedFor !== quoteKey && // refused for exactly these inputs — no loop (M1)
    !submitBusy; // Submit runs the check itself (m3)
  useEffect(() => {
    if (!autoQuoteDue) return;
    const t = setTimeout(
      () => void autoRef.current.checkCards(),
      QUOTE_DEBOUNCE_MS,
    );
    return () => clearTimeout(t);
  }, [autoQuoteDue, casesNow, code, mobileOk]);

  /** Every box checked on the phone first — each problem next to its box. */
  const validate = (): FieldErrors => {
    const e: FieldErrors = {};
    if (!pick)
      e.outlet =
        "Pick the outlet from the list — or choose “Not in the list” to add it.";
    else if (outletEditing)
      e.outlet = `Pick an outlet, or press Keep ${pick.kind === "existing" ? (pick.outlet.name ?? "this outlet") : "the new outlet"}.`;
    else if (lookupRefusal) e.outlet = lookupRefusal;
    else if (pick.kind === "new" && mapping) {
      if (!newNameT) e.newOutletName = "Enter the outlet name.";
      else if (outletNameLength(newNameT, freeName) > nameMax)
        e.newOutletName = `The outlet name can be at most ${nameMax} characters.`;
      if (!newBeatT) e.newOutletBeat = "Enter the beat name.";
      else if (newBeatT.length > NEW_OUTLET_BEAT_MAX)
        e.newOutletBeat = `The beat name can be at most ${NEW_OUTLET_BEAT_MAX} characters.`;
    } else if (pick.kind === "new") {
      if (!newCodeT) e.outlet = "Enter the outlet ID.";
      else if (formatBad)
        e.outlet =
          lookup?.format.reason ??
          "This outlet ID does not match the campaign format.";
      if (outletNameLength(clean(newName), freeName) > nameMax)
        e.newOutletName = `The outlet name can be at most ${nameMax} characters.`;
    }
    if (!mobileOk)
      e.mobile = mobile.trim()
        ? "Enter a 10-digit mobile number."
        : "Enter the outlet's mobile number.";
    if (!otpSentTo)
      e.otp = "Press Send OTP, then enter the OTP the outlet got.";
    else if (!/^\d{4,8}$/.test(otp.trim()))
      e.otp = "Enter the OTP the outlet got (4 to 8 digits).";
    const cp = casesProblemNow(cases);
    if (cp) e.cases = cp;
    else if (lookup?.exists && !aboveKnownTotal)
      e.cases = `Must be more than ${formatMeasure(lookup.cumulativeCases, measure)} — the outlet's total so far.`;
    else if (quote && !quote.ok)
      e.cases = quote.message ?? noCardsText;
    else if (quoteError) e.cases = quoteError; // the card check failed — press Check cards first (m3)
    return e;
  };

  const submit = async () => {
    if (!campaign || submitting.current) return; // double tap: the first one is already sending
    setFormError(null);
    setTouched({ mobile: true, cases: true });
    const e = validate();
    const first = FIELD_ORDER.find((f) => e[f]);
    if (first || !target || !mobileOk) {
      setErrors(e);
      if (first) focusField(first);
      return;
    }
    setErrors({});
    submitting.current = true;
    setSubmitBusy(true);
    // The cards must be worked out for exactly these inputs first: a check still waiting for its timer or in flight
    // is run now (a newer request replaces the in-flight one) and awaited (audit m3).
    // The rep must SEE "Cards now" before anything is given (audit M-A): if the cards were not on screen for exactly
    // these inputs, this tap only works them out (at once, replacing any check in flight) and stops there.
    if (!quote || quoteBusy) {
      const c = await checkCards();
      submitting.current = false;
      setSubmitBusy(false);
      if (!c) return; // superseded (campaign switched) — nothing sent
      if ("box" in c) return placeError(c.box, c.message, true);
      if (!c.quote.ok)
        return placeError(
          "cases",
          c.quote.message ?? noCardsText,
          true,
        );
      setCheckFirstNote(true);
      setTimeout(() => {
        const box = document.getElementById("redeem-quote");
        box?.scrollIntoView?.({ behavior: "smooth", block: "center" });
        box?.focus?.({ preventScroll: true });
      }, 0);
      return;
    }
    const typedName = clean(newName);
    const r = await scratchRedeemApi.redeem(campaign.id, {
      idempotencyKey: requestKey,
      ...target,
      // Switch off, new outlet: the optional name (never over a name that came from the list).
      ...(isNew && !mapping && typedName && !lookup?.nameLocked
        ? { outletName: typedName }
        : {}),
      mobile: mobileOk,
      otp: otp.trim(),
      cumulativeCases: casesValue,
    });
    submitting.current = false;
    setSubmitBusy(false);
    if (current.current.campaignId !== campaign.id) {
      // The campaign was switched (header) while this was sending — its form is gone; only refresh the figures.
      void loadCampaigns(true);
      if (r.ok) void refreshMe();
      return;
    }
    if (!r.ok) {
      // A definite refusal gave nothing (all or nothing) — the next Submit is a new request. A network failure / 5xx
      // keeps the key, so pressing Submit again can only replay the same redemption.
      if (r.status && r.status >= 400 && r.status < 500)
        setRequestKey(newRequestKey());
      let f = errorField(r);
      if (f === undefined)
        f = OTP_EXPIRED_RE.test(r.message) || OTP_USED_RE.test(r.message)
          ? "otp"
          : null;
      const box = boxFor(f);
      // About the outlet / number / cases: the cards on screen may no longer be right — the next Submit works them
      // out again (and stops to show them). No automatic re-check for the same inputs (m-1).
      if (box === "cases" || box === "outlet" || box === "mobile") {
        clearQuote();
        setQuoteRefusedFor(quoteKey);
      }
      placeError(box, r.message, true);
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
    const label = outletListLabel(resendFor.outletName, resendFor.outletCode, `ref ${resendFor.ref}`);
    const askedIn = current.current.campaignId;
    const r = await scratchRedeemApi.resend(
      resendFor.id,
      channelsOf(resendChoice),
    );
    setResendBusy(false);
    if (current.current.campaignId !== askedIn) {
      // Switched campaign meanwhile: the outcome belongs to the other campaign's list — don't show it in this one.
      setResendFor(null);
      return;
    }
    setResendOutcome(
      r.ok
        ? {
            id: resendFor.id,
            label,
            ok: true,
            text: `New link sent ${choiceWords(resendChoice)}. The old link no longer works.`,
          }
        : { id: resendFor.id, label, ok: false, message: r.message },
    );
    setResendFor(null);
    if (askedIn) void loadMine(askedIn);
    if (result && r.ok && result.redemption.id === r.data.redemption.id) {
      setResult({
        ...result,
        redemption: r.data.redemption,
        channels: r.data.channels,
      });
    }
  };

  const live = !!campaign?.live;

  const campaignOptions = useMemo(
    () => (campaigns.status === "ready" ? campaigns.data : []),
    [campaigns],
  );

  // What each box shows under it right now: red = a real problem (after leaving the box, on Submit, or from the
  // server); grey = a hint while the rep is still typing (audit m5).
  const casesLive = cases ? casesProblemNow(cases) : null;
  const casesMsg =
    errors.cases ??
    (touched.cases ? casesLive : null) ??
    quoteError ??
    (quote && !quote.ok
      ? (quote.message ?? noCardsText)
      : null);
  const casesHint = !casesMsg ? casesLive : null;
  const mobileLive =
    mobile && !mobileOk ? "Enter a 10-digit mobile number." : null;
  const mobileMsg = errors.mobile ?? (touched.mobile ? mobileLive : null);
  const mobileHint = !mobileMsg ? mobileLive : null;
  const outletMsg = errors.outlet ?? lookupRefusal ?? null;
  const sendOtpReady = outletReady && !!mobileOk;
  /** What Send OTP is still waiting for, in plain words (audit m-3). */
  const otpMissing = !pick
    ? "Pick the outlet first."
    : outletEditing
      ? "Pick an outlet (or keep the one you had) first."
      : lookupRefusal
        ? "This outlet can't be given cards by you — pick another outlet."
        : isNew && mapping && !newNameT
          ? "Enter the outlet name for the new outlet first."
          : isNew && mapping && !newBeatT
            ? "Enter the beat name for the new outlet first."
            : isNew && mapping && !target
              ? "Shorten the outlet name or beat name first."
              : isNew && !mapping && !newCodeT
                ? "Enter the outlet ID first."
                : formatBad
                  ? "Fix the outlet ID first."
                  : !mobile.trim()
                    ? "Enter the outlet's mobile number first."
                    : !mobileOk
                      ? "Enter a valid 10-digit mobile number first."
                      : null;

  return (
    <div className="max-w-3xl mx-auto space-y-6">
      <div>
        <h1 className="text-xl font-semibold text-gray-900">
          Redeem to an outlet
        </h1>
        <p className="text-sm text-gray-600 mt-1">
          Give your scratch cards to an outlet. The outlet gets a link on
          WhatsApp and SMS to scratch them.
        </p>
      </div>

      {campaigns.status === "loading" && (
        <p role="status" className="text-sm text-gray-500">
          <Loader2
            className="w-4 h-4 animate-spin inline mr-2"
            aria-hidden="true"
          />
          Loading campaigns…
        </p>
      )}
      {campaigns.status === "error" && (
        <ErrorBox message={campaigns.message} onRetry={loadCampaigns} />
      )}
      {campaigns.status === "ready" && campaignOptions.length === 0 && (
        <p className="text-sm text-gray-600">
          There are no scratch-card campaigns for your brand yet.
        </p>
      )}

      {campaign && (
        <p className="text-sm text-gray-700" data-testid="redeem-campaign">
          Campaign:{" "}
          <span className="font-semibold text-gray-900">{campaign.name}</span> (
          {campaign.code}){campaign.live ? "" : " — closed"}
        </p>
      )}
      <CampaignFallbackNote notice={page.notice} />

      {/* R4: big per-club "cards you have" tiles (old app), from the same clubs[].held data — or ONE combined tile when the
          tier is hidden from this rep (no club name anywhere). */}
      {campaign && (campaign.clubs.length > 0 || tierHidden) && (
        <section aria-labelledby="redeem-in-hand" className="space-y-2">
          <h2
            id="redeem-in-hand"
            className="text-sm font-semibold text-gray-900"
          >
            Cards in hand
          </h2>
          {tierHidden ? (
            <div
              data-testid="held-total-tile"
              className={`min-w-0 rounded-lg border px-3 py-3 ${heldTotal > 0 ? "border-blue-200 bg-blue-50 text-blue-900" : "border-gray-200 bg-gray-50 text-gray-600"}`}
            >
              <p className="text-sm font-medium">Cards in hand</p>
              <p className="text-3xl font-bold leading-tight tabular-nums">
                {heldTotal.toLocaleString("en-IN")}
              </p>
            </div>
          ) : (
            <ul
              className="grid grid-cols-2 sm:grid-cols-3 gap-2"
              aria-label="Cards in hand per club"
            >
              {campaign.clubs.map((k) => (
                <li
                  key={k.id}
                  data-testid="held-tile"
                  className={`min-w-0 rounded-lg border px-3 py-3 ${k.held > 0 ? "border-blue-200 bg-blue-50 text-blue-900" : "border-gray-200 bg-gray-50 text-gray-600"}`}
                >
                  <p className="text-sm font-medium break-words">{k.name}</p>
                  <p className="text-3xl font-bold leading-tight tabular-nums">
                    {k.held.toLocaleString("en-IN")}
                  </p>
                  <p className="text-xs">in hand</p>
                </li>
              ))}
            </ul>
          )}
          {heldRefreshError && (
            <p
              role="status"
              data-testid="held-refresh-failed"
              className="flex flex-wrap items-center gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900"
            >
              <AlertTriangle
                className="w-3.5 h-3.5 shrink-0"
                aria-hidden="true"
              />
              Couldn&apos;t refresh your cards ({heldRefreshError}).
              <button
                type="button"
                className="min-h-11 sm:min-h-0 font-medium underline"
                onClick={() => void loadCampaigns(true)}
              >
                Retry
              </button>
            </p>
          )}
        </section>
      )}

      {campaign && !live && (
        <ErrorBox
          message={`${campaign.closedReason ?? "This campaign is closed."} You can't redeem cards in it.`}
        />
      )}
      {campaign && live && heldTotal === 0 && (
        <InfoBox testId="no-cards">
          No cards in hand for this campaign. Ask your manager to allocate cards
          before redeeming.
        </InfoBox>
      )}

      {campaign && live && heldTotal > 0 && !result && (
        <Card>
          <CardHeader>
            <CardTitle>New redemption</CardTitle>
            <CardDescription>
              Fill in every box, then press Submit. Nothing is given until you
              press Submit.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-6">
            {/* 1 — Outlet */}
            <section aria-labelledby="step-outlet" className="space-y-3">
              <h2
                id="step-outlet"
                className="text-sm font-semibold text-gray-900"
              >
                1. Outlet
              </h2>
              <OutletSearchSelect
                campaignId={campaign.id}
                value={pick}
                mapping={mapping}
                disabled={submitBusy}
                focusRef={outletFocus}
                onEditingChange={setOutletEditing}
                // Switch off + new outlet: the outlet problem sits under the typed Outlet ID instead.
                error={isNew && !mapping ? null : outletMsg}
                onChange={(v) => {
                  // A DIFFERENT outlet than the one picked before → its mobile / cases go too (S2). New outlet →
                  // "Search again" → an existing pick keeps the mobile + cases typed so far (audit m9: same shop,
                  // the rep just found it in the list).
                  const another =
                    pick?.kind === "existing" &&
                    !(v?.kind === "existing" && v.outlet.id === pick.outlet.id);
                  setPick(v);
                  outletChanged(another);
                  if (v?.kind === "new") {
                    const typed = v.typed;
                    const idLike = looksLikeOutletId(typed);
                    const focusLater = (id: string) =>
                      setTimeout(() => document.getElementById(id)?.focus(), 0);
                    if (mapping) {
                      // An ID-looking text is not a shop name (m14) — the name box starts empty then.
                      const name = idLike ? "" : outletNameSlice(typed, nameMax, freeName);
                      setNewName(name);
                      focusLater(name ? IDS.newBeat : IDS.newName);
                    } else if (idLike) {
                      // Switch off (M3): an ID-looking text is the outlet ID; the name is optional.
                      setNewCode(typed);
                      focusLater(IDS.newName);
                    } else {
                      // …otherwise it is the shop's name, and the outlet ID is still needed.
                      setNewName(outletNameSlice(typed, nameMax, freeName));
                      setNewCode("");
                      focusLater(IDS.newCode);
                    }
                  }
                }}
              />

              {/* "Not in the list", switch ON: name + beat; the outlet ID stays blank. */}
              {isNew && mapping && (
                <div
                  className="space-y-3 rounded-lg border border-gray-200 bg-gray-50 p-3"
                  data-testid="outlet-new-form"
                >
                  <p className="text-xs text-gray-600">
                    {creatorIsIsr
                      ? "The new outlet is mapped to you, so you (and your managers) can give it cards next time — find it by its name."
                      : "The new outlet is left open to your whole team — anyone in the sales team can give it cards next time; find it by its name."}
                  </p>
                  <div className="space-y-1">
                    <Input
                      id={IDS.newName}
                      label="Outlet name"
                      value={newName}
                      maxLength={nameInputMax}
                      autoComplete="off"
                      disabled={submitBusy}
                      variant={errors.newOutletName ? "error" : undefined}
                      aria-invalid={errors.newOutletName ? true : undefined}
                      aria-describedby={describedBy(
                        errors.newOutletName && errId("newOutletName"),
                      )}
                      onChange={(e) => {
                        setNewName(e.target.value);
                        outletChanged(false);
                      }}
                    />
                    <FieldError
                      field="newOutletName"
                      message={errors.newOutletName}
                    />
                  </div>
                  <div className="space-y-1">
                    <Input
                      id={IDS.newBeat}
                      label="Beat name"
                      value={newBeat}
                      maxLength={NEW_OUTLET_BEAT_MAX}
                      autoComplete="off"
                      disabled={submitBusy}
                      variant={errors.newOutletBeat ? "error" : undefined}
                      aria-invalid={errors.newOutletBeat ? true : undefined}
                      aria-describedby={describedBy(
                        errors.newOutletBeat && errId("newOutletBeat"),
                      )}
                      onChange={(e) => {
                        setNewBeat(e.target.value);
                        outletChanged(false);
                      }}
                    />
                    <FieldError
                      field="newOutletBeat"
                      message={errors.newOutletBeat}
                    />
                  </div>
                </div>
              )}

              {/* "Not in the list", switch OFF: the typed outlet ID (+ optional name) as before. */}
              {isNew && !mapping && (
                <div
                  className="space-y-3 rounded-lg border border-gray-200 bg-gray-50 p-3"
                  data-testid="outlet-new-form"
                >
                  <div className="space-y-1">
                    <Input
                      id={IDS.newCode}
                      label="Outlet ID"
                      value={newCode}
                      autoComplete="off"
                      disabled={submitBusy}
                      placeholder={campaign.outletIdHint ?? undefined}
                      variant={outletMsg ? "error" : undefined}
                      aria-invalid={outletMsg ? true : undefined}
                      aria-describedby={describedBy(
                        outletMsg && errId("outlet"),
                        campaign.outletIdHint && "redeem-outlet-id-hint",
                        formatBad && "redeem-outlet-format",
                      )}
                      onChange={(e) => {
                        setNewCode(e.target.value);
                        outletChanged(false);
                      }}
                    />
                    <FieldError field="outlet" message={outletMsg} />
                    {/* While typing, a format miss is a grey hint — red only on Submit. */}
                    {formatBad && !outletMsg && (
                      <p
                        id="redeem-outlet-format"
                        className="text-sm text-gray-600"
                        data-testid="lookup-format-hint"
                      >
                        {lookup?.format.reason ??
                          "This outlet ID does not match the campaign format."}
                      </p>
                    )}
                    {campaign.outletIdHint && (
                      <p
                        id="redeem-outlet-id-hint"
                        className="text-xs text-gray-500"
                      >
                        Format: {campaign.outletIdHint}
                      </p>
                    )}
                  </div>
                  {lookup?.nameLocked && lookup.name ? (
                    <p className="text-sm text-gray-900 break-words">
                      <Lock
                        className="w-3.5 h-3.5 inline mr-1"
                        aria-hidden="true"
                      />
                      {lookup.name}
                    </p>
                  ) : (
                    <div className="space-y-1">
                      <Input
                        id={IDS.newName}
                        label="Outlet name (optional)"
                        value={newName}
                        maxLength={nameInputMax}
                        autoComplete="off"
                        disabled={submitBusy}
                        variant={errors.newOutletName ? "error" : undefined}
                        aria-invalid={errors.newOutletName ? true : undefined}
                        aria-describedby={describedBy(
                          errors.newOutletName && errId("newOutletName"),
                        )}
                        onChange={(e) => {
                          setNewName(e.target.value);
                          dropErrors("newOutletName");
                        }}
                      />
                      <FieldError
                        field="newOutletName"
                        message={errors.newOutletName}
                      />
                    </div>
                  )}
                </div>
              )}

              {/* Always mounted, so what is filled in later is announced (audit m11). */}
              <div aria-live="polite" className="space-y-2">
              {lookupBusy && (
                <p
                  className="text-sm text-gray-600"
                  data-testid="lookup-busy"
                >
                  <Loader2
                    className="w-4 h-4 animate-spin inline mr-2"
                    aria-hidden="true"
                  />
                  Finding the outlet…
                </p>
              )}
              {lookupError && (
                <p
                  data-testid="lookup-failed"
                  className="flex flex-wrap items-center gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900"
                >
                  <AlertTriangle
                    className="w-4 h-4 shrink-0"
                    aria-hidden="true"
                  />
                  Couldn&apos;t load this outlet&apos;s details ({lookupError}).
                  <button
                    type="button"
                    className="min-h-11 sm:min-h-0 font-medium underline"
                    onClick={clearLookup}
                  >
                    Try again
                  </button>
                </p>
              )}
              {lookup && (lookup.exists || (isNew && !mapping && lookup.format.ok)) && (
                <div
                  className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm space-y-1"
                  data-testid="outlet-summary"
                >
                  <div className="flex flex-wrap gap-2 items-center">
                    {lookup.inList ? (
                      <Badge variant="success">In the outlet list</Badge>
                    ) : (
                      <Badge variant="warning">Not in list</Badge>
                    )}
                    {!lookup.exists && (
                      <span className="text-gray-600">
                        New outlet — it will be added as “not in list”.
                      </span>
                    )}
                    {lookup.club && !tierHidden && (
                      <Badge variant="info">Club: {lookup.club.name}</Badge>
                    )}
                    {lookup.exists && (
                      <span className="text-gray-600">
                        {valueMode
                          ? `Last recorded: ${formatMeasure(lookup.cumulativeCases, measure)}`
                          : `${lookup.cumulativeCases} cases so far`}{" "}
                        ·{" "}
                        {cardsWord(lookup.cardsIssued)} given
                        {lookup.capPerOutlet != null
                          ? ` of ${lookup.capPerOutlet}`
                          : ""}
                      </span>
                    )}
                  </div>
                  {lookup.hasListMobile && (
                    <p className="text-gray-700">
                      <Lock
                        className="w-3.5 h-3.5 inline mr-1"
                        aria-hidden="true"
                      />
                      Registered mobile {lookup.listMobile} — the OTP must go
                      to that number.
                    </p>
                  )}
                  {!lookup.hasListMobile && lookup.boundMobile && (
                    <p className="text-gray-700">
                      Linked to mobile {lookup.boundMobile} for this campaign.
                    </p>
                  )}
                </div>
              )}
              </div>
            </section>

            {/* 2 — Outlet mobile + OTP (Send OTP is the only extra tap; Submit verifies the OTP) */}
            <section aria-labelledby="step-otp" className="space-y-3">
              <h2
                id="step-otp"
                className="text-sm font-semibold text-gray-900"
              >
                2. Outlet mobile and OTP
              </h2>
              <div className="space-y-1">
                <div className="flex flex-wrap gap-2 items-end">
                  <div className="flex-1 min-w-[12rem]">
                    <Input
                      label="Outlet mobile number"
                      id={IDS.mobile}
                      type="tel"
                      inputMode="numeric"
                      autoComplete="off"
                      value={mobile}
                      disabled={submitBusy}
                      variant={mobileMsg ? "error" : undefined}
                      aria-invalid={mobileMsg ? true : undefined}
                      aria-describedby={describedBy(
                        mobileMsg && errId("mobile"),
                        mobileHint && "redeem-mobile-hint",
                      )}
                      onChange={(e) => {
                        setMobile(e.target.value);
                        setTouched((t) => ({ ...t, mobile: false }));
                        clearOtp(true);
                        clearQuote();
                        dropErrors("mobile");
                      }}
                      onBlur={() => setTouched((t) => ({ ...t, mobile: true }))}
                    />
                  </div>
                  <Button
                    id={IDS.sendOtp}
                    type="button"
                    variant="outline"
                    className="min-h-11"
                    onClick={() => void sendOtp()}
                    disabled={
                      !sendOtpReady || otpBusy || cooldownNow > 0 || submitBusy
                    }
                    loading={otpBusy}
                    aria-describedby="redeem-otp-hint"
                  >
                    {/* While the gap for THIS outlet + number runs, always say so (M2) — never a silent grey button. */}
                    {cooldownNow > 0
                      ? `Resend in ${cooldownNow}s`
                      : otpSentTo
                        ? "Resend OTP"
                        : "Send OTP"}
                  </Button>
                </div>
                <FieldError field="mobile" message={mobileMsg} />
                {mobileHint && (
                  <p
                    id="redeem-mobile-hint"
                    className="text-xs text-gray-600"
                    data-testid="redeem-mobile-hint"
                  >
                    {mobileHint}
                  </p>
                )}
              </div>
              {otpSentTo && otpTestNote && (
                <div
                  role="status"
                  data-testid="otp-test-mode"
                  className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 flex items-start gap-2"
                >
                  <AlertTriangle
                    className="w-4 h-4 mt-0.5 shrink-0"
                    aria-hidden="true"
                  />
                  <div>
                    <p className="font-medium">{otpTestNote}</p>
                    <p>
                      No SMS went to {otpSentTo} — this is a test server. Enter
                      the test OTP below.
                    </p>
                  </div>
                </div>
              )}
              <div className="space-y-1">
                <Input
                  label="OTP"
                  id={IDS.otp}
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  value={otp}
                  maxLength={8}
                  disabled={!otpSentTo || submitBusy}
                  variant={errors.otp ? "error" : undefined}
                  aria-invalid={errors.otp ? true : undefined}
                  aria-describedby={describedBy(
                    "redeem-otp-hint",
                    errors.otp && errId("otp"),
                  )}
                  onChange={(e) => {
                    setOtp(e.target.value);
                    dropErrors("otp");
                  }}
                />
                <p
                  id="redeem-otp-hint"
                  tabIndex={-1}
                  role="status"
                  className="text-xs text-gray-600"
                  data-testid="otp-hint"
                >
                  {otpSentTo
                    ? otpTestNote
                      ? `Test OTP for ${otpSentTo}.`
                      : `OTP sent to ${otpSentTo}. It is checked when you press Submit.`
                    : otpWiped && !otpMissing
                      ? "The OTP was for the previous details — send it again."
                      : cooldownNow > 0 && !otpMissing
                        ? `You can send a new OTP to this number in ${cooldownNow}s.`
                        : (otpMissing ??
                          "Press Send OTP — the outlet gets the OTP by SMS.")}
                </p>
                <FieldError field="otp" message={errors.otp} />
              </div>
            </section>

            {/* 3 — Cases + cards (worked out live) */}
            <section aria-labelledby="step-cases" className="space-y-3">
              <h2
                id="step-cases"
                className="text-sm font-semibold text-gray-900"
              >
                {valueMode ? "3. Sales value" : "3. Cases sold"}
              </h2>
              <div className="space-y-1">
                <div className="flex flex-wrap gap-2 items-end">
                  <div className="flex-1 min-w-[12rem]">
                    <Input
                      label={
                        valueMode
                          ? "Total sales value so far (₹)"
                          : "Cumulative cases sold (this campaign)"
                      }
                      id={IDS.cases}
                      inputMode="decimal"
                      placeholder={valueMode ? "e.g. 15000" : undefined}
                      autoComplete="off"
                      value={cases}
                      disabled={submitBusy}
                      variant={casesMsg ? "error" : undefined}
                      aria-invalid={casesMsg ? true : undefined}
                      aria-describedby={describedBy(
                        "redeem-cases-help",
                        casesMsg && errId("cases"),
                        casesHint && "redeem-cases-hint",
                      )}
                      onChange={(e) => {
                        setCases(e.target.value);
                        setTouched((t) => ({ ...t, cases: false }));
                        clearQuote();
                        dropErrors("cases");
                      }}
                      onBlur={() => setTouched((t) => ({ ...t, cases: true }))}
                    />
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11"
                    onClick={() => void checkCards()}
                    disabled={
                      !outletReady ||
                      !mobileOk ||
                      !cases ||
                      !!casesLive ||
                      quoteBusy ||
                      submitBusy
                    }
                    loading={quoteBusy}
                  >
                    Check cards
                  </Button>
                </div>
                <p
                  id="redeem-cases-help"
                  className="text-xs text-gray-600"
                  data-testid="cases-help"
                >
                  {valueMode ? (
                    <>
                      Enter this outlet&apos;s total sales value in this
                      campaign so far, in rupees, e.g. 15000.
                      {lookup?.exists
                        ? ` Last recorded ${formatMeasure(lookup.cumulativeCases, measure)}, the new total must be more.`
                        : ""}
                      {" "}The cards are worked out once the outlet and mobile
                      are filled.
                    </>
                  ) : (
                    <>
                      The outlet&apos;s total cases so far in this campaign
                      {lookup?.exists
                        ? ` — must be more than ${lookup.cumulativeCases}`
                        : ""}
                      . The cards are worked out once the outlet and mobile
                      are filled.
                    </>
                  )}
                </p>
                <FieldError field="cases" message={casesMsg} />
                {casesHint && (
                  <p
                    id="redeem-cases-hint"
                    className="text-xs text-gray-600"
                    data-testid="redeem-cases-hint"
                  >
                    {casesHint}
                  </p>
                )}
              </div>
              <div aria-live="polite" className="space-y-2">
                {quoteBusy && (
                  <p className="text-sm text-gray-600" data-testid="quote-busy">
                    <Loader2
                      className="w-4 h-4 animate-spin inline mr-2"
                      aria-hidden="true"
                    />
                    Checking cards…
                  </p>
                )}
                {quote && quote.ok && (
                  <div
                    className="rounded-lg border border-blue-200 bg-blue-50 px-3 py-3 text-sm text-blue-900 space-y-2"
                    data-testid="quote"
                    id="redeem-quote"
                    tabIndex={-1}
                    aria-label="Cards for this outlet"
                  >
                    {/* R3: the two numbers the rep needs, big and labelled; every other fact small underneath. */}
                    <dl
                      className={`grid gap-2 ${tierHidden ? "grid-cols-1" : "grid-cols-2"}`}
                    >
                      {/* No Club figure when the tier is hidden from this rep (owner 2026-12-07). */}
                      {!tierHidden && (
                        <div className="min-w-0 rounded-md bg-white/70 px-3 py-2">
                          <dt className="text-xs font-medium uppercase tracking-wide">
                            Club
                          </dt>
                          <dd
                            className="text-lg sm:text-2xl font-bold leading-tight break-words"
                            data-testid="quote-club"
                          >
                            {quote.club?.name ?? "—"}
                          </dd>
                        </div>
                      )}
                      <div className="min-w-0 rounded-md bg-white/70 px-3 py-2">
                        <dt className="text-xs font-medium uppercase tracking-wide">
                          Cards now
                        </dt>
                        <dd
                          className="text-lg sm:text-2xl font-bold leading-tight tabular-nums"
                          data-testid="quote-cards"
                        >
                          {(quote.cardCount ?? 0).toLocaleString("en-IN")}
                        </dd>
                      </div>
                    </dl>
                    <p className="text-xs" data-testid="quote-detail">
                      {tierHidden
                        ? // Tier hidden (owner 2026-12-07): only the cards now + the rep's TOTAL in hand.
                          `${cardsWord(quote.cardCount ?? 0)} for this outlet now · you have ${(quote.cardsInHand ?? heldTotal).toLocaleString("en-IN")} cards in hand`
                        : `${cardsWord(quote.cardCount ?? 0)} for this outlet now · ${valueMode ? "sales value" : "cases"} ${formatMeasure(quote.casesBefore, measure)} → ${formatMeasure(quote.casesAfter, measure)} · earns ${quote.entitlement} in total, ${quote.alreadyIssued} already given · you have ${quote.youHold} in hand`}
                    </p>
                    {quote.limitedBy === "OUTLET_CAP" && (
                      <p className="text-xs">
                        {quote.club && !tierHidden
                          ? `Limited by the club cap of ${quote.club.capPerOutlet} cards per outlet.`
                          : "Limited by the most cards allowed per outlet."}
                      </p>
                    )}
                    {quote.limitedBy === "MOBILE_CAP" && (
                      <p className="text-xs">
                        {quote.club && !tierHidden
                          ? `Limited by the cap of ${quote.club.capPerOutlet} cards per mobile.`
                          : "Limited by the most cards allowed per mobile."}
                      </p>
                    )}
                  </div>
                )}
              </div>
            </section>

            {/* 4 — Submit (verifies the OTP and gives the cards in one go) */}
            <section aria-labelledby="step-submit" className="space-y-3">
              <h2
                id="step-submit"
                className="text-sm font-semibold text-gray-900"
              >
                4. Give the cards
              </h2>
              {/* R5 (old app): say it BEFORE the rep gives the cards. */}
              <InfoBox testId="redeem-warning">{GIVEN_FOR_GOOD_COPY}</InfoBox>
              {checkFirstNote && quote?.ok && (
                <InfoBox testId="check-cards-first">
                  Check the cards, then press Submit again.
                </InfoBox>
              )}
              {formError && (
                <ErrorBox message={formError} testId="redeem-form-error" />
              )}
              <Button
                type="button"
                onClick={() => void submit()}
                disabled={submitBusy}
                loading={submitBusy}
                aria-busy={submitBusy || undefined}
                className="min-h-11 w-full sm:w-auto"
              >
                <Send className="w-4 h-4 mr-1" aria-hidden="true" />
                {submitBusy ? "Sending…" : "Submit and send the link"}
              </Button>
            </section>
          </CardContent>
        </Card>
      )}

      {result && (
        <div
          ref={resultRef}
          tabIndex={-1}
          aria-live="polite"
          className="outline-none scroll-mt-32"
        >
          <Card>
            <CardHeader>
              <CardTitle className="break-words">
                {cardsWord(result.redemption.cardCount)}
                {result.redemption.club && !tierHidden
                  ? ` (${result.redemption.club.name})`
                  : ""}{" "}
                given to{" "}
                {result.redemption.outletName ||
                  result.redemption.outletCode ||
                  "the new outlet"}
              </CardTitle>
              <CardDescription>
                <span className="block" data-testid="result-outlet-id">
                  {outletIdLine(result.redemption.outletCode)}
                </span>
                Ref {result.redemption.ref} · mobile {result.redemption.mobile}
                {result.redemption.inList ? "" : " · not in list"}
                {result.replayed
                  ? " · this redemption was already saved — showing it again"
                  : ""}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <LinkSentNote
                testId="link-sent"
                text={`Link sent to the outlet ${result.channels.length === 1 ? "by" : "on"} ${channelsText(result.channels)}.`}
              />
              <div className="flex flex-wrap gap-2">
                <Button
                  onClick={() => {
                    focusOutletNext.current = true;
                    startOver();
                  }}
                >
                  Redeem another outlet
                </Button>
              </div>
            </CardContent>
          </Card>
        </div>
      )}

      {campaign && (
        <Card>
          <CardHeader>
            <CardTitle>My redemptions</CardTitle>
            <CardDescription>
              Amounts stay hidden until the outlet scratches.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            {resendOutcome && !resendOutcome.ok && (
              <ErrorBox
                message={`New link for ${resendOutcome.label} was not sent: ${resendOutcome.message}`}
              />
            )}
            {resendOutcome && resendOutcome.ok && (
              <div className="space-y-1" data-testid="resend-outcome">
                <p className="text-sm font-medium text-gray-900">
                  New link for {resendOutcome.label}
                </p>
                <LinkSentNote text={resendOutcome.text} />
              </div>
            )}
            {mine.status === "loading" && (
              <p className="text-sm text-gray-500">Loading…</p>
            )}
            {mine.status === "error" && (
              <ErrorBox
                message={mine.message}
                onRetry={() => loadMine(campaign.id)}
              />
            )}
            {mine.status === "ready" && mine.data.items.length === 0 && (
              <p className="text-sm text-gray-600">No redemptions yet.</p>
            )}
            {mine.status === "ready" && mine.data.items.length > 0 && (
              <ul
                className="divide-y divide-gray-100"
                aria-label="My redemptions"
              >
                {mine.data.items.map((r) => {
                  // Progress only — never a delivery word for the rep, even if a row ever carried one (owner 2026-12-07).
                  const st = rowStatus(
                    { outletProgress: r.outletProgress, delivery: null },
                    { closed: !live },
                  );
                  return (
                    <li
                      key={r.id}
                      className="py-2 text-sm flex flex-wrap items-center gap-2 justify-between"
                    >
                      <div className="min-w-0">
                        <p className="font-medium text-gray-900 break-words">
                          {r.outletName || (r.outletCode ?? "New outlet")}{" "}
                          {(r.outletName || !r.outletCode) && (
                            <span className="text-gray-500 font-normal">
                              ({r.outletCode || NEW_OUTLET_NO_ID})
                            </span>
                          )}
                          {!r.inList && (
                            <Badge variant="warning" className="ml-2">
                              Not in list
                            </Badge>
                          )}
                        </p>
                        <p className="text-gray-600">
                          {[
                            r.ref,
                            tierHidden ? null : r.club?.name,
                            cardsWord(r.cardCount),
                            r.mobile,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </p>
                        {/* ONE plain status for the rep: the outlet's progress (Link sent / Opened / UPI given / Scratched).
                          No WhatsApp / SMS delivery status for sales (owner 2026-12-07) — the server never sends it. */}
                        <p
                          className={`mt-1 font-semibold ${STATUS_CLS[st.tone]}`}
                          data-testid="row-status"
                        >
                          {st.tone === "success" ? (
                            <CheckCircle2
                              className="w-4 h-4 inline mr-1 -mt-0.5"
                              aria-hidden="true"
                            />
                          ) : st.tone === "danger" ? (
                            <AlertTriangle
                              className="w-4 h-4 inline mr-1 -mt-0.5"
                              aria-hidden="true"
                            />
                          ) : null}
                          {st.label}
                        </p>
                        {st.note && (
                          <p className="text-xs text-gray-600">{st.note}</p>
                        )}
                      </div>
                      {r.outletProgress !== "SCRATCHED" && live && (
                        <ResendButtons
                          onPick={(c) => askResend(r, c)}
                          testId={`resend-${r.ref}`}
                        />
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
            {mine.status === "ready" && mine.data.items.length > 0 && (
              <p className="text-xs text-gray-600" role="status">
                Showing {mine.data.items.length.toLocaleString("en-IN")}{" "}
                redemption{mine.data.items.length === 1 ? "" : "s"}
                {mine.data.nextCursor ? " — there are more" : " — all shown"}
              </p>
            )}
            {mineMore.error && (
              <ErrorBox
                message={`Could not load more redemptions: ${mineMore.error}`}
                onRetry={() => void loadMoreMine()}
              />
            )}
            {mine.status === "ready" && mine.data.nextCursor && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void loadMoreMine()}
                disabled={mineMore.busy}
                loading={mineMore.busy}
              >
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
        title={resendConfirmTitle(resendChoice)}
        description={
          resendFor
            ? resendConfirmText({
                outlet: resendFor.outletName,
                outletCode: resendFor.outletCode,
                ref: resendFor.ref,
                mobile: resendFor.mobile,
                choice: resendChoice,
              })
            : undefined
        }
      >
        <div className="flex justify-end gap-2 pt-2">
          <Button variant="outline" onClick={() => setResendFor(null)}>
            {resendBusy
              ? "Close (still sending — the result shows below)"
              : "Cancel"}
          </Button>
          <Button onClick={doResend} loading={resendBusy} disabled={resendBusy}>
            Send new link
          </Button>
        </div>
      </Modal>
    </div>
  );
}
