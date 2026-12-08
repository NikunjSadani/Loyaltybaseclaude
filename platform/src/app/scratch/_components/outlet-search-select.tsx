'use client';

/**
 * Searchable outlet dropdown for the redeem screen — "Outlet beats + ISR mapping" switch ON only (owner 2026-12-07,
 * Pladis). Replaces the typed Outlet ID box when the switch is on; the page decides (phase 2).
 *
 *  - Type part of the outlet ID or name → server search (GET …/outlets/search, debounced, limited). The answer to the
 *    LATEST request wins: an older, slower answer is dropped (sequence number) and the superseded request is aborted.
 *  - Only outlets the rep may redeem come back (mapped to them / their team, plus unmapped ones) — the server decides.
 *  - "Not in the list — add a new outlet": the rep enters only Outlet name + Beat name; the Outlet ID stays blank
 *    (head office gives it one later). The parent gets `{ kind: 'new', name, beatName }`.
 *  - Accessible combobox (WAI-ARIA 1.2 pattern): input role=combobox + aria-expanded / aria-controls /
 *    aria-activedescendant; listbox of options; ↑ / ↓ / Home / End / Enter / Escape. Big touch targets for phones.
 */

import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Plus, Search, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { outletIdLabel, scratchOutletsApi, type ScratchOutletSearchRow } from '@/lib/scratch/outlets';

export const OUTLET_SEARCH_DEBOUNCE_MS = 300;
export const OUTLET_SEARCH_LIMIT = 20;
/** Same limits the server applies (outlet name: redeem rule; beat: outlet-mapping BEAT_MAX_CHARS). */
export const NEW_OUTLET_NAME_MAX = 60;
export const NEW_OUTLET_BEAT_MAX = 100;

export type OutletSearchSelection =
  | { kind: 'existing'; outlet: ScratchOutletSearchRow }
  | { kind: 'new'; name: string; beatName: string };

type Search = typeof scratchOutletsApi.search;

interface Props {
  campaignId: string;
  value: OutletSearchSelection | null;
  onChange: (value: OutletSearchSelection | null) => void;
  disabled?: boolean;
  label?: string;
  /** Injected in tests; defaults to the real API. */
  search?: Search;
  debounceMs?: number;
  /** The rep adding a new outlet is an ISR ⇒ it is mapped to them; a manager's new outlet is left open (owner 2026-12-08). */
  creatorIsIsr?: boolean;
}

const MAPPED_LABEL: Record<ScratchOutletSearchRow['mapped'], string> = {
  YOU: 'Your outlet',
  TEAM: 'Your team',
  UNMAPPED: 'Open to all',
};

const NEW_OPTION = '__new__';

