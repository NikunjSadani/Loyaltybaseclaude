'use client';

/**
 * Scratch portal — the client picker for a Gifsy operator who has NOT chosen a client yet (owner-approved 2026-12-14).
 *
 * Scratch cards always belong to one client; an un-assumed GIFSY_ADMIN / GIFSY_STAFF has no client, so every scratch
 * call is refused ("Unknown client: gifsy"). Instead of the generic "Couldn't load your workspace" card, the scratch
 * shell shows this picker: the clients with the scratch-cards module on (GET /api/gifsy/clients → features.scratchCards,
 * ACTIVE / ONBOARDING only — the ones that can be switched into). Picking one switches in exactly like "Work in brand"
 * (lib/switch-into-client.ts) and then reloads the SAME page (path + query) for that client with a full page load.
 *
 * Detection (useUnassumedGifsy): the stored role is GIFSY_ADMIN / GIFSY_STAFF AND the server POSITIVELY confirms a
 * verified Gifsy token that is NOT assumed (getAssumedContext `session: 'unassumed-gifsy'` — it reads the real httpOnly
 * token, never the localStorage hint). Anyone else, an assumed operator, a missing / unverifiable token, or a failed
 * check ⇒ 'no' ⇒ the shell behaves exactly as before (real failures keep the Retry card).
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowRight, Loader2 } from 'lucide-react';
import { api } from '@/lib/api-client';
import { getAssumedContext } from '@/lib/auth-actions';
import { currentPathAndQuery, switchIntoClient } from '@/lib/switch-into-client';

const GIFSY_ROLES: readonly string[] = ['GIFSY_ADMIN', 'GIFSY_STAFF'];

export const GIFSY_CLIENTS_URL = '/api/gifsy/clients';

/**
 * 'yes' — a Gifsy operator with no client chosen (show the picker); 'checking' — Gifsy role, server not answered yet;
 * 'no' — everyone else, an assumed operator, or the check failed (fall through to the normal shell).
 */
export function useUnassumedGifsy(role: string | null | undefined): 'yes' | 'checking' | 'no' {
  const isGifsy = !!role && GIFSY_ROLES.includes(role);
  const [answer, setAnswer] = useState<'unassumed' | 'other' | null>(null);

  useEffect(() => {
    if (!isGifsy) return;
    let alive = true;
    getAssumedContext()
      // ONLY a positive "verified token, Gifsy role, not assumed" shows the picker. Assumed (even with an empty
      // display name), no token, an unverifiable token or any other answer → the shell's normal path (real errors keep
      // the Retry card).
      .then((ctx) => { if (alive) setAnswer(ctx?.session === 'unassumed-gifsy' ? 'unassumed' : 'other'); })
      // The check itself failed: don't guess.
      .catch(() => { if (alive) setAnswer('other'); });
    return () => { alive = false; };
  }, [isGifsy]);

  if (!isGifsy) return 'no';
  if (answer === null) return 'checking';
  return answer === 'unassumed' ? 'yes' : 'no';
}

interface ClientRow {
  slug: string;
  internalName: string;
  displayName?: string;
  status: string;
  features?: { scratchCards?: boolean };
}

/** Clients with the scratch-cards module on that can be switched into (ACTIVE first, then ONBOARDING). Pure. */
export function scratchClientsOf(rows: readonly ClientRow[]): ClientRow[] {
  return rows
    .filter((c) => c.features?.scratchCards === true && (c.status === 'ACTIVE' || c.status === 'ONBOARDING'))
    .sort((a, b) => (a.status === 'ACTIVE' ? 0 : 1) - (b.status === 'ACTIVE' ? 0 : 1));
}

type ListState =
  | { status: 'loading' }
  | { status: 'failed'; error: string }
  | { status: 'ready'; clients: ClientRow[] };

