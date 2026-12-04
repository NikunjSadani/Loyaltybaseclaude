'use client';

/**
 * Scratch-off modal (design §7.2). A canvas overlay is scratched with pointer events (destination-out); the alpha is
 * sampled every 8 px and at ≥ 30 % the parent calls POST /reveal. The amount is NOT in the DOM until the parent passes
 * it from the reveal response (D1′). "Tap to reveal" is the accessible alternative to scratching (keyboard / motor).
 * A11y (UI/UX audit): focus moves into the dialog and is trapped there; Escape closes it (as does Close, offered in
 * every phase incl. while revealing — a slow network never traps the outlet); the result is announced (aria-live).
 */
import { useCallback, useEffect, useRef, type KeyboardEvent } from 'react';
import { gradientReadability, gradientStyle, TONE_TEXT } from '@/app/sc/[token]/theme';
import { SCRATCH_REVEAL_THRESHOLD, scratchedFraction } from './scratch-canvas-maths';
import { formatRupees, type Gradient } from './scratch-public-api';

const FOCUSABLE = 'button:not([disabled]), a[href], input:not([disabled]), [tabindex]:not([tabindex="-1"])';

export type RevealPhase =
  | { kind: 'scratching' }
  | { kind: 'revealing' }
  | { kind: 'revealed'; amountPaise: number }
  | { kind: 'raced' } // nothing left to reveal for this tap (another window / an earlier dialog took the last card)
  | { kind: 'error'; message: string };

const BRUSH = 26;

