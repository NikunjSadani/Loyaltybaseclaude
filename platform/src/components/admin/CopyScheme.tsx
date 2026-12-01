'use client';

/**
 * "Copy scheme" — the action (list card + detail header), its confirm dialog, and the
 * notes banner shown on the new draft's edit page.
 *
 * Who sees the action: exactly who may CREATE a scheme — a Gifsy operator (GIFSY_ADMIN, or
 * GIFSY_STAFF whose role grants `schemes:write`). The backend enforces the same gate
 * (POST /v1/schemes/:id/copy carries create's @Roles + @RequirePermission); this is the UX layer.
 *
 * Flow: Copy → dialog (shared Radix Modal: focus trap + Esc) states exactly what is / isn't
 * copied → Confirm (single-flight) → POST →
 *   - success: stash the backend `notes` → navigate to the new draft → banner lists every note;
 *   - a definite refusal (4xx): the error, retryable;
 *   - NO definite answer (network drop / 5xx / 504 / cut-off or empty reply): the copy MAY have
 *     been made, so no blind retry — the admin is sent to check the list (lib/request-outcome).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { AlertCircle, AlertTriangle, CheckCircle, Copy, Info, List, Loader2, X } from 'lucide-react';
import { Modal } from '@/components/ui/modal';
import { schemeApi, type SchemeCopyNote } from '@/lib/schemes';
import { usePermissions } from '@/lib/use-permissions';
import { canManageSchemes } from '@/lib/admin-session';
import { noAnswerReason, outcomeUnknown } from '@/lib/request-outcome';
import { clearCopyNotes, readCopyNotes, saveCopyNotes, type StoredCopyNotes } from '@/lib/scheme-copy-notes';

/** True when the signed-in user may create (and therefore copy) a scheme. */
export function useCanCopyScheme(): boolean {
  const { role, ready, has } = usePermissions();
  if (!canManageSchemes(role)) return false;
  if (role === 'GIFSY_STAFF' && !ready) return false;
  return has('schemes:write');
}

const NOT_COPIED = [
  'The outlet roster',
  'Enrollments, submissions, photos and files',
  'Broadcasts, report data and form version history',
];

type Phase =
  | { kind: 'idle' }
  | { kind: 'pending' }
  | { kind: 'refused'; error: string }
  | { kind: 'unknown'; reason: string };

