'use client';

/**
 * "Copy scheme" — the action (list card + detail header), its confirm dialog, and the
 * notes banner shown on the new draft's edit page.
 *
 * Who sees the action: exactly who may CREATE a scheme — a Gifsy operator (GIFSY_ADMIN, or
 * GIFSY_STAFF whose role grants `schemes:write`). The backend enforces the same gate
 * (POST /v1/schemes/:id/copy carries create's @Roles + @RequirePermission); this is the UX layer.
 *
 * Flow: Copy → dialog states exactly what is / isn't copied → Confirm (single-flight) →
 * POST → stash the backend `notes` → navigate to the new draft's edit page → banner lists
 * every note until dismissed. An API failure keeps the dialog open with the error (retryable).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { AlertCircle, CheckCircle, Copy, Info, Loader2, X } from 'lucide-react';
import { schemeApi } from '@/lib/schemes';
import { usePermissions } from '@/lib/use-permissions';
import { canManageSchemes } from '@/lib/admin-session';
import { clearCopyNotes, readCopyNotes, saveCopyNotes, type StoredCopyNotes } from '@/lib/scheme-copy-notes';

/** True when the signed-in user may create (and therefore copy) a scheme. */
export function useCanCopyScheme(): boolean {
  const { role, ready, has } = usePermissions();
  if (!canManageSchemes(role)) return false;
  if (role === 'GIFSY_STAFF' && !ready) return false;
  return has('schemes:write');
}

const COPIED = [
  'Name (as “Copy of …”), description and dates',
  'The enrollment form — every field, option, validation, prefill setting and show/require rule',
  'The audience rules',
  'The WhatsApp confirmation setup',
];
const NOT_COPIED = [
  'The outlet roster',
  'Enrollments, submissions, photos and files',
  'Broadcasts, report data and form version history',
];

export function CopySchemeButton({
  schemeId,
  schemeName,
  variant = 'button',
}: {
  schemeId: string;
  /** Shown in the dialog when known (the list has it; the detail header may not). */
  schemeName?: string;
  /** `icon` = compact card action; `button` = labelled header action. */
  variant?: 'icon' | 'button';
}) {
  const canCopy = useCanCopyScheme();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  if (!canCopy) return null;

  const label = schemeName ? `Copy scheme ${schemeName}` : 'Copy scheme';
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen(true)}
        aria-label={label}
        title="Copy scheme"
        aria-haspopup="dialog"
        className={
          variant === 'icon'
            ? 'flex items-center gap-1 py-2 px-3 border border-gray-200 text-gray-600 rounded-lg text-xs font-medium hover:bg-gray-50 transition-colors'
            : 'flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-gray-200 text-gray-600 rounded-lg hover:bg-gray-50 transition-colors'
        }
      >
        <Copy className="w-3.5 h-3.5" aria-hidden="true" />
        {variant === 'button' && 'Copy'}
      </button>
      {open && (
        <CopySchemeDialog
          schemeId={schemeId}
          schemeName={schemeName}
          onClose={() => {
            setOpen(false);
            triggerRef.current?.focus();
          }}
        />
      )}
    </>
  );
}

