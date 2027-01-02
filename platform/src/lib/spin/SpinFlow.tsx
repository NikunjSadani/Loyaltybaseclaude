'use client';

/**
 * The wheel from the first page to the last, the same for the campaign link and the partner portal
 * (SPIN-WHEEL-MODULE-PLAN.md §4.3, §5).
 *
 * The server's `step` always decides the screen. It is read again when the page opens, after every action, after every
 * refusal that says something changed, and when the outlet comes back to this tab. The only thing kept in the address is
 * the chosen outlet (`?outlet=`), so a refresh returns to it and the back button returns to the list.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AuthorizationScreen,
  ClaimScreen,
  formatClaimAddress,
  formatClosing,
  isDraftChanged,
  LoginScreen,
  PrizeSelectionScreen,
  SpinHubScreen,
  SpinRoot,
  SpinScreenError,
  ThankYouScreen,
  useSpin,
  useStartAtTop,
  type ClaimDetails,
  type ClaimDraft,
  type DeliverySummary,
  type SpinBrand,
  type SpinGift,
  type SpinInsets,
  type SpinOutcome,
  type SpinTerms,
  type TermsRequest,
} from '@/components/spin';
import { ChosenGift, LoadingPage, MessagePage, OutletListPage, waitingGift, type PageAction, type SiblingOutlet } from './FlowPages';
import { pendingSpinKey, settlePendingSpin, spinResultArrived } from './pending-spin';
import { campaignStateOf, campaignWords, explain, screenError, stillUnsure, type Explanation, type SpinAction } from './refusals';
import {
  codeOf,
  SpinApiError,
  type CampaignState,
  type CampaignView,
  type EntryApi,
  type EntryRow,
  type EntryState,
  type OutletLists,
} from './spin-api';
import { brandOf, spinImageUrl, tierLookOf } from './spin-look';
import styles from './flow.module.css';

const OUTLET_PARAM = 'outlet';
const outletInAddress = () => new URLSearchParams(window.location.search).get(OUTLET_PARAM);

function writeAddress(entryId: string | null, how: 'pushState' | 'replaceState'): void {
  const url = new URL(window.location.href);
  if (entryId) url.searchParams.set(OUTLET_PARAM, entryId);
  else url.searchParams.delete(OUTLET_PARAM);
  if (url.href !== window.location.href) window.history[how](null, '', `${url.pathname}${url.search}`);
}

/** What differs between the two ways in. */
export interface SpinDoor {
  api: EntryApi & { outlets: () => Promise<OutletLists> };
  /** Campaign link only. */
  link?: {
    campaign: () => Promise<CampaignView>;
    sendOtp: (mobile: string) => Promise<{ otpRef: string }>;
    verifyOtp: (mobile: string, otpRef: string, otp: string) => Promise<void>;
    logout: () => Promise<void>;
  };
  /** Portal only: outlets of the same login that must be switched to first. */
  siblings: SiblingOutlet[];
  switchTo?: (sibling: SiblingOutlet) => Promise<void>;
  /** Portal only: the outlet chosen earlier is no longer allowed; go back to the login's own. */
  resetOutlet?: () => Promise<void>;
  /** Portal only: leave the wheel. The link signs out instead. */
  leave?: () => void;
  signIn?: () => void;
}

type View =
  | { kind: 'loading' }
  | { kind: 'login' }
  /** After the OTP: "Verifying Access", "Access Granted!", then `then`. */
  | { kind: 'access'; then: View }
  | { kind: 'campaign'; campaign: CampaignView; state: Exclude<CampaignState, 'LIVE'> }
  | { kind: 'message'; words: Explanation }
  | { kind: 'list' }
  | {
      kind: 'entry';
      entry: EntryRow;
      state: EntryState;
      /** Changes when the wheel page must start afresh from the server's numbers. */
      serial: number;
      /**
       * A gift is chosen, so the claim form is open, also for a winner who comes back later. False while the outlet changes
       * the gift.
       */
      giftChosen: boolean;
      /** The form followed the gift page directly: then it is as in the original, without the chosen gift above it. */
      justChosen: boolean;
      /** The end was reached on this visit: thank-you page. An outlet that comes back later sees the wheel page, 0 left. */
      ended: boolean;
      delivery: DeliverySummary | null;
      /** The claim is over, but not (or not surely) with what was entered here: the page says so instead of a success. */
      loss: Loss | null;
    };

/**
 * changes = what was entered here was not saved · later = the outlet's details were received, and what it changed after
 * that was not saved · unknown = nobody can tell
 */
type Loss = 'changes' | 'later' | 'unknown';

const ALREADY_COMPLETED =
  'Your last changes were not saved: these details were already completed, by our team or from another page. If something needs to be corrected, please contact support.';
/** Sent before without a clear answer, and the present state cannot be read. */
const ALREADY_THERE =
  'Details for this prize were received, but we could not check whether they include your last changes. Please check your connection and tap Submit Details again.';
