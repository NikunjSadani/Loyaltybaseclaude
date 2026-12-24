'use client';

/**
 * Outlet microsite /sc/[token] (SCRATCH-CARD-MODULE-DESIGN.md §7.2, WP-W6). TENANT-SCOPED, public (no session).
 *
 *   details  (LINK_SENT)        — read-only render of the GET; the outlet's "Continue" tap calls POST /opened (M6:
 *                                  the first render never writes, so link-preview crawlers change nothing)
 *   upi      (OPENED / no UPI)  — scan or type the UPI (+ confirm), one T&C + consent checkbox → POST /upi
 *   grid     (UPI confirmed)    — always 6 cards (D16), up to cardCount scratchable; a tap opens the scratch modal;
 *                                  30 % scratched → POST /reveal → the returned amount is painted (never before)
 *   done                        — congratulations with the total + payout promise; reopening a finished link shows
 *                                  an "already scratched" summary
 *   problems                    — INVALID / REPLACED / CLOSED / NO_LONGER_VALID / NETWORK screens (StatusScreen), each honest.
 *
 * The server reveals slots in order; the grid position the outlet tapped is purely visual. On reload the revealed
 * amounts fill the first grid positions. Every reveal answer re-syncs the grid with the server's `revealed` list (the
 * returned card at the tapped position, any other revealed card missing from the grid in the first free position), so
 * the grid never shows fewer revealed cards than the server has.
 * Lost replies (2026-12-04): each opened dialog gets ONE reveal key, re-sent by "Try again" — the server answers a
 * repeat with the card that key already revealed, so a timed-out reveal never skips a card or reveals two.
 * Text drawn straight on the campaign gradient is dark or white by luminance (theme.ts), so any gradient is readable.
 * The outlet may close the scratch dialog while a reveal is in flight; a late answer still lands on the grid (the
 * card WAS revealed) but never drives a dialog opened since for another card.
 */
import { useCallback, useMemo, useRef, useState } from 'react';
import { gradientReadability, gradientStyle, DEFAULT_GRADIENT, TONE_TEXT } from '@/app/sc/[token]/theme';
import { BrandWordmark } from './BrandWordmark';
import { StatusScreen, type LinkProblem } from './StatusScreen';
import { UpiStep, type UpiSubmit } from './UpiStep';
import { ScratchCardModal, type RevealPhase } from './ScratchCardModal';
import { formatMeasure, measureOf } from '@/lib/scratch/measure';
import { confettiBurst } from './confetti';
import {
  formatRupees,
  newRevealKey,
  scratchPublicApi,
  type ApiResult,
  type MicrositeInitial,
  type PublicCard,
  type PublicView,
} from './scratch-public-api';

type Step = 'details' | 'upi' | 'grid' | 'done';

function problemOf(initial: MicrositeInitial): LinkProblem | null {
  switch (initial.state) {
    case 'INVALID':
      return { kind: 'INVALID' };
    case 'NETWORK':
      return { kind: 'NETWORK' };
    case 'REPLACED':
      return { kind: 'REPLACED', message: initial.message };
    case 'CLOSED':
      return { kind: 'CLOSED', message: initial.message };
    case 'NO_LONGER_VALID':
      return { kind: 'NO_LONGER_VALID', message: initial.message };
    default:
      return null;
  }
}

function stepOf(v: PublicView): Step {
  if (v.revealed.length >= v.cardCount) return 'done';
  if (v.progress === 'LINK_SENT') return 'details';
  if (!v.upi.present) return 'upi';
  return 'grid';
}

/** grid index → revealed card; the already-revealed cards take the first positions. */
function initialPlacement(revealed: PublicCard[]): Record<number, PublicCard> {
  const out: Record<number, PublicCard> = {};
  revealed.forEach((c, i) => (out[i] = c));
  return out;
}

/** The client's colour wordmark, resolved by the page from the host; absent → no logo (the page as it was before). */
export interface MicrositeLogo {
  src: string;
  alt: string;
}