function CopySchemeDialog({
  schemeId,
  schemeName,
  onClose,
}: {
  schemeId: string;
  schemeName?: string;
  onClose: () => void;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Single-flight guard: a double-click fires before React re-renders the disabled state.
  const inFlight = useRef(false);
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    cancelRef.current?.focus();
  }, []);

  const close = useCallback(() => {
    if (!inFlight.current) onClose();
  }, [onClose]);

  const confirm = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setError(null);
    const res = await schemeApi.copy(schemeId);
    if (res.success) {
      const newId = res.data.scheme.id;
      saveCopyNotes(newId, { sourceName: schemeName, notes: res.data.notes ?? [] });
      // Stay pending (buttons disabled) through the navigation — no second copy is possible.
      router.push(`/admin/schemes/${encodeURIComponent(newId)}`);
      return;
    }
    inFlight.current = false;
    setPending(false);
    setError(res.error || 'The scheme could not be copied. Please try again.');
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="copy-scheme-title"
      aria-describedby="copy-scheme-desc"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          close();
        }
      }}
    >
      <div className="bg-white rounded-2xl shadow-xl w-full max-w-md max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between px-6 py-4 border-b border-gray-100">
          <h2 id="copy-scheme-title" className="text-base font-semibold text-gray-900">Copy scheme</h2>
          <button
            type="button"
            onClick={close}
            disabled={pending}
            className="p-1 rounded hover:bg-gray-100 text-gray-400 hover:text-gray-600 transition-colors disabled:opacity-40"
            aria-label="Close"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        <div className="px-6 py-5 space-y-4 text-sm">
          <p id="copy-scheme-desc" className="text-gray-700">
            This creates a new <strong>draft</strong> named{' '}
            <strong>“Copy of {schemeName ?? 'this scheme'}”</strong> for the same client. The draft is not live:
            no outlet or rep sees it until you edit it and activate it.
          </p>

          <div>
            <p className="text-xs font-semibold text-gray-800 mb-1.5">Copied</p>
            <ul className="space-y-1">
              {COPIED.map((t) => (
                <li key={t} className="flex items-start gap-2 text-xs text-gray-600">
                  <CheckCircle className="w-3.5 h-3.5 text-green-500 flex-shrink-0 mt-0.5" aria-hidden="true" />
                  {t}
                </li>
              ))}
            </ul>
          </div>

          <div>
            <p className="text-xs font-semibold text-gray-800 mb-1.5">Not copied</p>
            <ul className="space-y-1">
              {NOT_COPIED.map((t) => (
                <li key={t} className="flex items-start gap-2 text-xs text-gray-600">
                  <X className="w-3.5 h-3.5 text-red-400 flex-shrink-0 mt-0.5" aria-hidden="true" />
                  {t}
                </li>
              ))}
            </ul>
          </div>

          <p className="text-xs text-gray-500">
            If the original&apos;s dates have passed, the copy gets new dates. You will see a list of everything
            that was changed or left out.
          </p>

          {error && (
            <p role="alert" className="text-xs text-red-600 flex items-start gap-1.5 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
              <AlertCircle className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" aria-hidden="true" />
              <span>Copy failed: {error}</span>
            </p>
          )}
        </div>

        <div className="flex justify-end gap-3 px-6 py-4 border-t border-gray-100">
          <button
            ref={cancelRef}
            type="button"
            onClick={close}
            disabled={pending}
            className="px-4 py-2 text-sm font-medium border border-gray-300 text-gray-600 rounded-lg hover:bg-gray-50 transition-colors disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={confirm}
            disabled={pending}
            aria-busy={pending || undefined}
            className="flex items-center gap-2 px-4 py-2 text-sm font-medium bg-[var(--brand-primary)] text-white rounded-lg hover:bg-[var(--brand-primary-dark)] transition-colors disabled:opacity-60"
          >
            {pending ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : <Copy className="w-4 h-4" aria-hidden="true" />}
            {pending ? 'Copying…' : error ? 'Try again' : 'Copy as draft'}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Shown on a freshly-copied draft's edit page: every note the backend returned (what was
 * adjusted, what was not copied). Persists across a reload until the admin dismisses it.
 */
export function SchemeCopyNotesBanner({ schemeId }: { schemeId: string }) {
  const [state, setState] = useState<StoredCopyNotes | null>(null);

  useEffect(() => {
    setState(readCopyNotes(schemeId));
  }, [schemeId]);

  if (!state) return null;
  const adjusted = state.notes.filter((n) => n.kind === 'ADJUSTED');
  const notCopied = state.notes.filter((n) => n.kind === 'NOT_COPIED');

  return (
    <section
      aria-labelledby="copy-notes-title"
      className="bg-blue-50 border border-blue-200 rounded-xl px-4 py-3 space-y-2"
    >
      <div className="flex items-start justify-between gap-3">
        <h2 id="copy-notes-title" className="text-sm font-semibold text-blue-900 flex items-center gap-1.5">
          <Info className="w-4 h-4" aria-hidden="true" />
          Draft created as a copy{state.sourceName ? ` of “${state.sourceName}”` : ''} — review before activating
        </h2>
        <button
          type="button"
          onClick={() => {
            clearCopyNotes(schemeId);
            setState(null);
          }}
          className="p-1 rounded hover:bg-blue-100 text-blue-700"
          aria-label="Dismiss copy notes"
        >
          <X className="w-4 h-4" aria-hidden="true" />
        </button>
      </div>
      {adjusted.length > 0 && (
        <div>
          <p className="text-xs font-semibold text-amber-800">Changed in the copy</p>
          <ul className="list-disc pl-5 space-y-0.5">
            {adjusted.map((n, i) => (
              <li key={`a${i}`} className="text-xs text-amber-900">{n.message}</li>
            ))}
          </ul>
        </div>
      )}
      {notCopied.length > 0 && (
        <div>
          <p className="text-xs font-semibold text-blue-900">Not copied</p>
          <ul className="list-disc pl-5 space-y-0.5">
            {notCopied.map((n, i) => (
              <li key={`n${i}`} className="text-xs text-blue-900">{n.message}</li>
            ))}
          </ul>
        </div>
      )}
      {state.notes.length === 0 && (
        <p className="text-xs text-blue-900">Everything in the setup was copied unchanged.</p>
      )}
    </section>
  );
}