export function CopySchemeButton({
  schemeId,
  schemeName,
  imageUrl,
  variant = 'button',
  onCheckList,
}: {
  schemeId: string;
  schemeName?: string;
  /** When set, the dialog says the image is shared (not duplicated). */
  imageUrl?: string | null;
  /** `icon` = compact card action; `button` = labelled header action. */
  variant?: 'icon' | 'button';
  /**
   * "Go to scheme list" after an unknown outcome. The list page passes a reload of itself;
   * elsewhere the default navigates to /admin/schemes.
   */
  onCheckList?: () => void;
}) {
  const canCopy = useCanCopyScheme();
  const [open, setOpen] = useState(false);

  if (!canCopy) return null;

  const label = schemeName ? `Copy scheme ${schemeName}` : 'Copy scheme';
  return (
    <>
      <button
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
          imageUrl={imageUrl}
          onCheckList={onCheckList}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

function CopySchemeDialog({
  schemeId,
  schemeName,
  imageUrl,
  onCheckList,
  onClose,
}: {
  schemeId: string;
  schemeName?: string;
  imageUrl?: string | null;
  onCheckList?: () => void;
  onClose: () => void;
}) {
  const router = useRouter();
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  // Single-flight guard: a double-click fires before React re-renders the disabled state.
  const inFlight = useRef(false);
  const pending = phase.kind === 'pending';
  const copyName = `Copy of ${schemeName ?? 'this scheme'}`;

  const requestClose = useCallback(() => {
    if (!inFlight.current) onClose();
  }, [onClose]);

  const checkList = () => {
    onClose();
    if (onCheckList) onCheckList();
    else router.push('/admin/schemes');
  };

  const confirm = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setPhase({ kind: 'pending' });
    let res: Awaited<ReturnType<typeof schemeApi.copy>>;
    try {
      res = await schemeApi.copy(schemeId);
    } catch (e) {
      res = { success: false, error: e instanceof Error ? e.message : 'Network error' };
    }
    const newId = res.success ? res.data?.scheme?.id : undefined;
    if (res.success && typeof newId === 'string' && newId !== '') {
      saveCopyNotes(newId, {
        sourceName: schemeName,
        newName: res.data.scheme.name,
        notes: Array.isArray(res.data.notes) ? res.data.notes : [],
      });
      // Stay pending (buttons disabled) through the navigation — no second copy is possible.
      router.push(`/admin/schemes/${encodeURIComponent(newId)}`);
      return;
    }
    inFlight.current = false;
    if (res.success) {
      // A 2xx with an empty / unreadable body: the copy may exist, but we can't tell which.
      setPhase({ kind: 'unknown', reason: 'the server’s reply was empty' });
    } else if (outcomeUnknown(res)) {
      setPhase({ kind: 'unknown', reason: noAnswerReason(res) });
    } else {
      setPhase({ kind: 'refused', error: res.error || 'The scheme could not be copied.' });
    }
  };

  return (
    <Modal
      open
      onOpenChange={(next) => {
        if (!next) requestClose();
      }}
      title="Copy scheme"
      className="max-w-md"
    >
      <div className="space-y-4 text-sm">
        <p className="text-gray-700">
          This creates a new <strong>draft</strong> named <strong>“{copyName}”</strong> for the same client
          (or “{copyName} (2)” and so on if that name is taken). The draft is not live: no outlet or rep sees it
          until you edit it and activate it.
        </p>

        <div>
          <p className="text-xs font-semibold text-gray-800 mb-1.5">Copied</p>
          <ul className="space-y-1">
            {[
              'Name (as “Copy of …”), description and dates',
              'The enrollment form — every field, option, validation, prefill setting and show/require rule',
              'The audience rules',
              'The WhatsApp confirmation setup',
              ...(imageUrl ? ['The scheme image (shared, not duplicated)'] : []),
              'Any other scheme settings stored with it',
            ].map((t) => (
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
          that was changed, left out, or needs fixing.
        </p>

        {phase.kind === 'refused' && (
          <p role="alert" className="text-xs text-red-600 flex items-start gap-1.5 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
            <AlertCircle className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" aria-hidden="true" />
            <span>Copy failed: {phase.error}</span>
          </p>
        )}
        {phase.kind === 'unknown' && (
          <p role="alert" className="text-xs text-amber-800 flex items-start gap-1.5 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
            <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" aria-hidden="true" />
            <span>
              We didn&apos;t get an answer ({phase.reason}) — the copy may have been made. Check the scheme list for
              “{copyName}” before trying again.
            </span>
          </p>
        )}
      </div>

      <div className="flex justify-end gap-3 pt-5">
        <button
          type="button"
          onClick={requestClose}
          disabled={pending}
          className="px-4 py-2 text-sm font-medium border border-gray-300 text-gray-600 rounded-lg hover:bg-gray-50 transition-colors disabled:opacity-50"
        >
          {phase.kind === 'unknown' ? 'Close' : 'Cancel'}
        </button>
        {phase.kind === 'unknown' ? (
          <button
            type="button"
            onClick={checkList}
            className="flex items-center gap-2 px-4 py-2 text-sm font-medium bg-[var(--brand-primary)] text-white rounded-lg hover:bg-[var(--brand-primary-dark)] transition-colors"
          >
            <List className="w-4 h-4" aria-hidden="true" />
            Go to scheme list
          </button>
        ) : (
          <button
            type="button"
            onClick={confirm}
            disabled={pending}
            aria-busy={pending || undefined}
            className="flex items-center gap-2 px-4 py-2 text-sm font-medium bg-[var(--brand-primary)] text-white rounded-lg hover:bg-[var(--brand-primary-dark)] transition-colors disabled:opacity-60"
          >
            {pending ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : <Copy className="w-4 h-4" aria-hidden="true" />}
            {pending ? 'Copying…' : phase.kind === 'refused' ? 'Try again' : 'Copy as draft'}
          </button>
        )}
      </div>
    </Modal>
  );
}

// ── Notes banner on the new draft ────────────────────────────────────────────

const GROUPS: { kind: SchemeCopyNote['kind']; title: string; cls: string }[] = [
  { kind: 'NEEDS_FIX', title: 'Must be fixed before activating', cls: 'text-red-800' },
  { kind: 'ADJUSTED', title: 'Changed in the copy', cls: 'text-amber-900' },
  { kind: 'NOT_COPIED', title: 'Not copied', cls: 'text-blue-900' },
  { kind: 'INFO', title: 'Good to know', cls: 'text-blue-900' },
];

/**
 * Shown on a freshly-copied draft's edit page: every note the backend returned. Render it ONLY
 * once the scheme itself has loaded (the page passes `loaded`), so a 404 / another tenant's
 * scheme never shows a banner. Persists across a reload until dismissed.
 */
export function SchemeCopyNotesBanner({ schemeId, loaded }: { schemeId: string; loaded: boolean }) {
  const [state, setState] = useState<StoredCopyNotes | null>(null);

  useEffect(() => {
    setState(loaded ? readCopyNotes(schemeId) : null);
  }, [schemeId, loaded]);

  if (!loaded || !state) return null;
  const heading = state.newName
    ? `“${state.newName}” was created as a draft copy${state.sourceName ? ` of “${state.sourceName}”` : ''}`
    : `Draft created as a copy${state.sourceName ? ` of “${state.sourceName}”` : ''}`;

  return (
    <section aria-labelledby="copy-notes-title" className="bg-blue-50 border border-blue-200 rounded-xl px-4 py-3 space-y-2">
      <div className="flex items-start justify-between gap-3">
        <h2 id="copy-notes-title" className="text-sm font-semibold text-blue-900 flex items-center gap-1.5">
          <Info className="w-4 h-4" aria-hidden="true" />
          {heading} — review before activating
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
      {GROUPS.map(({ kind, title, cls }) => {
        const items = state.notes.filter((n) => n.kind === kind);
        if (items.length === 0) return null;
        return (
          <div key={kind}>
            <p className={`text-xs font-semibold ${cls}`}>{title}</p>
            <ul className="list-disc pl-5 space-y-0.5">
              {items.map((n, i) => (
                <li key={`${kind}${i}`} className={`text-xs ${cls}`}>{n.message}</li>
              ))}
            </ul>
          </div>
        );
      })}
      {state.notes.length === 0 && <p className="text-xs text-blue-900">Everything in the setup was copied unchanged.</p>}
    </section>
  );
}
