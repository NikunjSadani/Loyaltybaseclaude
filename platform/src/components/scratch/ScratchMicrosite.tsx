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
 *   problems                    — INVALID / REPLACED / CLOSED / NETWORK screens (StatusScreen), each honest.
 *
 * The server reveals slots in order; the grid position the outlet tapped is purely visual. On reload the revealed
 * amounts fill the first grid positions.
 */
import { useCallback, useMemo, useState } from 'react';
import { gradientStyle, DEFAULT_GRADIENT } from '@/app/sc/[token]/theme';
import { StatusScreen, type LinkProblem } from './StatusScreen';
import { UpiStep, type UpiSubmit } from './UpiStep';
import { ScratchCardModal, type RevealPhase } from './ScratchCardModal';
import { confettiBurst } from './confetti';
import {
  formatRupees,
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

export function ScratchMicrosite({ token, initial }: { token: string; initial: MicrositeInitial }) {
  const [problem, setProblem] = useState<LinkProblem | null>(problemOf(initial));
  const [view, setView] = useState<PublicView | null>(initial.state === 'OK' ? initial : null);
  const [step, setStep] = useState<Step>(initial.state === 'OK' ? stepOf(initial) : 'details');
  const [alreadyDone] = useState(initial.state === 'OK' && initial.revealed.length >= initial.cardCount);
  const [placed, setPlaced] = useState<Record<number, PublicCard>>(initial.state === 'OK' ? initialPlacement(initial.revealed) : {});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [active, setActive] = useState<number | null>(null);
  const [phase, setPhase] = useState<RevealPhase>({ kind: 'scratching' });

  const gradient = view?.campaign.gradient ?? (initial.state === 'CLOSED' ? initial.gradient : undefined) ?? DEFAULT_GRADIENT;

  /** A typed link-level refusal switches to its screen; anything else stays inline. Returns true if handled. */
  const handleLinkRefusal = useCallback((r: Extract<ApiResult<unknown>, { ok: false }>): boolean => {
    if (r.state === 'INVALID') setProblem({ kind: 'INVALID' });
    else if (r.state === 'REPLACED') setProblem({ kind: 'REPLACED' });
    else if (r.state === 'CLOSED') setProblem({ kind: 'CLOSED', message: r.message });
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
    const r = await scratchPublicApi.upi(token, { ...s, acceptTerms: true, acceptConsent: true });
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
    setPhase({ kind: 'revealing' });
    const r = await scratchPublicApi.reveal(token);
    if (!r.ok) {
      if (handleLinkRefusal(r)) return;
      setPhase({ kind: 'error', message: r.message });
      return;
    }
    const { card, revealed } = r.data;
    setView((v) => (v ? { ...v, revealed, totalRevealedPaise: r.data.totalPaise } : v));
    if (card) {
      setPlaced((p) => ({ ...p, [active]: card }));
      setPhase({ kind: 'revealed', amountPaise: card.amountPaise });
      confettiBurst();
    } else {
      // Another window revealed it: rebuild positions from the server's list, honestly.
      setPlaced(initialPlacement(revealed));
      setPhase({ kind: 'raced' });
    }
  };

  const closeModal = () => {
    setActive(null);
    setPhase({ kind: 'scratching' });
    if (view && view.revealed.length >= view.cardCount) setStep('done');
  };

  const total = useMemo(() => (view ? view.revealed.reduce((a, c) => a + c.amountPaise, 0) : 0), [view]);

  return (
    <main className="flex min-h-screen flex-col px-4 py-6" style={gradientStyle(gradient)}>
      <div className="mx-auto flex w-full max-w-2xl flex-1 flex-col justify-center">
        {problem ? (
          <StatusScreen problem={problem} onRetry={reload} retrying={busy} />
        ) : view ? (
          <>
            <header className="mb-6 text-center">
              <p className="text-sm font-semibold uppercase tracking-wide text-purple-900/80">Welcome to</p>
              <h1 className="text-3xl font-bold text-purple-900 md:text-4xl">{view.campaign.name}</h1>
              {view.campaign.productLabel && (
                <p className="mt-1 text-lg font-semibold text-purple-800">{view.campaign.productLabel}</p>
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
                    />
                  </div>
                )}
              </section>
            )}

            {step === 'grid' && (
              <Grid view={view} placed={placed} onPick={(i) => { setPhase({ kind: 'scratching' }); setActive(i); }} />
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
        <p className="mt-8 text-center text-xs text-purple-900/70">For support, contact your sales representative.</p>
      </div>
    </main>
  );
}

function Details({ view }: { view: PublicView }) {
  const rows: [string, string][] = [
    ['Outlet ID', view.outletCode],
    ...(view.outletName ? ([['Outlet name', view.outletName]] as [string, string][]) : []),
    ['Mobile number', view.maskedMobile],
    ['Cases bought', view.casesBought],
    ['Club', view.club],
    ['Scratch cards', String(view.cardCount)],
  ];
  return (
    <div className="rounded-lg bg-purple-50 p-4">
      <h2 className="mb-3 text-lg font-semibold text-purple-900">Transaction details</h2>
      <dl className="grid grid-cols-2 gap-3">
        {rows.map(([k, v]) => (
          <div key={k} className="min-w-0">
            <dt className="text-xs font-semibold text-purple-800">{k}</dt>
            <dd className="truncate rounded-md bg-white px-2 py-2 text-sm text-gray-900">{v}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function Grid({ view, placed, onPick }: { view: PublicView; placed: Record<number, PublicCard>; onPick: (i: number) => void }) {
  const scratched = view.revealed.length;
  const full = scratched >= view.cardCount;
  return (
    <section>
      <div className="mb-6 text-center">
        <h2 className="text-3xl font-bold text-purple-900">Scratch &amp; Win!</h2>
        <p className="mt-1 text-lg font-semibold text-purple-800">
          Scratched: {scratched} / {view.cardCount}
        </p>
        <p className="text-sm text-purple-900/80">
          Scratch {view.cardCount} of {view.gridSize} cards to reveal your rewards
        </p>
      </div>
      <div className="mx-auto grid max-w-xl grid-cols-2 gap-4 sm:grid-cols-3">
        {Array.from({ length: view.gridSize }, (_, i) => {
          const card = placed[i];
          if (card) {
            return (
              <div key={i} className="flex aspect-[4/3] flex-col items-center justify-center rounded-xl bg-white p-2 shadow ring-2 ring-emerald-500">
                <span className="text-2xl" aria-hidden="true">
                  🎉
                </span>
                <span className="text-lg font-bold text-purple-900">{formatRupees(card.amountPaise)}</span>
              </div>
            );
          }
          if (full) {
            return (
              <div key={i} className="flex aspect-[4/3] items-center justify-center rounded-xl bg-white/50 text-sm font-semibold text-gray-500 opacity-50">
                🔒 Locked
              </div>
            );
          }
          return (
            <button
              key={i}
              type="button"
              onClick={() => onPick(i)}
              className="flex aspect-[4/3] items-center justify-center rounded-xl border-2 border-purple-400/60 bg-gradient-to-br from-purple-500/40 to-purple-700/40 p-2 text-sm font-bold text-purple-950 shadow transition active:scale-95"
            >
              👆 Tap to scratch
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
        <p>
          {view.campaign.payoutPromiseText ??
            'Your reward will be paid to your UPI ID after approval by the company.'}
        </p>
        <p className="text-xs text-gray-500">Reference: {view.ref}</p>
      </div>
    </section>
  );
}