export function ScratchMicrosite({ token, initial, logo }: { token: string; initial: MicrositeInitial; logo?: MicrositeLogo }) {
  const [problem, setProblem] = useState<LinkProblem | null>(problemOf(initial));
  const [view, setView] = useState<PublicView | null>(initial.state === 'OK' ? initial : null);
  const [step, setStep] = useState<Step>(initial.state === 'OK' ? stepOf(initial) : 'details');
  const [alreadyDone] = useState(initial.state === 'OK' && initial.revealed.length >= initial.cardCount);
  const [placed, setPlaced] = useState<Record<number, PublicCard>>(initial.state === 'OK' ? initialPlacement(initial.revealed) : {});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [active, setActive] = useState<number | null>(null);
  const [phase, setPhase] = useState<RevealPhase>({ kind: 'scratching' });
  /** Bumped whenever a dialog opens (odd) or closes (even): an answer for an older dialog must not drive the current one. */
  const dialogGen = useRef(0);
  /** The open dialog's reveal key — new per opened dialog, reused by its "Try again". */
  const revealKey = useRef<string | null>(null);

  const gradient = view?.campaign.gradient ?? (initial.state === 'CLOSED' ? initial.gradient : undefined) ?? DEFAULT_GRADIENT;
  const tone = TONE_TEXT[gradientReadability(gradient).tone];

  /** A typed link-level refusal switches to its screen; anything else stays inline. Returns true if handled. */
  const handleLinkRefusal = useCallback((r: Extract<ApiResult<unknown>, { ok: false }>): boolean => {
    if (r.state === 'INVALID') setProblem({ kind: 'INVALID' });
    else if (r.state === 'REPLACED') setProblem({ kind: 'REPLACED', message: r.message });
    else if (r.state === 'CLOSED') setProblem({ kind: 'CLOSED', message: r.message });
    else if (r.state === 'NO_LONGER_VALID') setProblem({ kind: 'NO_LONGER_VALID', message: r.message });
    else return false;
    setActive(null);
    return true;
  }, []);

  const reload = async () => {
    setBusy(true);
    const r = await scratchPublicApi.view(token);
    setBusy(false);
    if (!r.ok) {
      if (!handleLinkRefusal(r)) setProblem({ kind: 'NETWORK' });
      return;
    }
    const d = r.data;
    if (d.state !== 'OK') {
      setProblem(problemOf(d));
      return;
    }
    setProblem(null);
    setView(d);
    setStep(stepOf(d));
    setPlaced(initialPlacement(d.revealed));
  };

  const onContinue = async () => {
    setBusy(true);
    setError(null);
    const r = await scratchPublicApi.opened(token);
    setBusy(false);
    if (!r.ok) {
      if (!handleLinkRefusal(r)) setError(r.message);
      return;
    }
    setView((v) => (v ? { ...v, progress: r.data.progress } : v));
    setStep(view && view.upi.present ? 'grid' : 'upi');
  };

  const onUpi = async (s: UpiSubmit) => {
    setBusy(true);
    setError(null);
    const r = await scratchPublicApi.upi(token, s);
    setBusy(false);
    if (!r.ok) {
      if (!handleLinkRefusal(r)) setError(r.message);
      return;
    }
    setView((v) => (v ? { ...v, upi: r.data.upi, progress: r.data.progress } : v));
    setStep('grid');
  };

  const onThreshold = async () => {
    if (active === null) return;
    const gen = dialogGen.current;
    const at = active;
    if (!revealKey.current) revealKey.current = newRevealKey();
    setPhase({ kind: 'revealing' });
    const r = await scratchPublicApi.reveal(token, revealKey.current);
    const current = dialogGen.current === gen;
    if (!r.ok) {
      if (handleLinkRefusal(r)) return;
      if (current) setPhase({ kind: 'error', message: r.message });
      return;
    }
    const { card, revealed } = r.data;
    setView((v) => (v ? { ...v, revealed, totalRevealedPaise: r.data.totalPaise } : v));
    if (!current) {
      // The outlet closed this dialog before the answer came: show the card on the grid, nothing else.
      setPlaced((p) => placeRevealed(p, at, card, revealed));
      if (revealed.length >= r.data.cardCount && dialogGen.current % 2 === 0) setStep('done');
      return;
    }
    if (card) {
      setPlaced((p) => placeRevealed(p, at, card, revealed));
      setPhase({ kind: 'revealed', amountPaise: card.amountPaise });
      confettiBurst();
    } else {
      // Nothing new revealed for this tap (another window / an earlier dialog): show every revealed card, honestly.
      setPlaced((p) => placeRevealed(p, at, null, revealed));
      setPhase({ kind: 'raced' });
    }
  };

  const openCard = (i: number) => {
    dialogGen.current++;
    revealKey.current = newRevealKey();
    setPhase({ kind: 'scratching' });
    setActive(i);
  };

  const closeModal = () => {
    dialogGen.current++;
    revealKey.current = null;
    setActive(null);
    setPhase({ kind: 'scratching' });
    if (view && view.revealed.length >= view.cardCount) setStep('done');
  };

  const total = useMemo(() => (view ? view.revealed.reduce((a, c) => a + c.amountPaise, 0) : 0), [view]);

  return (
    <main className="flex min-h-screen flex-col px-4 py-6" style={gradientStyle(gradient)}>
      <div className="mx-auto flex w-full max-w-2xl flex-1 flex-col justify-center">
        {/* On a white plate: a brand colour can't be relied on to show up on whatever gradient the campaign uses. */}
        <BrandWordmark
          src={logo?.src}
          alt={logo?.alt ?? ''}
          className="h-10 w-auto max-w-full object-contain"
          plateClassName="mx-auto mb-4 max-w-full rounded-xl bg-white px-4 py-2 shadow"
        />
        {problem ? (
          <StatusScreen problem={problem} onRetry={reload} retrying={busy} />
        ) : view ? (
          <>
            <header className="mb-6 text-center">
              <p className={`text-sm font-semibold uppercase tracking-wide ${tone.soft}`}>Welcome to</p>
              <h1 className={`break-words text-3xl font-bold md:text-4xl ${tone.strong}`}>{view.campaign.name}</h1>
              {view.campaign.productLabel && (
                <p className={`mt-1 break-words text-lg font-semibold ${tone.strong}`}>{view.campaign.productLabel}</p>
              )}
            </header>

            {(step === 'details' || step === 'upi') && (
              <section className="rounded-2xl bg-white/95 p-6 shadow-2xl">
                <Details view={view} />
                {step === 'details' ? (
                  <>
                    {error && (
                      <p role="alert" className="mt-4 rounded-md border border-red-300 bg-red-50 p-3 text-sm font-semibold text-red-700">
                        {error}
                      </p>
                    )}
                    <button
                      type="button"
                      onClick={onContinue}
                      disabled={busy}
                      className="mt-6 h-14 w-full rounded-lg bg-purple-700 text-lg font-semibold text-white disabled:opacity-60"
                    >
                      {busy ? 'Please wait…' : 'Continue'}
                    </button>
                  </>
                ) : (
                  <div className="mt-6">
                    <UpiStep
                      upi={view.upi}
                      termsUrl={view.campaign.termsUrl}
                      submitting={busy}
                      serverError={error}
                      onSubmit={onUpi}
                      onEdit={() => setError(null)}
                    />
                  </div>
                )}
              </section>
            )}

            {step === 'grid' && (
              <Grid view={view} placed={placed} tone={tone} onPick={openCard} />
            )}

            {step === 'done' && <Done view={view} total={total} alreadyDone={alreadyDone} />}

            {active !== null && (
              <ScratchCardModal
                phase={phase}
                gradient={view.campaign.gradient}
                payoutPromiseText={view.campaign.payoutPromiseText}
                refCode={view.ref}
                onThreshold={onThreshold}
                onClose={closeModal}
              />
            )}
          </>
        ) : null}
        <p className={`mt-8 text-center text-xs ${tone.soft}`}>For support, contact your sales representative.</p>
      </div>
    </main>
  );
}

