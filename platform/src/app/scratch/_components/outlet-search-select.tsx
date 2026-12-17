'use client';

/**
 * Outlet combobox for the ONE-screen Redeem (owner 2026-12-09) — both "Outlet beats + ISR mapping" modes.
 *
 *  - Type part of the outlet name or ID → live server search (GET …/outlets/search, ~250 ms after typing stops). The
 *    answer to the LATEST request wins: an older, slower answer is dropped (sequence number) and the superseded
 *    request is aborted. Each match reads "Name · ID · Beat"; a match whose name equals the typed text exactly
 *    (`exactNameMatch`) is listed first. A failed search says so with a Retry.
 *  - Mapping ON: only outlets this rep may give cards to come back (the server decides). OFF: any outlet of the list.
 *  - The LAST option adds a new outlet — enabled only once the search for the CURRENT text has answered (otherwise the
 *    rep could add a duplicate of an outlet that was still loading). Wording: switch ON "Not in the list — add
 *    “<typed>”" (or, when the text looks like an outlet ID, "Not in your list — add a new outlet (ID added later by
 *    head office)"); switch OFF "Not in the list — add a new outlet". The parent gets `{ kind: 'new', typed }` and
 *    shows the new outlet's own boxes right below.
 *  - A picked outlet shows its name, ID and beat (read-only) with "Change outlet". Changing does NOT drop the current
 *    outlet: the search opens again and only a NEW pick replaces it; "Keep …" / Escape goes back to it (audit m8).
 *  - Accessible combobox (WAI-ARIA 1.2): input role=combobox + aria-expanded / aria-controls / aria-activedescendant,
 *    listbox of options; ↑ / ↓ / Home / End / Enter (picks the first option when none is highlighted) / Escape; errors
 *    linked with aria-describedby; the status line lives in an always-mounted polite live region. Big touch targets.
 */

import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Plus, Search, X } from 'lucide-react';
import { scratchOutletsApi, type ScratchOutletSearchRow } from '@/lib/scratch/outlets';
import { NEW_OUTLET_NO_ID, outletIdLine, outletListLabel } from '@/lib/scratch/outlet-id';

export const OUTLET_SEARCH_DEBOUNCE_MS = 250;
export const OUTLET_SEARCH_LIMIT = 20;
/** Same limits the server applies (outlet name: redeem rule; beat: outlet-mapping BEAT_MAX_CHARS). */
export const NEW_OUTLET_NAME_MAX = 60;
/** "Outlet name is free text" switch ON (owner 2026-12-16, Pladis): any characters, up to this many (server: redeem.rules.ts). */
export const FREE_OUTLET_NAME_MAX = 100;
/** The input box's own cap with the free switch ON: room to paste (the server cleans spaces / invisible characters first). */
export const FREE_OUTLET_NAME_INPUT_MAX = 200;
/** The longest outlet name this client's rule allows. */
export const outletNameMax = (free: boolean): number => (free ? FREE_OUTLET_NAME_MAX : NEW_OUTLET_NAME_MAX);
const graphemesOf = (s: string): string[] => [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(s)].map((g) => g.segment);
/**
 * The outlet name's length as THIS client's server rule counts it: free switch ON ⇒ user-perceived characters (grapheme
 * clusters — an emoji or a Hindi syllable is one); OFF ⇒ exactly as before (`.length`, the strict server's count).
 */
export const outletNameLength = (s: string, free: boolean): number => (free ? graphemesOf(s).length : s.length);
/** The first `n` characters by the same count (free: never splits an emoji / syllable; strict: as before). */
export const outletNameSlice = (s: string, n: number, free: boolean): string => (free ? graphemesOf(s).slice(0, n).join('') : s.slice(0, n));
export const NEW_OUTLET_BEAT_MAX = 100;

/**
 * Does the typed text look like an outlet ID rather than a shop name? All digits, or one word with a digit in it
 * (e.g. "A100", "PL-2231"). The campaign's real format rule is not sent to the browser (only its human hint), so the
 * server still checks the format.
 */
export function looksLikeOutletId(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  if (/^\d+$/.test(t)) return true;
  return /^[A-Za-z0-9][A-Za-z0-9\-_/.]*$/.test(t) && /\d/.test(t);
}