export function ScratchCardModal({
  phase,
  gradient,
  payoutPromiseText,
  refCode,
  onThreshold,
  onClose,
}: {
  phase: RevealPhase;
  gradient: Gradient;
  payoutPromiseText: string | null;
  refCode: string;
  onThreshold: () => void;
  onClose: () => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const drawing = useRef(false);
  const fired = useRef(false);
  const moves = useRef(0);

  // Paint the scratch surface once.
  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx || typeof ctx.createLinearGradient !== 'function') return;
    const rect = canvas.getBoundingClientRect();
    canvas.width = Math.max(Math.round(rect.width), 1);
    canvas.height = Math.max(Math.round(rect.height), 1);
    const g = ctx.createLinearGradient(0, 0, canvas.width, canvas.height);
    g.addColorStop(0, '#9333EA');
    g.addColorStop(1, '#7C3AED');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = 'rgba(255,255,255,0.25)';
    for (let i = 0; i < 24; i++) {
      ctx.beginPath();
      ctx.arc(Math.random() * canvas.width, Math.random() * canvas.height, 2, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.fillStyle = '#FFFFFF';
    ctx.font = 'bold 18px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Scratch here!', canvas.width / 2, canvas.height / 2);
  }, []);

  // Focus into the dialog on open, back to whatever opened it on close.
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const first = dialogRef.current?.querySelector<HTMLElement>(FOCUSABLE);
    (first ?? dialogRef.current)?.focus();
    return () => {
      if (opener && typeof opener.focus === 'function' && document.contains(opener)) opener.focus();
    };
  }, []);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onCloseRef.current();
      return;
    }
    if (e.key !== 'Tab') return;
    const items = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []);
    if (items.length === 0) {
      e.preventDefault();
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    if (e.shiftKey && (active === first || active === dialogRef.current)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  };

  const fire = useCallback(() => {
    if (fired.current) return;
    fired.current = true;
    onThreshold();
  }, [onThreshold]);

  // An error lets the outlet try again. Safe: the parent re-sends this dialog's reveal key, so if the first request did
  // reveal a card (reply lost) the server answers with THAT card — it never reveals a second one for this dialog.
  useEffect(() => {
    if (phase.kind === 'error') fired.current = false;
  }, [phase.kind]);

  const scratchAt = (clientX: number, clientY: number) => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx || typeof ctx.arc !== 'function') return;
    const rect = canvas.getBoundingClientRect();
    const sx = canvas.width / (rect.width || canvas.width);
    const sy = canvas.height / (rect.height || canvas.height);
    ctx.globalCompositeOperation = 'destination-out';
    ctx.beginPath();
    ctx.arc((clientX - rect.left) * sx, (clientY - rect.top) * sy, BRUSH * sx, 0, Math.PI * 2);
    ctx.fill();
    if (++moves.current % 4 !== 0) return;
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    if (scratchedFraction(img.data, canvas.width, canvas.height) >= SCRATCH_REVEAL_THRESHOLD) fire();
  };

  const revealed = phase.kind === 'revealed';
  const busy = phase.kind === 'revealing';
  /** The result is final (amount shown, or revealed elsewhere): the coating must be gone completely. */
  const uncovered = revealed || phase.kind === 'raced';

  // Walkthrough #2 F-d: on reveal, wipe EVERY remaining coating pixel (incl. the "Scratch here!" text) so nothing can
  // overlap "You won ₹X" — not only fade the canvas with a class. The fade + hide below is inline style, so it does not
  // depend on any stylesheet.
  useEffect(() => {
    if (!uncovered) return;
    drawing.current = false;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx || typeof ctx.clearRect !== 'function') return;
    ctx.globalCompositeOperation = 'source-over';
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  }, [uncovered]);

  const tone = TONE_TEXT[gradientReadability(gradient).tone];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="sc-modal-title"
        tabIndex={-1}
        onKeyDown={onKeyDown}
        className="w-full max-w-md rounded-2xl p-4 shadow-2xl outline-none"
        style={gradientStyle(gradient)}
      >
        <h2 id="sc-modal-title" className={`mb-4 text-center text-2xl font-bold ${tone.strong}`}>
          {revealed ? 'Congratulations!' : 'Scratch your card'}
        </h2>
        <div className="relative mx-auto w-full max-w-[360px]" style={{ aspectRatio: '1.2' }}>
          <div
            className="absolute inset-0 flex flex-col items-center justify-center rounded-xl border-2 border-purple-700 bg-white p-4 text-center"
            aria-live="polite"
            aria-atomic="true"
            data-testid="scratch-result"
          >
            {revealed ? (
              <>
                <p className="text-lg font-semibold text-purple-900">You won</p>
                <p className="text-5xl font-bold text-purple-900">{formatRupees(phase.amountPaise)}</p>
                <p className="mt-2 text-xs text-purple-700">Ref: {refCode}</p>
              </>
            ) : phase.kind === 'raced' ? (
              <p className="text-sm font-semibold text-purple-900">
                No new card was revealed here — another window or an earlier try already revealed it. Your cards below are up to date.
              </p>
            ) : busy ? (
              <p className="text-sm font-semibold text-purple-900">Revealing your reward…</p>
            ) : (
              <p className="text-4xl" aria-hidden="true">
                🎁
              </p>
            )}
          </div>
          <canvas
            ref={canvasRef}
            aria-hidden="true"
            data-testid="scratch-coating"
            data-state={uncovered ? 'cleared' : 'covered'}
            onPointerDown={(e) => {
              if (uncovered) return;
              drawing.current = true;
              e.currentTarget.setPointerCapture?.(e.pointerId);
              scratchAt(e.clientX, e.clientY);
            }}
            onPointerMove={(e) => !uncovered && drawing.current && scratchAt(e.clientX, e.clientY)}
            onPointerUp={() => (drawing.current = false)}
            onPointerCancel={() => (drawing.current = false)}
            className="absolute inset-0 h-full w-full cursor-pointer rounded-xl"
            style={{
              touchAction: 'none',
              // Fade out, then take it out of view and hit-testing entirely once the fade is done.
              opacity: uncovered ? 0 : 1,
              visibility: uncovered ? 'hidden' : 'visible',
              pointerEvents: uncovered ? 'none' : 'auto',
              transition: uncovered ? 'opacity 400ms ease-out, visibility 0s linear 400ms' : 'none',
            }}
          />
        </div>

        {phase.kind === 'error' && (
          <p role="alert" className="mt-4 rounded-md border border-red-300 bg-red-50 p-3 text-sm font-semibold text-red-700">
            {phase.message}
          </p>
        )}

        <div className="mt-4 space-y-2">
          {phase.kind === 'scratching' && (
            <button type="button" onClick={fire} className="h-11 w-full rounded-lg bg-white/80 text-sm font-semibold text-purple-800">
              Can&apos;t scratch? Tap to reveal
            </button>
          )}
          {phase.kind === 'error' && (
            <button
              type="button"
              onClick={() => {
                fired.current = false;
                fire();
              }}
              className="h-11 w-full rounded-lg bg-purple-700 font-semibold text-white"
            >
              Try again
            </button>
          )}
          {(revealed || phase.kind === 'raced') && (
            <>
              {revealed && payoutPromiseText && <p className={`text-center text-sm ${tone.strong}`}>{payoutPromiseText}</p>}
              <button type="button" onClick={onClose} className="h-12 w-full rounded-lg bg-purple-700 font-semibold text-white">
                Done
              </button>
            </>
          )}
          {(phase.kind === 'scratching' || phase.kind === 'error' || phase.kind === 'revealing') && (
            <button type="button" onClick={onClose} className={`h-11 w-full text-sm font-semibold underline ${tone.strong}`}>
              Close
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
