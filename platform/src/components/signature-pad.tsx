'use client';

/* ─── SignaturePad ────────────────────────────────────────────────────────────────
   A self-contained draw-to-sign canvas pad, matching the look + mechanics of the KYC
   enrollment owner-signature pad (new/page.tsx): a fixed 600×120 bitmap stretched by CSS,
   pointer coordinates mapped from CSS px into bitmap px (input engine: lib/use-signature-canvas.ts —
   Pointer Events), and an opaque-white export so the
   PNG is self-visible on any background. Used for the SO (declaration, submission) and ASM
   (first-approve) signatures in the SO Declaration KYC variant.
─────────────────────────────────────────────────────────────────────────────── */

import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { useSignatureCanvas } from '@/lib/use-signature-canvas';
import { compositeSignatureOnWhite } from '@/lib/signature-canvas';

export interface SignaturePadHandle {
  /** Composited-over-white PNG data URL, or null when nothing has been drawn. */
  getDataUrl: () => string | null;
  clear: () => void;
  isEmpty: () => boolean;
}

interface SignaturePadProps {
  /** Fires with the inked state whenever it changes (enables the parent's gate). */
  onInkedChange?: (inked: boolean) => void;
  ariaLabel?: string;
  /** Hint shown faint in the empty pad. */
  placeholder?: string;
  className?: string;
  /** Fires when a stroke begins — lets the page pin its height so rows below can't move the pad (SIG-2). */
  onStrokeStart?: () => void;
}

export const SignaturePad = forwardRef<SignaturePadHandle, SignaturePadProps>(function SignaturePad(
  { onInkedChange, onStrokeStart, ariaLabel = 'Signature pad — draw your signature here', placeholder = 'Sign here', className },
  ref,
) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [hasSigned, setHasSigned] = useState(false);
  const hasSignedRef = useRef(false); // read by the stroke-end callback (native listener) without a stale closure

  const setInked = (v: boolean) => {
    hasSignedRef.current = v;
    setHasSigned(v);
    onInkedChange?.(v);
  };

  // Pointer-Events input engine shared by every pad (lib/use-signature-canvas.ts): SIG-1 coordinate scaling,
  // primary-pointer-only strokes, second-finger/palm ignore, non-passive touch blocking for Android WebViews / TWA.
  // SIG-2 (2026-11-14): flipping "inked" on the first segment re-rendered the parent mid-stroke; when that
  // removed hint/validation rows below the pad (page scrolled to the bottom) the pad jumped under the finger
  // and the stroke broke. Report it when the stroke ends instead.
  const { ref: canvasCallbackRef } = useSignatureCanvas({
    canvasRef,
    style: { color: '#1A1A2E', width: 2, cap: 'round' },
    onStrokeStart: () => onStrokeStart?.(),
    onStrokeEnd: (drew) => { if (drew && !hasSignedRef.current) setInked(true); },
  });

  // The ink lives only in this canvas, so it is gone once the pad unmounts (SO Declaration → Back → forward remounts
  // it EMPTY). A parent still holding "inked = true" would then show a signed gate over a blank pad — tell it "not
  // signed" when the pad goes away (if it was inked) so the signer is asked again.
  const onInkedChangeRef = useRef(onInkedChange);
  useEffect(() => { onInkedChangeRef.current = onInkedChange; });
  useEffect(() => () => {
    if (hasSignedRef.current) onInkedChangeRef.current?.(false);
  }, []);

  useImperativeHandle(ref, () => ({
    isEmpty: () => !hasSigned,
    clear: () => {
      const canvas = canvasRef.current;
      canvas?.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
      setInked(false);
    },
    getDataUrl: () => {
      const src = canvasRef.current;
      if (!src || !hasSigned) return null;
      // Near-black strokes composited over opaque white so the exported PNG is self-visible everywhere.
      return compositeSignatureOnWhite(src);
    },
  }), [hasSigned]);

  return (
    <div className={className}>
      <div className={`relative rounded-xl border-2 overflow-hidden transition-colors ${
        hasSigned ? 'border-[var(--brand-primary)]/40' : 'border-dashed border-gray-300'
      }`}>
        {!hasSigned && (
          <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
            <p className="text-sm text-gray-300 font-medium select-none">{placeholder}</p>
          </div>
        )}
        <canvas
          ref={canvasCallbackRef}
          width={600}
          height={120}
          role="img"
          aria-label={ariaLabel}
          className="w-full touch-none bg-white cursor-crosshair"
          style={{ height: '120px' }}
        />
      </div>
    </div>
  );
});

/** A Clear button styled to match the KYC pads; wire to a SignaturePadHandle ref. */
export function SignatureClearButton({ onClear }: { onClear: () => void }) {
  return (
    <button
      type="button"
      onClick={onClear}
      className="text-[11px] font-semibold text-red-500 hover:text-red-700 flex items-center gap-1 transition-colors"
    >
      <X className="h-3 w-3" /> Clear
    </button>
  );
}