const LOSS_PAGES: Record<Loss, { title: string; text: string; closed: string }> = {
  changes: { title: 'Already Completed', text: ALREADY_COMPLETED, closed: 'Your last changes were not saved: your' },
  later: {
    title: 'Details Received',
    text: 'Your details were received, but the change you made afterwards was not saved. If something needs to be corrected, please contact support.',
    closed: 'Your last changes were not saved: your',
  },
  unknown: {
    title: 'Already Completed',
    text: 'Your claim is complete, but we could not confirm that your last details are the ones that were saved. Please contact support to check them.',
    closed: 'We could not confirm whether your last details were saved, but your',
  },
};

/** The same details, as they would be sent. */
const sameDraft = (a: ClaimDraft, b: ClaimDraft): boolean =>
  a.photo === b.photo && (Object.keys(a.values) as (keyof ClaimDraft['values'])[]).every((k) => a.values[k].trim() === b.values[k].trim());

/**
 * Details sent for one claim version without a clear answer, to see later what became of them. `drafts` hold PAN details,
 * so they go when the unfinished form goes; `dropped` then keeps, without any of it, what they would have told.
 */
interface UnclearSending {
  version: number;
  drafts: ClaimDraft[];
  dropped?: Loss | null;
}

/** One of these sendings was received. What does it not have of what was entered last (`draft`; null = form gone)? */
function lossOf({ drafts, dropped }: UnclearSending, draft: ClaimDraft | null): Loss | null {
  if (!draft) return dropped ?? null;
  if (drafts.length === 0) return isDraftChanged(draft) ? 'later' : (dropped ?? null);
  const same = drafts.filter((d) => sameDraft(d, draft)).length;
  if (same === 0) return 'later';
  return same === drafts.length && dropped === undefined ? null : 'unknown';
}

/** Same screen with the same content: nothing on it needs to change. */
function sameState(a: EntryState, b: EntryState): boolean {
  const facts = (s: EntryState) =>
    JSON.stringify([
      s.entryId, s.step, s.spinsUsed, s.spinsTotal, s.claim?.version, s.claim?.status, s.claim?.panNumberNeeded, s.claim?.panPhotoNeeded,
      s.gifts?.map((g) => [g.prizeId, g.name, g.imageKey]),
    ]);
  return facts(a) === facts(b);
}

const arrive = (entry: EntryRow, state: EntryState, serial: number): Extract<View, { kind: 'entry' }> => ({
  kind: 'entry', entry, state, serial, giftChosen: state.step === 'CLAIM', justChosen: false, ended: false, delivery: null, loss: null,
});

const isClaiming = (step: EntryState['step']) => step === 'CHOOSE_GIFT' || step === 'CLAIM';
/** The outlet can send nothing more. */
const isOver = (step: EntryState['step']) => step === 'THANK_YOU' || step === 'CLOSED';

/** Names the step on the screen. A new step starts at its top, without the messages of the one before. */
function stepOf(v: View): string {
  if (v.kind === 'campaign') return `campaign-${v.state}`;
  if (v.kind === 'message') return `message-${v.words.title}`;
  if (v.kind !== 'entry') return v.kind;
  const { step, gifts } = v.state;
  const wheel = step === 'SPIN' || ((step === 'THANK_YOU' || step === 'FINISHED') && !v.ended);
  return `${v.entry.entryId}-${wheel ? 'WHEEL' : step === 'CLAIM' && gifts && !v.giftChosen ? 'CHOOSE_GIFT' : step}`;
}

/**
 * The unfinished claim form, so that a page that takes its place for a while (a pause, a new sign-in) does not lose it.
 * It holds PAN details: in this page's memory only, for one outlet, and gone when it can no longer be sent.
 */
function createDraftKeeper() {
  let kept: { entryId: string; draft: ClaimDraft } | null = null;
  return {
    of: (entryId: string) => (kept?.entryId === entryId ? kept.draft : null),
    keep: (entryId: string, draft: ClaimDraft) => {
      kept = { entryId, draft };
    },
    clear: () => {
      kept = null;
    },
    /** Called with every page that is shown. */
    onPage: (v: View) => {
      const over =
        v.kind === 'list' ||
        (v.kind === 'campaign' && v.state === 'STOPPED') ||
        (v.kind === 'entry' && (v.entry.entryId !== kept?.entryId || ['THANK_YOU', 'FINISHED', 'CLOSED'].includes(v.state.step)));
      if (over) kept = null;
    },
  };
}

/** Which versions of the terms were ticked on this visit. In this page's memory only; the server keeps the acceptance. */
interface Ticks {
  /** Campaign link: the one shown at sign-in. It counts for every outlet of that mobile number. */
  signIn: string | null;
  byEntry: Record<string, string>;
  /** Outlets whose earlier acceptance was for an older version. */
  changed: Record<string, boolean>;
}
const NO_TICKS: Ticks = { signIn: null, byEntry: {}, changed: {} };

/** A blank line begins a new paragraph; other line breaks stay as they are. */
function termsOf(campaign: CampaignView | null): SpinTerms {
  const text = campaign?.terms?.trim() || 'The terms of this campaign are not available here. Please ask your company representative for them.';
  return {
    title: 'Terms and Conditions (Lucky Draw)',
    content: text.split(/\r?\n(?:[ \t]*\r?\n)+/).map((paragraph, i) => (
      <p key={i} className={styles.terms}>
        {paragraph}
      </p>
    )),
  };
}

