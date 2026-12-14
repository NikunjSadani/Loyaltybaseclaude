'use client';

import { useId, useRef, useState } from 'react';
import { Loader2, Ticket } from 'lucide-react';
import { switchIntoClient } from '@/lib/switch-into-client';

/** Where the button lands once inside the client (a server redirect to the campaigns setup page). */
export const SCRATCH_SETUP_PATH = '/scratch/setup';

export const SCRATCH_SETUP_UNSAVED_HINT = 'Save or discard your changes first.';

/**
 * "Scratch-card setup" on the Gifsy client page (/gifsy/clients/[slug]) — Gifsy console, GIFSY_ADMIN only.
 *
 * The caller renders it only for GIFSY_ADMIN and only while the client's scratch-cards module is on: the /scratch
 * portal does not admit GIFSY_STAFF (PORTAL_ROLES.scratch), so a staff user would be switched in and then bounced
 * back to /gifsy still assumed.
 *
 * One click switches into this client exactly as the "Work in brand" picker does (lib/switch-into-client.ts:
 * guards → assume → FULL page load) and lands on /scratch/setup. While the page holds unsaved edits that arm the
 * leave-page prompt (`hasUnsavedChanges`), the button is disabled with "Save or discard your changes first." — the
 * switch would otherwise happen BEFORE that prompt, and "Stay" would leave the operator assumed on the console.
 * A failed switch (the server's refusal) is shown plainly under the button and the operator stays on the page.
 */
export function ScratchSetupButton({ slug, hasUnsavedChanges = false }: { slug: string; hasUnsavedChanges?: boolean }) {
  const [switching, setSwitching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Synchronous latch: a fast double-click must not fire two assume calls before `switching` flushes.
  const busyRef = useRef(false);
  const hintId = useId();

  async function go() {
    if (busyRef.current || hasUnsavedChanges) return;
    busyRef.current = true;
    const result = await switchIntoClient(slug, SCRATCH_SETUP_PATH, {
      onStart: () => { setSwitching(true); setError(null); },
    });
    if (result.status === 'navigating') return; // leaving the page — keep the latch
    busyRef.current = false;
    setSwitching(false);
    if (result.status === 'failed') setError(result.error);
  }

  return (
    <div className="flex flex-col items-end gap-1 min-w-0">
      <button
        type="button"
        onClick={() => void go()}
        disabled={switching || hasUnsavedChanges}
        aria-describedby={hasUnsavedChanges ? hintId : undefined}
        data-testid="client-scratch-setup"
        className="inline-flex items-center gap-1.5 min-h-11 px-3 text-xs font-medium text-white bg-[var(--brand-primary)] rounded-lg hover:opacity-90 transition-opacity disabled:opacity-50"
      >
        {switching
          ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
          : <Ticket className="w-3.5 h-3.5" aria-hidden="true" />}
        {switching ? 'Opening…' : 'Scratch-card setup'}
      </button>
      {hasUnsavedChanges && (
        <p id={hintId} data-testid="client-scratch-setup-unsaved" className="text-xs text-amber-300 max-w-xs text-right">
          {SCRATCH_SETUP_UNSAVED_HINT}
        </p>
      )}
      {error && (
        <p role="alert" data-testid="client-scratch-setup-error" className="text-xs text-red-400 max-w-xs text-right">
          Couldn&apos;t open scratch-card setup: {error}
        </p>
      )}
    </div>
  );
}