export function ScratchClientPicker() {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [list, setList] = useState<ListState>({ status: 'loading' });
  const [switching, setSwitching] = useState<string | null>(null);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const busyRef = useRef(false);

  // Move focus to the heading once, so a screen reader announces where the user landed (no role="alert" here).
  useEffect(() => { headingRef.current?.focus(); }, []);

  const load = useCallback(async () => {
    setList({ status: 'loading' });
    const res = await api.get<{ clients?: ClientRow[] }>(GIFSY_CLIENTS_URL);
    if (res.success) setList({ status: 'ready', clients: scratchClientsOf(res.data?.clients ?? []) });
    else setList({ status: 'failed', error: res.error || 'Could not load the clients' });
  }, []);

  useEffect(() => { void load(); }, [load]);

  const pick = useCallback(async (slug: string) => {
    if (busyRef.current) return;
    busyRef.current = true;
    const result = await switchIntoClient(slug, currentPathAndQuery(), {
      onStart: () => { setSwitching(slug); setSwitchError(null); },
    });
    if (result.status === 'navigating') return; // reloading this page for that client
    busyRef.current = false;
    setSwitching(null);
    if (result.status === 'failed') setSwitchError(result.error);
  }, []);

  return (
    <div className="flex items-start justify-center px-0 sm:px-4 py-10" data-testid="scratch-client-picker">
      <div className="max-w-md w-full bg-white border border-gray-200 rounded-2xl p-5 sm:p-6">
        <h2 ref={headingRef} tabIndex={-1} className="text-base font-semibold text-gray-900 focus:outline-none">
          Choose which client to work in
        </h2>
        <p className="text-sm text-gray-600 mt-2">
          Scratch cards belong to one client. Pick the client, and this page opens for it.
        </p>

        {switchError && (
          <p role="alert" data-testid="scratch-client-picker-switch-error" className="mt-4 text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
            Couldn&apos;t switch to that client: {switchError}
          </p>
        )}

        <div className="mt-5">
          {list.status === 'loading' && (
            <p role="status" className="text-sm text-gray-500 flex items-center gap-2">
              <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> Loading clients…
            </p>
          )}
          {list.status === 'failed' && (
            <div data-testid="scratch-client-picker-load-error">
              <p role="alert" className="text-sm text-red-700">Couldn&apos;t load the clients: {list.error}</p>
              <button
                type="button"
                onClick={() => void load()}
                className="st-btn-outline mt-3 min-h-11 px-4 text-sm font-medium border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50"
              >
                Retry
              </button>
            </div>
          )}
          {list.status === 'ready' && list.clients.length === 0 && (
            <p data-testid="scratch-client-picker-empty" className="text-sm text-gray-700">
              No client has scratch cards switched on yet. Turn the scratch-cards module on for a client in the Gifsy
              console first.
            </p>
          )}
          {list.status === 'ready' && list.clients.length > 0 && (
            <ul className="space-y-2">
              {list.clients.map((c) => {
                const name = c.displayName || c.internalName;
                return (
                  <li key={c.slug}>
                    <button
                      type="button"
                      onClick={() => void pick(c.slug)}
                      disabled={!!switching}
                      data-testid={`scratch-client-option-${c.slug}`}
                      className="w-full min-h-11 flex items-center justify-between gap-3 rounded-lg border border-gray-200 px-4 py-2 text-left hover:bg-gray-50 disabled:opacity-50"
                    >
                      <span className="min-w-0">
                        <span className="block text-sm font-medium text-gray-900 truncate">{name}</span>
                        <span className="block text-xs text-gray-500 truncate">
                          {c.slug}{c.status === 'ONBOARDING' ? ' · onboarding' : ''}
                        </span>
                      </span>
                      {switching === c.slug
                        ? <Loader2 className="w-4 h-4 animate-spin shrink-0 text-gray-500" aria-label="Switching" />
                        : <ArrowRight className="w-4 h-4 shrink-0 text-gray-400" aria-hidden="true" />}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {list.status === 'ready' && list.clients.length > 0 && (
            <p data-testid="scratch-client-picker-campaign-note" className="mt-3 text-xs text-gray-500">
              If this link was for a specific campaign, it may belong to another client.
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