export type OutletSearchSelection =
  | { kind: 'existing'; outlet: ScratchOutletSearchRow }
  /** "Not in the list" — `typed` is what the rep had typed (the parent decides which new-outlet box it goes in). */
  | { kind: 'new'; typed: string };

type Search = typeof scratchOutletsApi.search;

interface Props {
  campaignId: string;
  value: OutletSearchSelection | null;
  onChange: (value: OutletSearchSelection | null) => void;
  /** Mapping switch ON (only the rep's own / team / open outlets are listed). */
  mapping?: boolean;
  disabled?: boolean;
  label?: string;
  /** The message shown under the outlet (client check or server `details.field === 'outlet'`). */
  error?: string | null;
  /** Lets the parent move focus here (Submit with an outlet problem, "Redeem another outlet"). */
  focusRef?: React.MutableRefObject<(() => void) | null>;
  /** Told when "Change outlet" opens / closes the search over a chosen outlet (Submit refuses while it is open). */
  onEditingChange?: (editing: boolean) => void;
  /** Injected in tests; defaults to the real API. */
  search?: Search;
  debounceMs?: number;
}

const TAG_LABEL: Record<string, string> = {
  YOU: 'Your outlet',
  MINE: 'Your outlet',
  TEAM: 'Your team',
  UNMAPPED: 'Open to all',
  OPEN: 'Open to all',
};

const tagOf = (o: ScratchOutletSearchRow): string | null => {
  const t = o.tag ?? o.mapped ?? null;
  return t ? (TAG_LABEL[t] ?? null) : null;
};

/** "Name · ID · Beat X" (or "Name (new outlet, no ID yet) · Beat X") — the one line the rep reads for every outlet. */
export function outletLine(o: Pick<ScratchOutletSearchRow, 'name' | 'outletCode' | 'beatName'>): string {
  const head = o.outletCode ? `${o.name ?? 'Outlet'} · ${o.outletCode}` : outletListLabel(o.name ?? 'Outlet', null);
  return [head, o.beatName ? `Beat ${o.beatName}` : null].filter(Boolean).join(' · ');
}

/** Space left between the sticky header and the search box once it has scrolled up. */
export const HEADER_GAP_PX = 8;

/**
 * How far below the top of the screen the sticky scratch header ends (its bottom edge, incl. the phone's safe-area strip
 * and the campaign switch when it wraps). Measured at focus time, so it is always the header's real height on this
 * screen. 0 when there is no header (or it has scrolled away, which a sticky header never does).
 */
export function stickyHeaderBottom(doc: Document | null = typeof document === 'undefined' ? null : document): number {
  const el = doc?.querySelector<HTMLElement>('[data-scratch-header]');
  if (!el) return 0;
  const bottom = el.getBoundingClientRect().bottom;
  return Number.isFinite(bottom) && bottom > 0 ? Math.ceil(bottom) : 0;
}

/**
 * Phone: tapping the search box scrolls it to the top so the on-screen keyboard can't cover it or its list — but it must
 * stop just BELOW the sticky header, not under it. `scroll-margin-top` is what `scrollIntoView({ block: 'start' })`
 * honours, and it works in whatever element actually scrolls.
 */
export function scrollBelowStickyHeader(el: HTMLElement, doc: Document | null = el.ownerDocument): void {
  el.style.scrollMarginTop = `${stickyHeaderBottom(doc) + HEADER_GAP_PX}px`;
  el.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
}

const chosenName =(v: OutletSearchSelection) => (v.kind === 'existing' ? (v.outlet.name ?? 'this outlet') : 'the new outlet');