function Details({ view }: { view: PublicView }) {
  const rows: [string, string][] = [
    ['Outlet ID', view.outletCode],
    ...(view.outletName ? ([['Outlet name', view.outletName]] as [string, string][]) : []),
    ['Mobile number', view.maskedMobile],
    // Purchase-value campaigns (owner 2026-12-17): the figure is THIS redemption's increase in the outlet's purchase
    // value, so it reads "Purchase value added"; CASES campaigns exactly as before.
    measureOf(view.measure ?? view.campaign?.measure) === 'VALUE_INR'
      ? ['Purchase value added', formatMeasure(view.casesBought, 'VALUE_INR')]
      : ['Cases bought', view.casesBought],
    // "Hide the tier from reps and outlets" (owner 2026-12-07): no Club row when the server leaves it out.
    ...(view.club ? ([['Club', view.club]] as [string, string][]) : []),
    ['Scratch cards', String(view.cardCount)],
  ];
  return (
    <div className="rounded-lg bg-purple-50 p-4">
      <h2 className="mb-3 text-lg font-semibold text-purple-900">Transaction details</h2>
      <dl className="grid grid-cols-2 gap-3">
        {rows.map(([k, v]) => (
          <div key={k} className={k === 'Outlet name' ? 'col-span-2 min-w-0' : 'min-w-0'}>
            <dt className="text-xs font-semibold text-purple-800">{k}</dt>
            <dd className="break-words rounded-md bg-white px-2 py-2 text-sm text-gray-900">{v}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

/** The tapped position if still free, else the first free one. */
function firstFree(placed: Record<number, PublicCard>, preferred: number): number {
  if (!placed[preferred]) return preferred;
  let i = 0;
  while (placed[i]) i++;
  return i;
}

/**
 * Merge a reveal answer into the grid: the returned card goes to the tapped position (or the first free one if that is
 * taken; never twice if it is already shown), then EVERY other card of the server's `revealed` list that the grid does
 * not show yet takes the first free position — the grid never under-shows what the server revealed.
 */
export function placeRevealed(
  placed: Record<number, PublicCard>,
  at: number,
  card: PublicCard | null,
  revealed: PublicCard[],
): Record<number, PublicCard> {
  const out = { ...placed };
  const shown = (slot: number) => Object.values(out).some((c) => c.slot === slot);
  if (card && !shown(card.slot)) out[firstFree(out, at)] = card;
  for (const c of revealed) if (!shown(c.slot)) out[firstFree(out, 0)] = c;
  return out;
}

function Grid({
  view,
  placed,
  tone,
  onPick,
}: {
  view: PublicView;
  placed: Record<number, PublicCard>;
  tone: { strong: string; soft: string };
  onPick: (i: number) => void;
}) {
  const scratched = view.revealed.length;
  const full = scratched >= view.cardCount;
  return (
    <section>
      <div className="mb-6 text-center">
        <h2 className={`text-3xl font-bold ${tone.strong}`}>Scratch &amp; Win!</h2>
        <p className={`mt-1 text-lg font-semibold ${tone.strong}`}>
          Scratched: {scratched} / {view.cardCount}
        </p>
        <p className={`text-sm ${tone.soft}`}>
          Scratch {view.cardCount} of {view.gridSize} cards to reveal your rewards
        </p>
      </div>
      <div className="mx-auto grid max-w-xl grid-cols-2 gap-4 sm:grid-cols-3">
        {Array.from({ length: view.gridSize }, (_, i) => {
          const card = placed[i];
          if (card) {
            return (
              <div
                key={i}
                role="group"
                aria-label={`Card ${i + 1}: ${formatRupees(card.amountPaise)}`}
                className="flex aspect-[4/3] flex-col items-center justify-center rounded-xl bg-white p-2 shadow ring-2 ring-emerald-500"
              >
                <span className="text-2xl" aria-hidden="true">
                  🎉
                </span>
                <span className="text-lg font-bold text-purple-900">{formatRupees(card.amountPaise)}</span>
              </div>
            );
          }
          if (full) {
            return (
              <div
                key={i}
                role="group"
                aria-label={`Card ${i + 1}: locked`}
                className="flex aspect-[4/3] items-center justify-center rounded-xl bg-white/80 text-sm font-semibold text-gray-600"
              >
                <span aria-hidden="true">🔒 </span>Locked
              </div>
            );
          }
          return (
            <button
              key={i}
              type="button"
              onClick={() => onPick(i)}
              aria-label={`Card ${i + 1}: tap to scratch`}
              className="flex aspect-[4/3] items-center justify-center rounded-xl border-2 border-white/70 bg-gradient-to-br from-purple-600 to-purple-800 p-2 text-sm font-bold text-white shadow transition active:scale-95"
            >
              <span aria-hidden="true">👆 </span>Tap to scratch
            </button>

          );
        })}
      </div>
      <div className="mx-auto mt-6 max-w-xl rounded-xl bg-white/70 p-4 text-sm text-purple-900">
        <p className="font-semibold">How to play</p>
        <ul className="mt-1 list-inside list-disc space-y-1">
          <li>Tap any card, then scratch it with your finger to reveal your reward.</li>
          <li>You can scratch {view.cardCount} card{view.cardCount === 1 ? '' : 's'}; the rest lock after that.</li>
        </ul>
      </div>
    </section>
  );
}

/** "1 Dec 2026" from an IST calendar day (YYYY-MM-DD). */
function dayText(day: string): string {
  const d = new Date(`${day}T00:00:00+05:30`);
  return Number.isNaN(d.getTime()) ? day : d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
}

/**
 * After payment the page says so (owner 2026-12-04) instead of repeating the "paid within N days" promise:
 * everything paid ⇒ "Paid to your UPI on …"; part paid ⇒ what was paid + the promise for the rest.
 */
function PayoutLine({ view, total }: { view: PublicView; total: number }) {
  const promise = view.campaign.payoutPromiseText ?? 'Your reward will be paid to your UPI ID after approval by the company.';
  const p = view.payout;
  if (!p || p.paidCards === 0) return <p>{promise}</p>;
  const when = p.lastPaidOn ? ` on ${dayText(p.lastPaidOn)}` : '';
  if (p.paidCards >= view.revealed.length && p.paidPaise >= total) {
    return (
      <p className="font-semibold text-green-700" data-testid="payout-paid">
        ✅ {formatRupees(p.paidPaise)} paid to your UPI ID{when}.
      </p>
    );
  }
  return (
    <>
      <p className="font-semibold text-green-700" data-testid="payout-paid">
        ✅ {formatRupees(p.paidPaise)} paid to your UPI ID{when}.
      </p>
      <p>The rest: {promise}</p>
    </>
  );
}

function Done({ view, total, alreadyDone }: { view: PublicView; total: number; alreadyDone: boolean }) {
  return (
    <section className="mx-auto w-full max-w-md rounded-2xl bg-white/95 p-8 text-center shadow-2xl">
      <div className="text-5xl" aria-hidden="true">
        🎉
      </div>
      <h2 className="mt-2 text-3xl font-bold text-purple-900">
        {alreadyDone ? 'You have already scratched all your cards' : 'Congratulations!'}
      </h2>
      <p className="mt-4 text-6xl font-bold text-purple-900">{formatRupees(total)}</p>
      <p className="text-lg text-gray-600">Total amount won</p>
      <ul className="mt-4 flex flex-wrap justify-center gap-2">
        {view.revealed.map((c) => (
          <li key={c.slot} className="rounded-full bg-purple-100 px-3 py-1 text-sm font-semibold text-purple-900">
            {formatRupees(c.amountPaise)}
          </li>
        ))}
      </ul>
      <div className="mt-6 space-y-2 border-t pt-4 text-sm text-gray-700">
        {view.upi.maskedUpi && <p>Payout UPI ID: <span className="font-mono">{view.upi.maskedUpi}</span></p>}
        <PayoutLine view={view} total={total} />
        <p className="text-xs text-gray-500">Reference: {view.ref}</p>
      </div>
    </section>
  );
}