export function OutletSearchSelect({
  campaignId,
  value,
  onChange,
  disabled,
  label = 'Outlet',
  search = scratchOutletsApi.search,
  debounceMs = OUTLET_SEARCH_DEBOUNCE_MS,
  creatorIsIsr = false,
}: Props) {
  const baseId = useId().replace(/:/g, '');
  const inputId = `${baseId}-input`;
  const listId = `${baseId}-list`;
  const optId = (i: number) => `${baseId}-opt-${i}`;

  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<ScratchOutletSearchRow[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The query whose answer is on screen (null = nothing loaded yet). */
  const [shownFor, setShownFor] = useState<string | null>(null);
  const [active, setActive] = useState(-1);

  const [adding, setAdding] = useState(false);
  const [newName, setNewName] = useState('');
  const [newBeat, setNewBeat] = useState('');
  const [newError, setNewError] = useState<string | null>(null);

  const seq = useRef(0);
  const abort = useRef<AbortController | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const run = useCallback(
    async (q: string) => {
      const mine = ++seq.current;
      abort.current?.abort();
      const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      abort.current = ctrl;
      setLoading(true);
      const r = await search(campaignId, q, { limit: OUTLET_SEARCH_LIMIT, signal: ctrl?.signal });
      if (mine !== seq.current) return; // a newer search was asked for since — drop this answer
      setLoading(false);
      setShownFor(q);
      if (r.ok) {
        setRows(r.data.rows);
        setHasMore(r.data.hasMore);
        setError(null);
      } else {
        setRows([]);
        setHasMore(false);
        setError(r.message);
      }
      setActive(-1);
    },
    [campaignId, search],
  );

  // Debounced search while the list is open.
  useEffect(() => {
    if (!open) return;
    const q = query.trim();
    if (q === shownFor && !loading) return;
    const t = setTimeout(() => void run(q), shownFor === null ? 0 : debounceMs);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, query, run, debounceMs]);

  // A different campaign: forget everything shown for the old one.
  useEffect(() => {
    seq.current++;
    abort.current?.abort();
    setRows([]);
    setShownFor(null);
    setError(null);
    setLoading(false);
  }, [campaignId]);

  useEffect(() => () => abort.current?.abort(), []);

  // Options = the matches + the "not in the list" entry (always last).
  const optionCount = rows.length + 1;

  const pick = (i: number) => {
    if (i < 0) return;
    if (i === rows.length) {
      setAdding(true);
      setOpen(false);
      // A typed name (not an ID-looking string) is a good start for the new outlet's name.
      setNewName((cur) => cur || (/\d{4,}/.test(query) ? '' : query.trim().slice(0, NEW_OUTLET_NAME_MAX)));
      setNewError(null);
      return;
    }
    onChange({ kind: 'existing', outlet: rows[i] });
    setOpen(false);
    setQuery('');
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!open) setOpen(true);
      setActive((a) => Math.min(a + 1, optionCount - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((a) => Math.max(a - 1, 0));
    } else if (e.key === 'Home' && open) {
      e.preventDefault();
      setActive(0);
    } else if (e.key === 'End' && open) {
      e.preventDefault();
      setActive(optionCount - 1);
    } else if (e.key === 'Enter') {
      if (open && active >= 0) {
        e.preventDefault();
        pick(active);
      }
    } else if (e.key === 'Escape') {
      if (open) {
        e.preventDefault();
        setOpen(false);
        setActive(-1);
      }
    }
  };

  const useNew = () => {
    const name = newName.replace(/\s+/g, ' ').trim();
    const beatName = newBeat.replace(/\s+/g, ' ').trim();
    if (!name) return setNewError('Enter the outlet name.');
    if (name.length > NEW_OUTLET_NAME_MAX) return setNewError(`The outlet name can be at most ${NEW_OUTLET_NAME_MAX} characters.`);
    if (!beatName) return setNewError('Enter the beat name.');
    if (beatName.length > NEW_OUTLET_BEAT_MAX) return setNewError(`The beat name can be at most ${NEW_OUTLET_BEAT_MAX} characters.`);
    setNewError(null);
    setAdding(false);
    onChange({ kind: 'new', name, beatName });
  };

  const clear = () => {
    onChange(null);
    setAdding(false);
    setNewName('');
    setNewBeat('');
    setQuery('');
    setTimeout(() => inputRef.current?.focus(), 0);
  };

  // ── A chosen outlet / new outlet: show it with "Change" ─────────────────────────────────────
  if (value) {
    return (
      <div className="space-y-1.5" data-testid="outlet-chosen">
        <p className="text-sm font-medium text-gray-700">{label}</p>
        <div className="flex items-start justify-between gap-3 rounded-lg border border-gray-200 bg-white px-3 py-2">
          {value.kind === 'existing' ? (
            <div className="min-w-0">
              <p className="font-medium text-gray-900 break-words">{value.outlet.name ?? 'Outlet'}</p>
              <p className="text-xs text-gray-600">
                <span className={value.outlet.outletCode ? 'font-mono' : ''}>{outletIdLabel(value.outlet.outletCode)}</span>
                {value.outlet.beatName ? ` · Beat ${value.outlet.beatName}` : ''}
              </p>
            </div>
          ) : (
            <div className="min-w-0">
              <p className="font-medium text-gray-900 break-words">{value.name}</p>
              <p className="text-xs text-gray-600">New outlet · Beat {value.beatName} · {outletIdLabel(null)}</p>
            </div>
          )}
          <Button size="sm" variant="outline" onClick={clear} disabled={disabled} className="min-h-[44px] shrink-0">
            Change
          </Button>
        </div>
      </div>
    );
  }

  // ── "Not in the list": name + beat name only ────────────────────────────────────────────────
  if (adding) {
    return (
      <div className="space-y-3 rounded-lg border border-gray-200 bg-white p-3" data-testid="outlet-new-form">
        <div>
          <p className="text-sm font-semibold text-gray-900">Add a new outlet</p>
          <p className="text-xs text-gray-600">
            The outlet ID stays blank — head office adds it later.{' '}
            {creatorIsIsr
              ? 'The outlet is mapped to you, so you (and your managers) can give it cards next time; find it by its name.'
              : 'It is left open to your whole team — anyone in the sales team can give it cards next time; find it by its name.'}
          </p>
        </div>
        <Input
          id={`${baseId}-new-name`}
          label="Outlet name"
          value={newName}
          maxLength={NEW_OUTLET_NAME_MAX}
          autoComplete="off"
          onChange={(e) => setNewName(e.target.value)}
          disabled={disabled}
        />
        <Input
          id={`${baseId}-new-beat`}
          label="Beat name"
          value={newBeat}
          maxLength={NEW_OUTLET_BEAT_MAX}
          autoComplete="off"
          onChange={(e) => setNewBeat(e.target.value)}
          disabled={disabled}
        />
        {newError && (
          <p role="alert" className="text-sm text-red-700">
            {newError}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <Button variant="primary" onClick={useNew} disabled={disabled} className="min-h-[44px]">
            Use this new outlet
          </Button>
          <Button
            variant="ghost"
            onClick={() => {
              setAdding(false);
              setNewError(null);
              setOpen(true);
              setTimeout(() => inputRef.current?.focus(), 0);
            }}
            disabled={disabled}
            className="min-h-[44px]"
          >
            Back to search
          </Button>
        </div>
      </div>
    );
  }

  // ── The combobox ────────────────────────────────────────────────────────────────────────────
  const activeId = open && active >= 0 ? optId(active) : undefined;
  return (
    <div className="space-y-1.5">
      <label htmlFor={inputId} className="text-sm font-medium text-gray-700">
        {label}
      </label>
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" aria-hidden="true" />
        <input
          ref={inputRef}
          id={inputId}
          type="text"
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={activeId}
          aria-describedby={`${baseId}-help`}
          autoComplete="off"
          inputMode="search"
          enterKeyHint="search"
          placeholder="Type outlet ID or name"
          disabled={disabled}
          value={query}
          className="w-full min-h-[44px] rounded-md border border-gray-300 bg-white pl-9 pr-9 text-base sm:text-sm focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]"
          onChange={(e) => {
            setQuery(e.target.value);
            setOpen(true);
            setActive(-1);
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKeyDown}
          onBlur={(e) => {
            // Keep it open while a click lands on an option (options use onMouseDown preventDefault).
            if (!e.currentTarget.parentElement?.parentElement?.contains(e.relatedTarget as Node | null)) setOpen(false);
          }}
        />
        {query && (
          <button
            type="button"
            aria-label="Clear search"
            className="absolute right-1 top-1/2 -translate-y-1/2 inline-flex h-10 w-10 items-center justify-center text-gray-500"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              setQuery('');
              inputRef.current?.focus();
            }}
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        )}
      </div>
      <p id={`${baseId}-help`} className="text-xs text-gray-500">
        Only outlets you can give cards to are listed.
      </p>
      {open && (
        <div className="rounded-lg border border-gray-200 bg-white shadow-sm">
          <p role="status" aria-live="polite" className="px-3 pt-2 text-xs text-gray-500" data-testid="outlet-search-status">
            {loading
              ? 'Searching…'
              : error
                ? ''
                : shownFor === null
                  ? ''
                  : rows.length === 0
                    ? shownFor
                      ? `No outlets match "${shownFor}".`
                      : 'No outlets yet.'
                    : hasMore
                      ? shownFor
                        ? `Showing the first ${rows.length} — type more to narrow the list.`
                        : `Showing the first ${rows.length} of your outlets — more exist: type a name or ID to find the others.`
                      : `${rows.length} outlet${rows.length === 1 ? '' : 's'}`}
          </p>
          {error && (
            <p role="alert" className="px-3 pt-1 text-sm text-red-700">
              Couldn&apos;t search the outlets: {error}
            </p>
          )}
          <ul id={listId} role="listbox" aria-label="Outlets" className="max-h-72 overflow-y-auto py-1">
            {rows.map((o, i) => (
              <li
                key={o.id}
                id={optId(i)}
                role="option"
                aria-selected={active === i}
                className={`cursor-pointer px-3 py-2 min-h-[44px] ${active === i ? 'bg-gray-100' : ''}`}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setActive(i)}
                onClick={() => pick(i)}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-gray-900 break-words">{o.name ?? 'Outlet'}</p>
                    <p className="text-xs text-gray-600">
                      <span className={o.outletCode ? 'font-mono' : ''}>{outletIdLabel(o.outletCode)}</span>
                      {o.beatName ? ` · Beat ${o.beatName}` : ''}
                    </p>
                  </div>
                  <span className="shrink-0 rounded bg-gray-100 px-1.5 py-0.5 text-[11px] text-gray-700">{MAPPED_LABEL[o.mapped]}</span>
                </div>
              </li>
            ))}
            <li
              key={NEW_OPTION}
              id={optId(rows.length)}
              role="option"
              aria-selected={active === rows.length}
              className={`cursor-pointer border-t px-3 py-2 min-h-[44px] flex items-center gap-2 text-sm font-medium text-[var(--brand-primary)] ${active === rows.length ? 'bg-gray-100' : ''}`}
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => setActive(rows.length)}
              onClick={() => pick(rows.length)}
              data-testid="outlet-option-new"
            >
              <Plus className="w-4 h-4" aria-hidden="true" />
              Not in the list — add a new outlet
            </li>
          </ul>
        </div>
      )}
    </div>
  );
}

export default OutletSearchSelect;