export function OutletSearchSelect({
  campaignId,
  value,
  onChange,
  mapping = false,
  disabled,
  label = 'Outlet',
  error,
  focusRef,
  onEditingChange,
  search = scratchOutletsApi.search,
  debounceMs = OUTLET_SEARCH_DEBOUNCE_MS,
}: Props) {
  const baseId = useId().replace(/:/g, '');
  const inputId = `${baseId}-input`;
  const listId = `${baseId}-list`;
  const helpId = `${baseId}-help`;
  const errorId = `${baseId}-error`;
  const labelId = `${baseId}-label`;
  const optId = (i: number) => `${baseId}-opt-${i}`;

  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  /** A value is chosen but the rep pressed "Change" — searching again; the value stays until a new pick. */
  const [editing, setEditing] = useState(false);
  const [rawRows, setRawRows] = useState<ScratchOutletSearchRow[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  /** The query whose answer is on screen (null = nothing loaded yet). */
  const [shownFor, setShownFor] = useState<string | null>(null);
  const [active, setActive] = useState(-1);

  const seq = useRef(0);
  const abort = useRef<AbortController | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const changeRef = useRef<HTMLButtonElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);

  const searching = !value || editing;

  useEffect(() => {
    if (!focusRef) return;
    focusRef.current = () => (searching ? inputRef.current?.focus() : changeRef.current?.focus());
    return () => {
      focusRef.current = null;
    };
  }, [focusRef, searching]);

  // A new value from the parent (a pick, or a reset) ends "changing".
  useEffect(() => {
    setEditing(false);
  }, [value]);
  const editingNow = editing && !!value;
  useEffect(() => {
    onEditingChange?.(editingNow);
  }, [editingNow, onEditingChange]);

  // An exact name match first; otherwise the server's order (stable).
  const rows = useMemo(
    () => [...rawRows.filter((r) => r.exactNameMatch), ...rawRows.filter((r) => !r.exactNameMatch)],
    [rawRows],
  );

  const run = useCallback(
    async (q: string) => {
      const mine = ++seq.current;
      abort.current?.abort();
      const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      abort.current = ctrl;
      setLoading(true);
      setSearchError(null);
      const r = await search(campaignId, q, { limit: OUTLET_SEARCH_LIMIT, signal: ctrl?.signal });
      if (mine !== seq.current) return; // a newer search was asked for since — drop this answer
      setLoading(false);
      setShownFor(q);
      if (r.ok) {
        setRawRows(r.data.rows);
        setHasMore(r.data.hasMore);
        setSearchError(null);
      } else {
        setRawRows([]);
        setHasMore(false);
        setSearchError(
          (r as { status?: number }).status === 429 ? 'Too many searches — wait a minute, then press Retry.' : r.message,
        );
      }
      setActive(-1);
    },
    [campaignId, search],
  );

  // Debounced search once something is typed (the server needs at least 1 character).
  const q = query.trim();
  useEffect(() => {
    if (!open || !searching) return;
    if (!q) {
      seq.current++;
      abort.current?.abort();
      setRawRows([]);
      setShownFor(null);
      setLoading(false);
      setSearchError(null);
      return;
    }
    if (q === shownFor && !loading) return;
    const t = setTimeout(() => void run(q), debounceMs);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, q, run, debounceMs, searching]);

  // A different campaign: forget everything shown and typed for the old one.
  useEffect(() => {
    seq.current++;
    abort.current?.abort();
    setQuery('');
    setEditing(false);
    setOpen(false);
    setActive(-1);
    setRawRows([]);
    setShownFor(null);
    setSearchError(null);
    setLoading(false);
  }, [campaignId]);

  useEffect(() => () => abort.current?.abort(), []);

  /**
   * The list on screen is the answer for exactly what is typed now. Until then the old rows are hidden and nothing can
   * be picked (audit M-B: typing fast then Enter must never pick a row from the previous text).
   */
  const answered = !!q && shownFor === q && !loading;
  const shownRows = answered ? rows : [];
  // Options = the matches + (once something is typed) the "add a new outlet" entry, always last.
  const showNew = !!q;
  const newEnabled = answered && !searchError;
  const optionCount = shownRows.length + (showNew ? 1 : 0);
  const listOpen = searching && open && !!q;

  const idLike = looksLikeOutletId(q);
  const newLabel = !newEnabled
    ? searchError && answered
      ? 'Search failed — try again'
      : 'Searching…'
    : !mapping
      ? 'Not in the list — add a new outlet'
      : idLike
        ? 'Not in your list — add a new outlet (ID added later by head office)'
        : `Not in the list — add “${q}”`;

  const pick = (i: number) => {
    if (i < 0 || i >= optionCount || !answered) return;
    if (i === shownRows.length) {
      if (!newEnabled) return; // the search for this text hasn't answered (or failed) — never add blind
      setOpen(false);
      setActive(-1);
      onChange({ kind: 'new', typed: q });
      return;
    }
    setOpen(false);
    setActive(-1);
    const o = shownRows[i];
    // The same outlet again: nothing changes (keeps its OTP, cases …).
    if (value?.kind === 'existing' && value.outlet.id === o.id) {
      setEditing(false);
      return;
    }
    onChange({ kind: 'existing', outlet: o });
  };

  const cancelChange = () => {
    setEditing(false);
    setOpen(false);
    setActive(-1);
    setTimeout(() => changeRef.current?.focus(), 0);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!open) setOpen(true);
      if (optionCount) setActive((a) => Math.min(a + 1, optionCount - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (optionCount) setActive((a) => Math.max(a - 1, 0));
    } else if (e.key === 'Home' && open && optionCount) {
      e.preventDefault();
      setActive(0);
    } else if (e.key === 'End' && open && optionCount) {
      e.preventDefault();
      setActive(optionCount - 1);
    } else if (e.key === 'Enter') {
      e.preventDefault(); // never submits anything by itself
      // The phone's "Search" key: the highlighted option, else the first one.
      if (listOpen) pick(active >= 0 ? active : 0);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      if (open && listOpen) {
        setOpen(false);
        setActive(-1);
      } else if (editing) {
        cancelChange();
      } else if (query) {
        setQuery('');
      }
    }
  };

  const startChange = () => {
    setEditing(true);
    setOpen(true);
    setTimeout(() => inputRef.current?.focus(), 0);
  };

  const errorEl = error ? (
    <p id={errorId} className="text-sm text-red-700" data-testid="outlet-error">
      {error}
    </p>
  ) : null;

  // ── A chosen outlet / "not in the list": show it with "Change" ──────────────────────────────
  if (value && !editing) {
    const o = value.kind === 'existing' ? value.outlet : null;
    const tag = o ? tagOf(o) : null;
    return (
      <div className="space-y-1.5" data-testid="outlet-chosen" role="group" aria-labelledby={labelId}>
        <p className="text-sm font-medium text-gray-700" id={labelId}>
          {label}
        </p>
        <div
          className={`flex items-start justify-between gap-3 rounded-lg border bg-white px-3 py-2 ${error ? 'border-red-400' : 'border-gray-200'}`}
        >
          {o ? (
            <div className="min-w-0 space-y-0.5">
              <p className="font-medium text-gray-900 break-words">{o.name ?? 'Outlet'}</p>
              <p className="text-xs text-gray-600" data-testid="outlet-chosen-id">
                {o.outletCode ? (
                  <>
                    ID <span className="font-mono">{o.outletCode}</span>
                  </>
                ) : (
                  outletIdLine(null)
                )}
                {tag ? ` · ${tag}` : ''}
              </p>
              <p className="text-sm text-gray-800" data-testid="outlet-chosen-beat">
                Beat: {o.beatName ?? '—'}
              </p>
            </div>
          ) : (
            <div className="min-w-0">
              <p className="font-medium text-gray-900">New outlet — not in the list</p>
              <p className="text-xs text-gray-600">
                {mapping
                  ? 'Fill its name and beat below. The outlet ID stays blank — head office adds it later.'
                  : 'Fill its outlet ID below (the name is optional).'}
              </p>
            </div>
          )}
          <button
            ref={changeRef}
            type="button"
            onClick={startChange}
            disabled={disabled}
            className="inline-flex min-h-[44px] shrink-0 items-center justify-center rounded-md border border-gray-300 bg-transparent px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50"
            aria-describedby={error ? errorId : undefined}
          >
            {o ? 'Change outlet' : 'Search again'}
          </button>
        </div>
        {errorEl}
      </div>
    );
  }

  // ── The combobox ────────────────────────────────────────────────────────────────────────────
  const activeId = listOpen && active >= 0 ? optId(active) : undefined;
  const statusText = !listOpen
    ? ''
    : !answered
      ? 'Searching…'
      : searchError
        ? ''
        : rows.length === 0
          ? `No outlets match "${shownFor}".`
          : hasMore
            ? `Showing the first ${rows.length} — type more to narrow the list.`
            : `${rows.length} outlet${rows.length === 1 ? '' : 's'}`;
  return (
    <div className="space-y-1.5" ref={boxRef}>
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
          aria-expanded={listOpen}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={activeId}
          aria-describedby={[helpId, error ? errorId : null].filter(Boolean).join(' ')}
          aria-invalid={error ? true : undefined}
          autoComplete="off"
          inputMode="search"
          enterKeyHint="search"
          placeholder="Type the outlet name or ID"
          disabled={disabled}
          value={query}
          className={`w-full min-h-[44px] rounded-md border bg-white pl-9 pr-12 text-base sm:text-sm focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)] ${error ? 'border-red-400' : 'border-gray-300'}`}
          onChange={(e) => {
            setQuery(e.target.value);
            setOpen(true);
            setActive(-1);
          }}
          onFocus={(e) => {
            setOpen(true);
            // Phone: keep the box (and its list) above the on-screen keyboard — and just below the sticky header.
            scrollBelowStickyHeader(e.currentTarget);
          }}
          onKeyDown={onKeyDown}
          onBlur={(e) => {
            // Keep it open while a click lands on an option (options use onMouseDown preventDefault).
            if (!boxRef.current?.contains(e.relatedTarget as Node | null)) setOpen(false);
          }}
        />
        {query && (
          <button
            type="button"
            aria-label="Clear search"
            className="absolute right-0.5 top-1/2 -translate-y-1/2 inline-flex h-11 w-11 items-center justify-center text-gray-500"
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
      <p id={helpId} className="text-xs text-gray-500">
        {mapping ? 'Only outlets you can give cards to are listed.' : 'Type part of the outlet name or ID.'}
      </p>
      {errorEl}
      {editing && value && (
        <button
          type="button"
          className="min-h-[44px] text-sm font-medium text-gray-700 underline"
          onClick={cancelChange}
        >
          Keep {chosenName(value)}
        </button>
      )}
      {/* Always mounted, so screen readers announce what is filled in later. */}
      <div aria-live="polite" className="space-y-1">
        <p role="status" className="px-1 text-xs text-gray-500" data-testid="outlet-search-status">
          {statusText}
        </p>
        {listOpen && answered && searchError && (
          <p className="flex flex-wrap items-center gap-2 px-1 text-sm text-red-700" data-testid="outlet-search-error">
            Couldn&apos;t search the outlets: {searchError}
            <button
              type="button"
              className="min-h-[44px] font-medium underline"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void run(q)}
            >
              Retry
            </button>
          </p>
        )}
      </div>
      {listOpen && (
        <div className="rounded-lg border border-gray-200 bg-white shadow-sm">
          <ul id={listId} role="listbox" aria-label="Outlets" className="max-h-72 overflow-y-auto py-1">
            {shownRows.map((o, i) => {
              const tag = tagOf(o);
              return (
                <li
                  key={o.id}
                  id={optId(i)}
                  role="option"
                  aria-selected={active === i}
                  data-testid="outlet-option"
                  className={`cursor-pointer px-3 py-2 min-h-[44px] ${active === i ? 'bg-gray-100' : ''}`}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => pick(i)}
                >
                  <div className="flex items-start justify-between gap-2">
                    <p className="min-w-0 text-sm text-gray-900 break-words">
                      <span className="font-medium">{o.name ?? 'Outlet'}</span>
                      <span className="text-gray-600">
                        {o.outletCode ? (
                          <>
                            {' · '}
                            <span className="font-mono">{o.outletCode}</span>
                          </>
                        ) : (
                          ` (${NEW_OUTLET_NO_ID})`
                        )}
                        {o.beatName ? ` · Beat ${o.beatName}` : ''}
                      </span>
                    </p>
                    {(tag || o.exactNameMatch) && (
                      <span className="shrink-0 rounded bg-gray-100 px-1.5 py-0.5 text-[11px] text-gray-700">
                        {o.exactNameMatch ? 'Same name' : tag}
                      </span>
                    )}
                  </div>
                </li>
              );
            })}
            {showNew && (
              <li
                key="__new__"
                id={optId(shownRows.length)}
                role="option"
                aria-selected={active === shownRows.length}
                aria-disabled={!newEnabled || undefined}
                className={`border-t px-3 py-2 min-h-[44px] flex items-center gap-2 text-sm font-medium ${newEnabled ? 'cursor-pointer text-[var(--brand-primary)]' : 'cursor-not-allowed text-gray-400'} ${active === shownRows.length ? 'bg-gray-100' : ''}`}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setActive(shownRows.length)}
                onClick={() => pick(shownRows.length)}
                data-testid="outlet-option-new"
              >
                <Plus className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span className="break-words">{newLabel}</span>
              </li>
            )}
          </ul>
        </div>
      )}
    </div>
  );
}

export default OutletSearchSelect;