const giftsOf = (state: EntryState): SpinGift[] =>
  (state.gifts ?? []).map((g) => ({ id: g.prizeId, name: g.name, imageUrl: spinImageUrl(g.imageKey) }));

export interface SpinFlowProps {
  door: SpinDoor;
  showFooter?: boolean;
  insets?: SpinInsets | null;
}

export function SpinFlow({ door, showFooter = true, insets = null }: SpinFlowProps) {
  const [brand, setBrand] = useState<SpinBrand>({});
  return (
    <SpinRoot brand={brand} showFooter={showFooter} insets={insets}>
      <Flow door={door} onBrand={setBrand} />
    </SpinRoot>
  );
}

function Flow({ door, onBrand }: { door: SpinDoor; onBrand: (brand: SpinBrand) => void }) {
  const { notify, dismiss } = useSpin();
  const [drafts] = useState(createDraftKeeper);
  const [view, setView] = useState<View>({ kind: 'loading' });
  const [entries, setEntries] = useState<EntryRow[]>([]);
  const [others, setOthers] = useState<OutletLists['others']>([]);
  const [ticks, setTicks] = useState(NO_TICKS);
  const [campaign, setCampaign] = useState<CampaignView | null>(null);
  const [switching, setSwitching] = useState(false);

  /** Raised by everything that loads or changes something, so that an older answer can never overwrite a newer one. */
  const run = useRef(0);
  /** Something is being sent, or the wheel is still turning to a result: no reload may give it away or replace it. */
  const busy = useRef(0);
  const turning = useRef(false);
  const serial = useRef(0);
  const otpRef = useRef('');
  /** The number of this visit's sign-in; an unfinished form is never carried over to another one. */
  const signedInWith = useRef<string | null>(null);
  /** By outlet. */
  const maybeSent = useRef(new Map<string, UnclearSending>());
  /** The page behind "Event Not Active". */
  const notActivePage = useRef<View | null>(null);
  const shown = useRef<View>(view);
  const doorRef = useRef(door);
  useEffect(() => {
    doorRef.current = door;
  });

  useStartAtTop(stepOf(view));

  const show = useCallback(
    (next: View) => {
      if (stepOf(next) !== stepOf(shown.current)) dismiss();
      const last = new Map(Array.from(maybeSent.current.keys(), (id) => [id, drafts.of(id)]));
      drafts.onPage(next);
      // Once the end is on the screen, the page itself remembers what it has to say.
      if (next.kind === 'entry' && isOver(next.state.step)) maybeSent.current.delete(next.entry.entryId);
      for (const [id, sent] of maybeSent.current) {
        const draft = last.get(id);
        if (draft && !drafts.of(id)) maybeSent.current.set(id, { version: sent.version, drafts: [], dropped: lossOf(sent, draft) });
      }
      shown.current = next;
      setView(next);
    },
    [dismiss, drafts],
  );

  /** The page for a failure that leaves nothing else to show. */
  const pageFor = useCallback((err: unknown, action: SpinAction, known: CampaignView | null): View => {
    const state = campaignStateOf(err);
    if (state && known) return { kind: 'campaign', campaign: known, state };
    const words = explain(err, action);
    return words.go === 'login' && doorRef.current.link ? { kind: 'login' } : { kind: 'message', words };
  }, []);

  /**
   * What a claim that is over does not have of what was entered here. `refused`: the details, or another gift, were just
   * refused. Another tab of the outlet cannot be told apart from this one: every page that follows is true for both.
   */
  const lossIn = useCallback(
    ({ entryId, step, claim }: EntryState, refused: 'details' | 'gift' | null): Loss | null => {
      // Sent back or edited since: a later end is not from that sending.
      if (step === 'CLAIM' && claim?.version !== maybeSent.current.get(entryId)?.version) maybeSent.current.delete(entryId);
      if (!isOver(step)) return null;
      const sent = maybeSent.current.get(entryId);
      const draft = drafts.of(entryId);
      if (!sent) return refused || (draft && isDraftChanged(draft)) ? 'changes' : null;
      // The first change after that version was somebody else's, so nothing sent from here was saved.
      if (claim && claim.version <= sent.version + 1 && (step === 'CLOSED' || claim.detailsBy === 'GIFSY')) return 'changes';
      if (step === 'CLOSED' || claim?.detailsBy !== 'OUTLET') return 'unknown';
      return refused === 'gift' ? 'later' : lossOf(sent, draft);
    },
    [drafts],
  );

  /** Works out from the server alone what to show. `autoOpen`: a single outlet needs no list. */
  const find = useCallback(
    async (id: number, wanted: string | null, autoOpen: boolean): Promise<View> => {
      const d = doorRef.current;
      let known: CampaignView | null = null;
      const current = () => id === run.current;
      try {
        if (d.link) {
          known = await d.link.campaign();
          if (current()) {
            setCampaign(known);
            onBrand(brandOf(known));
          }
          if (known.state !== 'LIVE') return { kind: 'campaign', campaign: known, state: known.state };
        }
        let lists: OutletLists;
        try {
          lists = await d.api.outlets();
        } catch (err) {
          if (codeOf(err) !== 'OUTLET_FORBIDDEN' || !d.resetOutlet) throw err;
          await d.resetOutlet();
          lists = await d.api.outlets();
        }
        const rows = lists.entries;
        if (current()) {
          setEntries(rows);
          setOthers(lists.others);
        }
        const entry = rows.find((r) => r.entryId === wanted) ?? (autoOpen && rows.length === 1 ? rows[0] : null);
        if (!entry) {
          if (current() && !d.link) onBrand(brandOf(new Set(rows.map((r) => r.campaign.code)).size === 1 ? rows[0].campaign : null));
          return { kind: 'list' };
        }
        known = entry.campaign;
        if (current()) onBrand(brandOf(known));
        if (known.state !== 'LIVE') return { kind: 'campaign', campaign: known, state: known.state };
        const state = await d.api.state(entry.entryId);
        settlePendingSpin(entry.entryId, state.spinsUsed);
        const wasSent = maybeSent.current.has(entry.entryId);
        const loss = lossIn(state, null);
        return { ...arrive(entry, state, ++serial.current), loss, ended: loss !== null || (wasSent && isOver(state.step)) };
      } catch (err) {
        return pageFor(err, 'load', known);
      }
    },
    [lossIn, onBrand, pageFor],
  );

  const load = useCallback(
    async (wanted: string | null, options: { quiet?: boolean; autoOpen?: boolean } = {}) => {
      const id = ++run.current;
      turning.current = false;
      if (!options.quiet) show({ kind: 'loading' });
      const next = await find(id, wanted, options.autoOpen ?? doorRef.current.siblings.length === 0);
      if (id === run.current) show(next);
    },
    [find, show],
  );

  /** Puts a newer state of the open outlet on the screen. */
  const apply = useCallback(
    (state: EntryState, more: { giftChosen?: boolean; ended?: boolean; delivery?: DeliverySummary } = {}) => {
      const now = shown.current;
      if (now.kind !== 'entry' || now.entry.entryId !== state.entryId) return;
      settlePendingSpin(state.entryId, state.spinsUsed);
      const isNews = Object.keys(more).length === 0;
      if (isNews && sameState(now.state, state)) return;
      // Read while a choice or the details were being sent: that was refused.
      const refused = busy.current === 0 ? null : now.state.step === 'CLAIM' && (now.giftChosen || !now.state.gifts) ? 'details' : 'gift';
      const loss = isOver(now.state.step) && isOver(state.step) ? now.loss : isNews && isClaiming(now.state.step) ? lossIn(state, refused) : null;
      show({
        ...now,
        state,
        serial: ++serial.current,
        giftChosen: (more.giftChosen ?? now.giftChosen) && state.step === 'CLAIM',
        justChosen: more.giftChosen ?? now.justChosen,
        // Also when another tab sent the details while this one had the gifts or the form open.
        ended: (more.ended ?? now.ended) || (isClaiming(now.state.step) && state.step === 'THANK_YOU'),
        delivery: more.delivery ?? now.delivery,
        loss,
      });
    },
    [lossIn, show],
  );

  /** Reads the open outlet again. Without a connection the current screen stays as it is, and also when `keep` says so. */
  const refresh = useCallback(async (keep?: (state: EntryState) => boolean) => {
    const now = shown.current;
    if (now.kind !== 'entry') return;
    const id = ++run.current;
    try {
      const state = await doorRef.current.api.state(now.entry.entryId);
      if (id === run.current && !keep?.(state)) apply(state);
    } catch (err) {
      const words = explain(err, 'load');
      if (id !== run.current || words.go === 'stay') return;
      const next = pageFor(err, 'load', now.entry.campaign);
      show(next);
      if (next.kind === 'login') notify({ title: words.title, description: words.text, problem: true });
    }
  }, [apply, notify, pageFor, show]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the first read from the server; the page starts as "loading"
    void load(outletInAddress());
    const onBack = () => void load(outletInAddress());
    // Another tab may have gone further, the campaign may have stopped, or the browser brought back an old page.
    const onReturn = () => {
      if (document.visibilityState !== 'visible' || busy.current > 0 || turning.current) return;
      const now = shown.current;
      if (now.kind === 'entry') void refresh();
      else if (now.kind === 'campaign' || now.kind === 'list') void load(outletInAddress(), { quiet: true });
    };
    const onPageShow = (e: PageTransitionEvent) => e.persisted && onReturn();
    window.addEventListener('popstate', onBack);
    window.addEventListener('pageshow', onPageShow);
    document.addEventListener('visibilitychange', onReturn);
    return () => {
      run.current += 1;
      window.removeEventListener('popstate', onBack);
      window.removeEventListener('pageshow', onPageShow);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [load, refresh]);

  /** The server wants a tick for these terms. They take the place of the ones here; what was typed stays. */
  const askForTerms = (err: SpinApiError) => {
    const now = shown.current;
    if (now.kind !== 'entry') return;
    const { entryId } = now.entry;
    const { terms, termsHash } = err.details;
    const newer = typeof terms === 'string' && typeof termsHash === 'string' ? { terms, termsHash } : {};
    if (door.link) setCampaign((c) => c && { ...c, ...newer });
    setTicks(({ byEntry, changed }) => ({
      signIn: null,
      byEntry: { ...byEntry, [entryId]: '' },
      changed: { ...changed, [entryId]: err.code === 'TERMS_CHANGED' },
    }));
    show({ ...now, entry: { ...now.entry, termsAccepted: false, campaign: { ...now.entry.campaign, ...newer } } });
  };

  /**
   * What an outlet still has to tick before it may spin or claim (null = nothing), and the version to send: left out only
   * when the server has the acceptance already.
   */
  const termsFor = ({ entryId, termsAccepted, campaign: of }: EntryRow): { request: TermsRequest | null; hash?: string } => {
    const atSignIn = ticks.signIn !== null && ticks.signIn === of.termsHash;
    const agreed = ticks.byEntry[entryId] === of.termsHash;
    const hash = atSignIn || agreed ? of.termsHash : undefined;
    if (termsAccepted !== false || atSignIn) return { request: null, hash };
    return {
      hash,
      request: {
        terms: termsOf(of),
        agreed,
        changed: ticks.changed[entryId] || ticks.signIn !== null,
        onAgree: (yes) => {
          dismiss();
          setTicks((t) => ({ ...t, byEntry: { ...t.byEntry, [entryId]: yes ? of.termsHash : '' } }));
        },
      },
    };
  };

  /** Sends one action. A refusal is turned into words for the current screen, and into the right screen if it changed. */
  const act = async <T,>(action: SpinAction, known: CampaignView | null, work: () => Promise<T>): Promise<T> => {
    const id = ++run.current;
    busy.current += 1;
    try {
      return await work();
    } catch (err) {
      if (id === run.current) {
        const { go } = explain(err, action);
        if (err instanceof SpinApiError && (err.code === 'TERMS_CHANGED' || err.code === 'TERMS_NOT_ACCEPTED')) askForTerms(err);
        if (action === 'spin' && campaignStateOf(err)) {
          // "Event Not Active" on the wheel, as in the original. The campaign's own page follows when that is closed.
          notActivePage.current = pageFor(err, action, known);
        } else if (action === 'spin' && codeOf(err) === 'NO_SPINS') {
          // "No Spins Left" on the wheel, unless a gift is waiting because another tab made the last spin.
          await refresh((state) => !isClaiming(state.step));
        } else if (go === 'page' || go === 'login') show(pageFor(err, action, known));
        else if (go === 'refresh') await refresh();
      }
      // The page that replaced the screen already says why; a message on top would only repeat it.
      if (shown.current.kind === 'campaign' || shown.current.kind === 'message') throw new SpinScreenError('page-shown');
      throw screenError(err, action);
    } finally {
      busy.current -= 1;
    }
  };

  // ── the campaign link's sign-in ─────────────────────────────────────────────────────────────────────────────────

  const sendOtp = async (mobile: string) => {
    const { link } = door;
    if (!link) return;
    await act('otp', campaign, async () => {
      otpRef.current = (await link.sendOtp(mobile)).otpRef;
    });
  };

  const verifyOtp = async (mobile: string, otp: string) => {
    const { link } = door;
    if (!link) return;
    await act('verify', campaign, () => link.verifyOtp(mobile, otpRef.current, otp));
    otpRef.current = '';
    // Also when the earlier number is not known, as after a reload: this may be another person.
    if (signedInWith.current !== mobile) {
      drafts.clear();
      maybeSent.current.clear();
    }
    signedInWith.current = mobile;
    // The box on the sign-in page was ticked for the terms shown there, which may differ from those that load now.
    setTicks({ ...NO_TICKS, signIn: campaign?.termsHash ?? null });
    const id = ++run.current;
    // The OTP page says "Verifying..." until this is known, as in the original.
    const then = await find(id, outletInAddress(), true);
    if (id !== run.current) return;
    // A winner who still has to choose or claim goes straight there; "Access Granted!" only before the wheel or the list.
    const straight = then.kind === 'entry' ? isClaiming(then.state.step) : then.kind !== 'list';
    show(straight ? then : { kind: 'access', then });
  };

  const signOut = async () => {
    const { link } = door;
    if (!link) return;
    const id = ++run.current;
    try {
      await link.logout();
    } catch (err) {
      throw screenError(err, 'load');
    }
    drafts.clear();
    maybeSent.current.clear();
    signedInWith.current = null;
    if (id !== run.current) return;
    setEntries([]);
    setTicks(NO_TICKS);
    writeAddress(null, 'replaceState');
    show({ kind: 'login' });
  };

  // ── moving between outlets ──────────────────────────────────────────────────────────────────────────────────────

  const severalOutlets = entries.length + door.siblings.length > 1;

  const open = (entry: EntryRow) => {
    writeAddress(entry.entryId, 'pushState');
    void load(entry.entryId);
  };
  const toList = () => {
    writeAddress(null, 'replaceState');
    void load(null, { autoOpen: false });
  };
  const switchTo = async (sibling: SiblingOutlet) => {
    if (switching || !door.switchTo) return;
    setSwitching(true);
    try {
      await door.switchTo(sibling);
      writeAddress(null, 'replaceState');
      await load(null, { autoOpen: true });
      const now = shown.current;
      if (now.kind === 'entry') writeAddress(now.entry.entryId, 'pushState');
    } catch {
      notify({ title: 'Could not switch', description: 'We could not switch to that outlet. Please try again.', problem: true });
    } finally {
      setSwitching(false);
    }
  };

  /** "Exit": back to the other outlets if there are any, else out. */
  const exit = async () => {
    if (severalOutlets) toList();
    else if (door.leave) door.leave();
    else await signOut();
  };

  /** Runs a button's work and says so when it fails. */
  const reportFailure = (work: Promise<void>) =>
    void work.catch((err: unknown) =>
      notify({ title: 'Error', description: err instanceof SpinScreenError && err.message ? err.message : 'Please try again.', problem: true }),
    );

  const reload: PageAction = { label: 'Try Again', onClick: () => void load(outletInAddress()) };
  const leaveAction: PageAction = door.leave
    ? { label: 'Back to Home', onClick: door.leave }
    : { label: 'Sign Out', onClick: () => reportFailure(signOut()) };
  const listAction: PageAction = { label: 'Choose Another Outlet', onClick: toList };

  // ── pages ───────────────────────────────────────────────────────────────────────────────────────────────────────

  switch (view.kind) {
    case 'loading':
      return <LoadingPage />;

    case 'login': {
      if (!door.link) return <LoadingPage />;
      return (
        <LoginScreen
          terms={termsOf(campaign)}
          onSendOtp={sendOtp}
          onVerifyOtp={verifyOtp}
        />
      );
    }

    case 'access': {
      const { then } = view;
      return (
        <AuthorizationScreen
          status="authorized"
          participantName={then.kind === 'entry' ? then.entry.outletName : undefined}
          onContinue={() => show(then)}
        />
      );
    }

    case 'campaign': {
      const words = campaignWords(view.state);
      const opens = view.state === 'NOT_STARTED' ? formatClosing(view.campaign.startAt) : null;
      return (
        <MessagePage
          title={words.title}
          text={words.text}
          detail={opens ? `${view.campaign.name} · Opens on ${opens}` : view.campaign.name}
          actions={[
            ...(view.state === 'STOPPED' ? [] : [{ label: 'Check Again', onClick: reload.onClick }]),
            ...(severalOutlets && !door.link ? [listAction] : []),
            ...(door.leave ? [leaveAction] : []),
          ]}
        />
      );
    }

    case 'message': {
      const { title, text, button } = view.words;
      return (
        <MessagePage
          title={title}
          text={text}
          actions={[
            ...(button === 'retry' ? [reload] : []),
            ...(button === 'sign-in' && door.signIn ? [{ label: 'Sign In Again', onClick: door.signIn }] : []),
            ...(button === 'retry' && severalOutlets ? [listAction] : []),
            ...(door.leave ? [leaveAction] : []),
          ]}
        />
      );
    }

    case 'list':
      return (
        <OutletListPage
          entries={entries}
          siblings={door.siblings}
          others={others}
          busy={switching}
          onOpen={open}
          onSwitch={(s) => void switchTo(s)}
          leave={leaveAction}
        />
      );

    case 'entry': {
      // An owner whose portal went straight to one outlet would not see the list that tells this.
      const giftElsewhere =
        !door.link &&
        (entries.some((e) => e.entryId !== view.entry.entryId && waitingGift(e)) ||
          others.some((o) => door.siblings.some((s) => s.partnerId === o.partnerId) && o.entries.some((e) => waitingGift(e))));
      return (
        <div className={severalOutlets ? `${styles.stage} ${styles.withChange}` : styles.stage}>
          {renderEntry(view)}
          {severalOutlets && (
            <button type="button" className={giftElsewhere ? `${styles.change} ${styles.changeWaiting}` : styles.change} onClick={toList}>
              {giftElsewhere ? 'Gift waiting at another outlet' : 'Change outlet'}
            </button>
          )}
        </div>
      );
    }
  }

  function renderEntry(v: Extract<View, { kind: 'entry' }>) {
    const { entry, state } = v;
    const { entryId } = entry;
    const tier = tierLookOf(state.tierName, state.tierColours);
    const terms = termsFor(entry);

    /**
     * Sends one change. When the API cannot say whether it was saved, the outlet is not asked to do anything until the
     * state has been read again: `saved` gives the result if it was saved after all, else null.
     */
    const certain = async <T,>(send: () => Promise<T>, saved: (state: EntryState) => T | null | Promise<T>): Promise<T> => {
      try {
        return await send();
      } catch (err) {
        if (codeOf(err) !== 'MAYBE_SAVED') throw err;
        const result = await saved(await door.api.state(entryId));
        if (result === null) throw new SpinApiError('NOT_SAVED');
        return result;
      }
    };

    const onSpin = async ({ requestKey }: { requestKey: string }): Promise<SpinOutcome> => {
      turning.current = true;
      try {
        return await act('spin', entry.campaign, async () => {
          const open = shown.current;
          const usedBefore = open.kind === 'entry' ? open.state.spinsUsed : state.spinsUsed;
          const key = pendingSpinKey(entryId, requestKey, usedBefore);
          const send = () => door.api.spin(entryId, key, terms.hash);
          // Saved after all: the same key brings its result, so the wheel still turns to it.
          const answer = await certain(send, (s) => (s.spinsUsed > usedBefore ? send() : null));
          spinResultArrived(entryId, key);
          const now = shown.current;
          if (now.kind === 'entry' && now.serial === v.serial) {
            // Remembered without drawing it: the wheel page counts for itself, after the wheel has stopped.
            shown.current = {
              ...now,
              entry: { ...now.entry, termsAccepted: true },
              state: { ...now.state, spinsTotal: answer.spinsTotal, spinsUsed: answer.spinsTotal - answer.spinsRemaining, hasWon: answer.hasWon },
            };
          }
          // The screen says when the result is on it (`onResultShown`, `afterLastSpin`).
          return { result: answer.result === 'WIN' ? 'win' : 'lose', spinsRemaining: answer.spinsRemaining, spinNumber: answer.spinNumber };
        });
      } catch (err) {
        turning.current = false;
        throw err;
      }
    };

    /** The server knows about every earlier win, also after a refresh, so it decides between the gifts and the end page. */
    const afterLastSpin = async () => {
      const now = shown.current;
      if (now.kind !== 'entry' || now.entry.entryId !== entryId) return;
      // Still `turning`: a reload on coming back to the tab would drop this answer and leave the used-up wheel standing.
      const id = ++run.current;
      try {
        const next = await door.api.state(entryId);
        if (id !== run.current) return;
        turning.current = false;
        apply(next, { ended: true });
        if (next.step === 'CHOOSE_GIFT' && !next.gifts?.length) {
          notify({
            title: 'No prizes available',
            description: "We couldn't find any prizes to show. You can retry from the next screen.",
            problem: true,
          });
        }
      } catch (err) {
        if (id !== run.current) return;
        turning.current = false;
        if (explain(err, 'load').go !== 'stay') return show(pageFor(err, 'load', entry.campaign));
        // As in the original: a winner goes on to the gift page, which has a Retry button; the others need nothing more.
        const { hasWon } = now.state;
        apply({ ...now.state, spinsRemaining: 0, step: hasWon ? 'CHOOSE_GIFT' : 'FINISHED', gifts: hasWon ? [] : null }, { ended: true });
        if (hasWon) {
          notify({
            title: "Couldn't load prizes",
            description: 'Something went wrong loading your prizes. Please retry.',
            problem: true,
          });
        }
      }
    };

    /** The page that says that the claim is over says it all; a red message on top would only contradict or repeat it. */
    const orPageShown = (err: unknown): never => {
      const now = shown.current;
      throw now.kind === 'entry' && isOver(now.state.step) ? new SpinScreenError('page-shown') : err;
    };

    const chooseGift = async (prizeId: string) => {
      const next = await act('gift', entry.campaign, () =>
        certain(
          () => door.api.chooseGift(entryId, prizeId),
          (s) => (s.step === 'CLAIM' && s.claim?.prizeId === prizeId ? s : null),
        ),
      ).catch(orPageShown);
      apply(next, { giftChosen: true });
    };

    const retryGifts = async (): Promise<SpinGift[]> => {
      const next = await act('load', entry.campaign, () => door.api.state(entryId));
      apply(next);
      return giftsOf(next);
    };

    const submit = async (d: ClaimDetails) => {
      const address = [d.addressLine1, d.addressLine2].filter(Boolean).join(', ');
      if (address.length > 500) throw new SpinScreenError('other', 'The address is too long. Please keep it under 500 letters.');
      const version = state.claim?.version ?? 0;
      const send = () =>
        door.api.claim(entryId, {
          version,
          name: d.fullName,
          address,
          city: d.city,
          state: d.state,
          pincode: d.pincode,
          panNumber: d.pan,
          panPhoto: d.panPhoto,
          termsHash: terms.hash,
        });
      const draft = drafts.of(entryId);
      const mayBeSaved = () => {
        const before = maybeSent.current.get(entryId);
        const sent = before?.version === version ? before : { version, drafts: [] };
        const now = draft ? { ...sent, drafts: [...sent.drafts, draft] } : sent;
        // The outlet may have left the form while this was on its way.
        maybeSent.current.set(entryId, drafts.of(entryId) ? now : { version, drafts: [], dropped: lossOf(now, draft) });
      };
      /** Of the sending, and the last one: that of the look afterwards, if that was refused. */
      let refusal: unknown;
      let failure: unknown;
      try {
        await act('claim', entry.campaign, async () => {
          try {
            const next = await send();
            apply(next, { ended: true, delivery: { name: d.fullName, address: formatClaimAddress(d) } });
          } catch (err) {
            refusal = failure = err;
            const code = codeOf(err);
            if (code === 'NETWORK' || code === 'SERVER' || code === 'MAYBE_SAVED') mayBeSaved();
            if (code !== 'MAYBE_SAVED') throw err;
            const now = await door.api.state(entryId).catch((e: unknown) => {
              failure = e;
              throw e;
            });
            if (isOver(now.step)) return apply(now);
            // The same version still waits for its details, so nothing was saved. Another one: it went on since.
            const waits = now.claim?.version === version;
            if (waits) maybeSent.current.delete(entryId);
            throw new SpinApiError(waits ? 'NOT_SAVED' : 'DETAILS_CHANGED');
          }
        });
      } catch (err) {
        const now = shown.current;
        if (now.kind !== 'entry' || now.entry.entryId !== entryId) throw err;
        if (isOver(now.state.step)) return orPageShown(err);
        // The present state could not be read, so the form is still there.
        const unsure = maybeSent.current.has(entryId);
        if (codeOf(refusal) === 'ALREADY_SUBMITTED') throw new SpinScreenError('other', unsure ? ALREADY_THERE : ALREADY_COMPLETED);
        const words = unsure ? stillUnsure(failure) : null;
        if (words) throw new SpinScreenError('other', words);
        // The PAN was approved in the outlet's registration meanwhile; it is used, and the fields for it are gone.
        const typedPan = d.pan !== null || d.panPhoto !== null;
        const { claim } = now.state;
        if (codeOf(refusal) === 'DETAILS_CHANGED' && typedPan && claim && !claim.panNumberNeeded && !claim.panPhotoNeeded) {
          throw new SpinScreenError(
            'other',
            'Your PAN is already approved in your registration, so that one will be used and not what you entered here. Please check your details and submit again.',
          );
        }
        throw err;
      }
    };

    const gifts = (
      <PrizeSelectionScreen
        key={`gifts-${entryId}`}
        tier={tier}
        gifts={giftsOf(state)}
        initialGiftId={state.claim?.prizeId}
        onRetryLoad={retryGifts}
        onClaim={chooseGift}
      />
    );

    const wheel = (
      <SpinHubScreen
        key={`wheel-${v.serial}`}
        participantName={state.outletName}
        tier={tier}
        spinsTotal={state.spinsTotal}
        initialSpinsRemaining={state.spinsRemaining}
        initialHistory={(state.spins ?? []).map((s) => ({ spinNumber: s.spinNumber, result: s.result === 'WIN' ? 'win' : 'lose' }))}
        casesPurchased={state.casesPurchased}
        closesAt={entry.campaign.endAt}
        terms={terms.request && state.step === 'SPIN' ? terms.request : null}
        onSpin={onSpin}
        onResultShown={() => {
          turning.current = false;
          // Draws what `onSpin` only remembered: the tick goes once the server has it.
          setView(shown.current);
        }}
        onClaimReady={afterLastSpin}
        onFinishedWithoutWin={() => void afterLastSpin()}
        onNotActive={() => {
          if (notActivePage.current) show(notActivePage.current);
        }}
        onExit={exit}
      />
    );

    switch (state.step) {
      case 'SPIN':
        return wheel;

      case 'CHOOSE_GIFT':
        return gifts;

      case 'CLAIM': {
        const { claim } = state;
        if (!claim) break;
        if (state.gifts && !v.giftChosen) return gifts;
        const sentBack = claim.status === 'SENT_BACK';
        const ask = (needed: boolean) => (needed ? 'required' : sentBack ? 'optional' : 'no') as 'required' | 'optional' | 'no';
        const { name, address, city, state: region, pincode } = claim.details ?? {};
        return (
          <ClaimScreen
            // A new version may have other details in it: those are shown, and the rest of what was typed stays.
            key={`claim-${entryId}-${claim.version}`}
            prefill={{
              fullName: name ?? '',
              addressLine1: address ?? '',
              city: city ?? '',
              state: region ?? '',
              pincode: pincode ?? '',
            }}
            panNumberAsk={ask(claim.panNumberNeeded)}
            panPhotoAsk={ask(claim.panPhotoNeeded)}
            askForPhone={false}
            terms={terms.request}
            draft={drafts.of(entryId)}
            onDraft={(draft) => drafts.keep(entryId, draft)}
            onSubmit={submit}
            intro={
              <>
                {sentBack && (
                  <div className={`${styles.note} ${styles.sentBack}`} role="note">
                    <p>
                      <strong>Please correct your details</strong>
                    </p>
                    <p>{claim.sentBackReason || 'Some of your details need to be corrected.'}</p>
                  </div>
                )}
                {claim.giftName && (sentBack || !v.justChosen) && (
                  <ChosenGift
                    name={claim.giftName}
                    imageUrl={spinImageUrl(claim.giftImageKey)}
                    // After the details were sent once, the gift is fixed and the server lists none.
                    onChange={state.gifts ? () => show({ ...v, giftChosen: false }) : undefined}
                  />
                )}
              </>
            }
          />
        );
      }

      case 'THANK_YOU':
        if (v.loss) {
          return (
            <MessagePage
              title={LOSS_PAGES[v.loss].title}
              text={LOSS_PAGES[v.loss].text}
              actions={[{ label: 'Exit', onClick: () => reportFailure(exit()) }]}
            />
          );
        }
        if (!v.ended) return wheel;
        return <ThankYouScreen won participantName={state.outletName} delivery={v.delivery} onExit={exit} />;

      case 'FINISHED':
        if (!v.ended) return wheel;
        return <ThankYouScreen won={false} participantName={state.outletName} onExit={exit} />;

      case 'CLOSED':
        return (
          <MessagePage
            title="Claim Closed"
            text={`${v.loss ? LOSS_PAGES[v.loss].closed : 'Your'} prize claim is closed. Please contact support if you have a question.`}
            actions={[{ label: 'Exit', onClick: () => reportFailure(exit()) }]}
          />
        );
    }
    return <MessagePage title="Something Went Wrong" text="We could not show this page. Please try again." actions={[reload]} />;
  }
}
