'use client';

/* ─── "Daily payout-tracker email" — the client's To / CC lists ───────────────────────────────────────────────────
   Used in TWO places (owner decision 2026-12-02 — editors: Gifsy Admin + the client's own admin):
     · audience 'gifsy'  — Gifsy console client page.  GET /api/gifsy/clients/:slug/payout-tracker,
                           PUT …/payout-tracker/recipients (GIFSY_ADMIN; GIFSY_STAFF read-only).
     · audience 'client' — client admin portal Settings. GET /api/admin/payout-tracker, PUT …/recipients — the tenant
                           comes from the session. Renders NOTHING while loading or when the client has no tracker.
   Only the two lists are editable; on/off, send time and days are read-only (set by Gifsy). Edits are staged (add /
   remove one, paste to add, paste to remove); Save opens a REVIEW built from the current draft (added / removed /
   moved / skipped / invalid / ignored, all listed) and only "Confirm and save" writes. 409 → reload, or reload and
   re-apply my changes on top of the fresh lists.
──────────────────────────────────────────────────────────────────────────────────────────────────────────────── */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle, Loader2, Mail, RefreshCw, Search, X } from 'lucide-react';
import { api } from '@/lib/api-client';
import {
  applyAdd, applyRemove, buildReview, formatDays, isValidTrackerEmail, LIST_LABEL, plural, planAdd, planRemove,
  reapplyChanges, trackerSummary,
  type AddPlan, type ListName, type Lists, type RemovePlan, type TrackerSaveResult, type TrackerView,
} from '@/lib/payout-tracker-recipients';
import { isIdentityChanged } from '@/lib/page-identity';

export const UNSAVED_TRACKER_MESSAGE = 'You have unsaved changes to the daily payout-tracker email recipients. Leave without saving?';

type Audience = 'gifsy' | 'client';
type Tone = 'dark' | 'light';

const THEMES = {
  dark: {
    text: 'text-white', sub: 'text-white/70', muted: 'text-white/50', faint: 'text-white/40',
    input: 'w-full bg-white/5 border border-white/10 rounded-lg px-3 py-2 text-sm text-white placeholder:text-white/30 focus:outline-none focus:border-white/40 focus:ring-2 focus:ring-white/10 disabled:opacity-50',
    primary: 'inline-flex items-center justify-center gap-1.5 px-3 py-2 bg-[var(--brand-primary)] text-white text-xs font-medium rounded-lg hover:opacity-90 transition-opacity disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-white/40',
    ghost: 'inline-flex items-center justify-center gap-1.5 px-3 py-2 bg-white/5 border border-white/10 text-white/70 text-xs font-medium rounded-lg hover:text-white transition-colors disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-white/40',
    panel: 'rounded-lg border border-white/10 bg-white/[0.02]', panelStrong: 'rounded-lg border border-white/15 bg-white/[0.03]',
    listBox: 'rounded border border-white/10', divide: 'divide-white/5', mono: 'text-white/80', box: 'border-white/10 bg-black/10 text-white/80',
    rowBtn: 'text-white/40 hover:bg-white/10 hover:text-white focus-visible:ring-white/40',
    info: 'border-blue-500/20 bg-blue-500/10 text-blue-200', warn: 'border-amber-500/40 bg-amber-500/10 text-amber-200',
    bad: 'border-red-500/30 bg-red-500/10 text-red-200', good: 'border-green-500/30 bg-green-500/10 text-green-200',
    amber: 'text-amber-300', red: 'text-red-300', green: 'text-green-300', errorText: 'text-red-400', dashed: 'border-white/10',
  },
  light: {
    text: 'text-gray-900', sub: 'text-gray-700', muted: 'text-gray-500', faint: 'text-gray-400',
    input: 'w-full bg-white border border-gray-200 rounded-lg px-3 py-2 text-sm text-gray-900 placeholder:text-gray-400 focus:outline-none focus:border-gray-400 focus:ring-2 focus:ring-[var(--brand-primary)]/20 disabled:opacity-50',
    primary: 'inline-flex items-center justify-center gap-1.5 px-3 py-2 bg-[var(--brand-primary)] text-white text-xs font-medium rounded-lg hover:opacity-90 transition-opacity disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)]/40',
    ghost: 'inline-flex items-center justify-center gap-1.5 px-3 py-2 bg-white border border-gray-200 text-gray-700 text-xs font-medium rounded-lg hover:bg-gray-50 transition-colors disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)]/40',
    panel: 'rounded-lg border border-gray-200 bg-white', panelStrong: 'rounded-lg border border-gray-300 bg-gray-50',
    listBox: 'rounded border border-gray-200', divide: 'divide-gray-100', mono: 'text-gray-800', box: 'border-gray-200 bg-gray-50 text-gray-800',
    rowBtn: 'text-gray-400 hover:bg-gray-100 hover:text-gray-800 focus-visible:ring-[var(--brand-primary)]/40',
    info: 'border-blue-200 bg-blue-50 text-blue-800', warn: 'border-amber-300 bg-amber-50 text-amber-900',
    bad: 'border-red-200 bg-red-50 text-red-800', good: 'border-emerald-200 bg-emerald-50 text-emerald-800',
    amber: 'text-amber-700', red: 'text-red-700', green: 'text-emerald-700', errorText: 'text-red-600', dashed: 'border-gray-200',
  },
} as const;
type Theme = (typeof THEMES)[Tone];

const fmtWhen = (iso: string) =>
  new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const n = (x: number) => x.toLocaleString('en-IN');
const union = (a: string[], b: string[]) => [...a, ...b.filter((x) => !a.includes(x))];

/** Everything the pastes reported while editing — carried into the review so nothing disappears silently. */
interface EditLog {
  alreadyPresent: string[];
  alreadyInTo: string[];
  invalid: string[];
  repeated: string[];
  ignoredNames: string[];
  notOnList: string[];
}
const EMPTY_LOG: EditLog = { alreadyPresent: [], alreadyInTo: [], invalid: [], repeated: [], ignoredNames: [], notOnList: [] };

/** A list of addresses; collapsed behind "Show N" when long. */
function AddressList({ items, t, testId, collapseOver = 10 }: { items: string[]; t: Theme; testId: string; collapseOver?: number }) {
  const list = (
    <ul data-testid={testId} className={`mt-1 max-h-40 overflow-auto rounded border px-2 py-1 font-mono text-xs break-all ${t.box}`}>
      {items.map((a) => <li key={a}>{a}</li>)}
    </ul>
  );
  if (items.length <= collapseOver) return list;
  return (
    <details className="mt-1">
      <summary className={`cursor-pointer text-[11px] ${t.muted}`}>Show all {n(items.length)}</summary>
      {list}
    </details>
  );
}

function PlanNote({ plan, list, t }: { plan: AddPlan | RemovePlan; list: ListName; t: Theme }) {
  const label = LIST_LABEL[list];
  const head = plan.kind === 'add'
    ? (plan.toAdd.length ? `Added ${plural(plan.toAdd.length, 'address', 'addresses')} to ${label} (not saved yet).` : 'Nothing new to add.')
    : (plan.toRemove.length ? `Removed ${plural(plan.toRemove.length, 'address', 'addresses')} from ${label} (not saved yet).` : 'Nothing to remove.');
  return (
    <div className="space-y-1.5 text-xs" data-testid={`tracker-note-${list}`}>
      <p className={t.sub}>{head}</p>
      {plan.kind === 'add' && plan.alreadyPresent.length > 0 && (
        <div className={t.sub}>{n(plan.alreadyPresent.length)} already on the list — skipped:
          <AddressList items={plan.alreadyPresent} t={t} testId={`tracker-note-already-${list}`} /></div>
      )}
      {plan.kind === 'add' && plan.alreadyInTo.length > 0 && (
        <div className={t.sub}>{n(plan.alreadyInTo.length)} already in To — skipped (an address can be in only one list):
          <AddressList items={plan.alreadyInTo} t={t} testId={`tracker-note-in-to-${list}`} /></div>
      )}
      {plan.kind === 'add' && plan.movedFromCc.length > 0 && (
        <div className={t.sub}>{n(plan.movedFromCc.length)} moved from CC to To:
          <AddressList items={plan.movedFromCc} t={t} testId={`tracker-note-moved-${list}`} /></div>
      )}
      {plan.kind === 'remove' && plan.notOnList.length > 0 && (
        <div className={t.amber}>{n(plan.notOnList.length)} not on this list — nothing to remove{plan.onOtherList.length ? ` (${n(plan.onOtherList.length)} of them are in ${LIST_LABEL[list === 'to' ? 'cc' : 'to']})` : ''}:
          <AddressList items={plan.notOnList} t={t} testId={`tracker-note-not-on-list-${list}`} /></div>
      )}
      {plan.repeated.length > 0 && (
        <div className={t.sub}>{n(plan.repeated.length)} appeared more than once in the paste — counted once:
          <AddressList items={plan.repeated} t={t} testId={`tracker-note-repeated-${list}`} /></div>
      )}
      {plan.invalid.length > 0 && (
        <div className={t.amber} data-testid={`tracker-note-invalid-${list}`}>
          {plural(plan.invalid.length, 'entry', 'entries')} not used — not a valid email address:
          <AddressList items={plan.invalid} t={t} testId={`tracker-note-invalid-list-${list}`} />
        </div>
      )}
      {plan.ignoredNames.length > 0 && (
        <div className={t.muted}>Ignored as names (no email address next to them):
          <AddressList items={plan.ignoredNames} t={t} testId={`tracker-note-names-${list}`} /></div>
      )}
    </div>
  );
}

function RecipientListEditor({
  list, items, canEdit, busy, onRemoveOne, onPaste, note, t,
}: {
  list: ListName;
  items: string[];
  canEdit: boolean;
  busy: boolean;
  onRemoveOne: (email: string) => void;
  onPaste: (kind: 'add' | 'remove', text: string) => void;
  note: AddPlan | RemovePlan | null;
  t: Theme;
}) {
  const label = LIST_LABEL[list];
  const [query, setQuery] = useState('');
  const [addText, setAddText] = useState('');
  const [removeText, setRemoveText] = useState('');
  const listRef = useRef<HTMLUListElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const addRef = useRef<HTMLTextAreaElement>(null);
  const removeRef = useRef<HTMLTextAreaElement>(null);
  const focusAfter = useRef<number | null>(null);

  const q = query.trim().toLowerCase();
  const filtered = useMemo(() => (q ? items.filter((a) => a.includes(q)) : items), [items, q]);

  // After a remove, keep keyboard focus in the list: the next row's remove button, else the search box.
  useEffect(() => {
    if (focusAfter.current == null) return;
    const i = focusAfter.current;
    focusAfter.current = null;
    const buttons = listRef.current?.querySelectorAll<HTMLButtonElement>('button[data-remove]') ?? [];
    if (buttons.length) buttons[Math.min(i, buttons.length - 1)].focus();
    else searchRef.current?.focus();
  }, [items]);

  const id = (s: string) => `tracker-${list}-${s}`;

  return (
    <section aria-labelledby={id('heading')} className={`min-w-0 space-y-2 p-3 ${t.panel}`}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h4 id={id('heading')} className={`text-sm font-semibold ${t.text}`}>{label}</h4>
        <span className={`text-xs ${t.muted}`} data-testid={id('count')}>{plural(items.length, 'address', 'addresses')}</span>
      </div>

      <div className="relative">
        <label htmlFor={id('search')} className="sr-only">Search {label} addresses</label>
        <Search className={`pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 ${t.faint}`} aria-hidden />
        <input ref={searchRef} id={id('search')} type="search" value={query} onChange={(e) => setQuery(e.target.value)}
          placeholder={`Search ${label}`} className={`${t.input} pl-8`} autoComplete="off" />
      </div>
      {q && (
        <p className={`text-[11px] ${t.faint}`} aria-live="polite" data-testid={id('search-count')}>
          {n(filtered.length)} of {n(items.length)} match “{query.trim()}”
        </p>
      )}

      {items.length === 0 ? (
        <p className={`rounded border border-dashed px-3 py-4 text-center text-xs ${t.dashed} ${t.faint}`} data-testid={id('empty')}>
          {list === 'to' ? 'No To addresses — at least one is needed for the email to go.' : 'No CC addresses.'}
        </p>
      ) : (
        <ul ref={listRef} aria-label={`${label} addresses`} className={`max-h-64 overflow-auto divide-y ${t.divide} ${t.listBox}`} data-testid={id('list')}>
          {filtered.map((a, i) => {
            const bad = !isValidTrackerEmail(a);
            return (
              <li key={a} className="flex items-center justify-between gap-2 px-2 py-1.5">
                <span className={`min-w-0 break-all font-mono text-xs ${bad ? t.red : t.mono}`}>
                  {a}
                  {bad && <span className={`ml-2 font-sans text-[10px] uppercase tracking-wide ${t.red}`}>not valid</span>}
                </span>
                {canEdit && (
                  <button type="button" data-remove disabled={busy} aria-label={`Remove ${a} from ${label}`}
                    onClick={() => { focusAfter.current = i; onRemoveOne(a); }}
                    className={`flex-shrink-0 rounded p-1.5 focus:outline-none focus-visible:ring-2 disabled:opacity-50 ${t.rowBtn}`}>
                    <X className="h-3.5 w-3.5" aria-hidden />
                  </button>
                )}
              </li>
            );
          })}
          {filtered.length === 0 && <li className={`px-2 py-3 text-center text-xs ${t.faint}`}>No address matches.</li>}
        </ul>
      )}

      {canEdit && (
        <div className="space-y-3 pt-1">
          <div className="space-y-1.5">
            <label htmlFor={id('paste')} className={`block text-xs ${t.muted}`}>Add to {label} — paste or type addresses</label>
            <textarea ref={addRef} id={id('paste')} rows={3} value={addText} disabled={busy} onChange={(e) => setAddText(e.target.value)}
              placeholder={'Isha Arora <isha.arora@example.com>; Ravi <ravi@example.com>\nor one per line, or separated by commas'}
              aria-describedby={id('paste-help')} className={`${t.input} font-mono text-xs`} spellCheck={false} autoCapitalize="none" />
            <p id={id('paste-help')} className={`text-[11px] ${t.faint}`}>
              Outlook format (Name &lt;email&gt;; …), commas, semicolons, one per line or rows copied from Excel all work. Every address is picked out; anything else is listed, not added.
            </p>
            <button type="button" className={t.ghost} disabled={busy || !addText.trim()} data-testid={id('add')}
              onClick={() => { onPaste('add', addText); setAddText(''); addRef.current?.focus(); }}>
              Add to {label}
            </button>
          </div>
          <div className="space-y-1.5">
            <label htmlFor={id('remove-paste')} className={`block text-xs ${t.muted}`}>Remove these from {label} — paste addresses</label>
            <textarea ref={removeRef} id={id('remove-paste')} rows={2} value={removeText} disabled={busy} onChange={(e) => setRemoveText(e.target.value)}
              className={`${t.input} font-mono text-xs`} spellCheck={false} autoCapitalize="none" />
            <button type="button" className={t.ghost} disabled={busy || !removeText.trim()} data-testid={id('remove-these')}
              onClick={() => { onPaste('remove', removeText); setRemoveText(''); removeRef.current?.focus(); }}>
              Remove these from {label}
            </button>
          </div>
          <div role="status" aria-live="polite">{note && <PlanNote plan={note} list={list} t={t} />}</div>
        </div>
      )}
    </section>
  );
}

export function PayoutTrackerRecipientsSection({
  slug, audience = 'gifsy', tone = 'dark', onDirtyChange,
}: {
  /** Required for audience 'gifsy' (the console's :slug). Ignored for 'client' (the session's tenant). */
  slug?: string;
  audience?: Audience;
  tone?: Tone;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const t = THEMES[tone];
  const base = audience === 'client' ? '/api/admin/payout-tracker' : `/api/gifsy/clients/${encodeURIComponent(slug ?? '')}/payout-tracker`;

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [server, setServer] = useState<TrackerView | null>(null);
  const [to, setTo] = useState<string[]>([]);
  const [cc, setCc] = useState<string[]>([]);
  const [notes, setNotes] = useState<Record<ListName, AddPlan | RemovePlan | null>>({ to: null, cc: null });
  const [log, setLog] = useState<EditLog>(EMPTY_LOG);
  const [mode, setMode] = useState<'edit' | 'review'>('edit');
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false); // double-Confirm guard (a second click before the state re-render)
  const [saveError, setSaveError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [saved, setSaved] = useState<TrackerSaveResult | null>(null);
  const [reapplied, setReapplied] = useState<string | null>(null);

  const reviewHeadingRef = useRef<HTMLHeadingElement>(null);
  const reviewButtonRef = useRef<HTMLButtonElement>(null);
  const staleRef = useRef<HTMLDivElement>(null);
  const savedRef = useRef<HTMLDivElement>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);

  const hydrate = useCallback((v: TrackerView) => {
    setServer(v); setTo(v.recipients); setCc(v.cc);
    setNotes({ to: null, cc: null }); setLog(EMPTY_LOG); setMode('edit');
    setSaveError(null); setStale(false); setReapplied(null);
  }, []);

  const fetchView = useCallback(() => api.get<TrackerView>(base), [base]);

  const load = useCallback(async () => {
    setLoading(true); setLoadError(null); setSaved(null);
    const res = await fetchView();
    if (res.success) hydrate(res.data);
    else setLoadError(res.error);
    setLoading(false);
  }, [fetchView, hydrate]);

  useEffect(() => { void load(); }, [load]);

  const savedLists: Lists = useMemo(() => ({ to: server?.recipients ?? [], cc: server?.cc ?? [] }), [server]);
  const review = useMemo(() => buildReview(savedLists, { to, cc }), [savedLists, to, cc]);
  const dirty = review.changed;

  const onDirtyRef = useRef(onDirtyChange);
  useEffect(() => { onDirtyRef.current = onDirtyChange; }, [onDirtyChange]);
  useEffect(() => { onDirtyRef.current?.(dirty); }, [dirty]);
  useEffect(() => () => { onDirtyRef.current?.(false); }, []);

  useEffect(() => { if (mode === 'review') reviewHeadingRef.current?.focus(); }, [mode]);
  useEffect(() => { if (stale) staleRef.current?.focus(); }, [stale]);
  useEffect(() => { if (saved) savedRef.current?.focus(); }, [saved]);
  useEffect(() => { if (saveError) errorRef.current?.focus(); }, [saveError]);

  const paste = (list: ListName, kind: 'add' | 'remove', text: string) => {
    if (kind === 'add') {
      const plan = planAdd(text, list, to, cc);
      const next = applyAdd(plan, list, to, cc);
      setTo(next.to); setCc(next.cc);
      setNotes((x) => ({ ...x, [list]: plan }));
      setLog((l) => ({
        ...l,
        alreadyPresent: union(l.alreadyPresent, plan.alreadyPresent),
        alreadyInTo: union(l.alreadyInTo, plan.alreadyInTo),
        invalid: union(l.invalid, plan.invalid),
        repeated: union(l.repeated, plan.repeated),
        ignoredNames: union(l.ignoredNames, plan.ignoredNames),
      }));
    } else {
      const plan = planRemove(text, list, to, cc);
      const next = applyRemove(plan, list, to, cc);
      setTo(next.to); setCc(next.cc);
      setNotes((x) => ({ ...x, [list]: plan }));
      setLog((l) => ({
        ...l,
        notOnList: union(l.notOnList, plan.notOnList),
        invalid: union(l.invalid, plan.invalid),
        repeated: union(l.repeated, plan.repeated),
        ignoredNames: union(l.ignoredNames, plan.ignoredNames),
      }));
    }
    setSaved(null); setSaveError(null);
  };

  const removeOne = (list: ListName, email: string) => {
    if (list === 'to') setTo((l) => l.filter((a) => a !== email));
    else setCc((l) => l.filter((a) => a !== email));
    setSaved(null); setSaveError(null);
  };

  // While stale, "discard" must fetch the fresh lists — restoring the old snapshot would 409 again on the next save.
  const discard = () => {
    setSaved(null);
    if (stale) { void load(); return; }
    if (server) hydrate(server);
  };

  const reloadAndReapply = async () => {
    if (!server) return;
    setReloading(true);
    const res = await fetchView();
    setReloading(false);
    if (!res.success) { setSaveError(`Could not reload: ${res.error}`); return; }
    const fresh = res.data;
    const next = reapplyChanges(savedLists, { to, cc }, { to: fresh.recipients, cc: fresh.cc });
    setServer(fresh); setTo(next.to); setCc(next.cc);
    setStale(false); setSaveError(null);
    const r = buildReview({ to: fresh.recipients, cc: fresh.cc }, next);
    if (r.changed) {
      setReapplied('Reloaded the latest lists and re-applied your changes — check them below before saving.');
      setMode('review');
    } else {
      setReapplied('Reloaded the latest lists — your changes are already in them, so there is nothing to save.');
      setMode('edit');
    }
  };

  const save = async () => {
    if (!server?.version || savingRef.current) return;
    savingRef.current = true;
    setSaving(true); setSaveError(null); setStale(false);
    const res = await api.put<TrackerSaveResult>(`${base}/recipients`, { recipients: to, cc, expectedVersion: server.version });
    savingRef.current = false;
    setSaving(false);
    if (res.success) { hydrate(res.data); setSaved(res.data); return; }
    if (isIdentityChanged(res)) return; // identity refusal: the full-screen notice takes over (edits kept)
    if (res.status === 409) { setStale(true); return; }
    setSaveError(res.error);
  };

  // ── Render ────────────────────────────────────────────────────────────────────────────────────────────────
  const isClient = audience === 'client';
  const frame = (body: React.ReactNode) => (isClient ? (
    <section aria-labelledby="tracker-client-title" className="rounded-xl border border-gray-200 bg-white p-5 shadow-sm space-y-3" data-testid="tracker-client-card">
      <h2 id="tracker-client-title" className={`flex items-center gap-2 text-base font-semibold ${t.text}`}>
        <Mail className="h-4 w-4 text-[var(--brand-primary)]" aria-hidden />Daily payout-tracker email
      </h2>
      {body}
    </section>
  ) : <>{body}</>);

  if (loading) {
    if (isClient) return null; // the client portal shows nothing until it knows the client has a tracker
    return (
      <div className={`flex items-center gap-2 py-6 text-sm ${t.faint}`} role="status">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden />Loading the daily email settings…
      </div>
    );
  }
  if (loadError || !server) {
    return frame(
      <div role="alert" className={`flex flex-wrap items-center gap-3 py-2 text-xs ${t.errorText}`}>
        Could not load the daily email settings: {loadError ?? 'unknown error'}
        <button type="button" className={t.ghost} onClick={() => void load()}><RefreshCw className="h-3.5 w-3.5" aria-hidden />Retry</button>
      </div>,
    );
  }

  const summary = trackerSummary(server);

  if (!server.configured) {
    if (isClient) return null; // no tracker for this client (e.g. Deoleo) → nothing in the client portal
    return (
      <div className="space-y-2 pt-2" data-testid="tracker-not-set-up">
        <p className={`text-sm font-medium ${t.text}`} data-testid="tracker-summary">{summary}</p>
        <p className={`text-xs ${t.sub}`}>
          The daily email isn&apos;t set up for this client — ask the Gifsy tech team. Once they switch it on, the recipient lists can be edited here.
        </p>
      </div>
    );
  }

  const canEdit = server.canEdit;
  const busy = saving || reloading;
  const max = server.maxTotalRecipients;
  const draftInvalid = [...to, ...cc].filter((a) => !isValidTrackerEmail(a));
  const draftTotal = new Set([...to, ...cc]).size;
  const blockers: string[] = [];
  if (to.length === 0) blockers.push('Add at least one address to To.');
  if (draftInvalid.length) blockers.push(`Remove the ${plural(draftInvalid.length, 'address', 'addresses')} marked “not valid”.`);
  if (draftTotal > max) blockers.push(`To + CC has ${n(draftTotal)} addresses — at most ${n(max)} are allowed.`);
  const addedCount = review.added.to.length + review.added.cc.length;
  const removedCount = review.removed.to.length + review.removed.cc.length;
  const movedCount = review.movedToTo.length + review.movedToCc.length;
  const problems = server.problems && server.problems.length ? server.problems : server.parseError ? [server.parseError] : [];

  // Review notes from the CURRENT draft: only skips that still describe an address in the lists.
  const inDraft = new Set([...to, ...cc]);
  const notes2 = {
    alreadyPresent: log.alreadyPresent.filter((a) => inDraft.has(a)),
    alreadyInTo: log.alreadyInTo.filter((a) => to.includes(a)),
    repeated: log.repeated.filter((a) => inDraft.has(a)),
    notOnList: log.notOnList,
    invalid: log.invalid,
    ignoredNames: log.ignoredNames,
  };
  const scheduleNote = isClient
    ? <>Changes apply from the next scheduled send ({server.sendTimeIst} IST, {formatDays(server.days)}). Time, days and on/off are set by Gifsy — contact your Gifsy team to change them.</>
    : <>Changes apply from the next scheduled send ({server.sendTimeIst} IST, {formatDays(server.days)}). The send time, the days and turning the email on or off are set by the Gifsy tech team — ask them to change those.</>;

  const reviewList = (label: string, items: string[], tid: string, cls: string) => (
    <div data-testid={tid}>
      <p className={`text-xs font-medium ${cls}`}>{label} ({n(items.length)})</p>
      {items.length > 0 ? <AddressList items={items} t={t} testId={`${tid}-list`} /> : <p className={`text-[11px] ${t.faint}`}>None</p>}
    </div>
  );

  return frame(
    <div className="space-y-4 pt-2" data-testid="tracker-section">
      <div className="space-y-1">
        <p className={`text-sm font-medium ${t.text}`} data-testid="tracker-summary">{summary}</p>
        <p className={`text-xs ${t.muted}`}>
          {server.sendOnHolidays ? 'Also sends on holidays.' : 'Skips holidays.'}{' '}
          <span data-testid="tracker-last-change">
            {server.lastChange ? `Recipients last changed by ${server.lastChange.byName} on ${fmtWhen(server.lastChange.at)}.` : 'Recipients not changed from this screen yet.'}
          </span>
        </p>
      </div>
      <div className={`rounded-lg border px-3 py-2 text-xs ${t.info}`} data-testid="tracker-info">{scheduleNote}</div>
      {problems.length > 0 && (
        <div role="alert" className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-xs ${t.bad}`} data-testid="tracker-parse-error">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" aria-hidden />
          <div>
            <p>The saved setting has a problem, so the email will not go until it is fixed:</p>
            <ul className="list-disc pl-5">{problems.map((p) => <li key={p}>{p}</li>)}</ul>
          </div>
        </div>
      )}
      {!canEdit && (
        <p className={`text-xs ${t.muted}`} data-testid="tracker-read-only">
          You can view these lists but can&apos;t change them — only a Gifsy Admin or the client&apos;s own admin can.
        </p>
      )}

      {stale && (
        <div ref={staleRef} tabIndex={-1} role="alert" className={`space-y-2 rounded-lg border px-3 py-2 text-xs focus:outline-none ${t.warn}`} data-testid="tracker-stale">
          <p>Someone changed this list — reload. You can load the latest lists and re-apply your changes on top, or just reload (your unsaved edits are then lost).</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={t.primary} onClick={() => void reloadAndReapply()} disabled={busy} data-testid="tracker-reapply">
              {reloading ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : <RefreshCw className="h-3.5 w-3.5" aria-hidden />}Reload and re-apply my changes
            </button>
            <button type="button" className={t.ghost} onClick={() => void load()} disabled={busy} data-testid="tracker-reload">Reload (discard my changes)</button>
          </div>
        </div>
      )}
      {reapplied && <p role="status" className={`text-xs ${t.sub}`} data-testid="tracker-reapplied">{reapplied}</p>}
      {saved && (
        <div ref={savedRef} tabIndex={-1} role="status" className={`space-y-1 rounded-lg border px-3 py-2 text-xs focus:outline-none ${t.good}`} data-testid="tracker-saved">
          <p className="flex items-center gap-1.5">
            <CheckCircle className="h-3.5 w-3.5" aria-hidden />
            {saved.changed
              ? `Saved — ${plural(saved.added.to.length + saved.added.cc.length, 'address', 'addresses')} added, ${plural(saved.removed.to.length + saved.removed.cc.length, 'address', 'addresses')} removed. Changes apply from the next scheduled send.`
              : 'Nothing to save — the lists were already exactly this.'}
          </p>
          {saved.duplicatesRemoved.length > 0 && <p>Duplicates merged: {saved.duplicatesRemoved.join(', ')}</p>}
          {saved.ccAlsoInTo.length > 0 && <p>Removed from CC because they are in To: {saved.ccAlsoInTo.join(', ')}</p>}
        </div>
      )}

      {mode === 'edit' ? (
        <>
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
            {(['to', 'cc'] as const).map((l) => (
              <RecipientListEditor key={l} list={l} items={l === 'to' ? to : cc} canEdit={canEdit} busy={busy} t={t}
                onRemoveOne={(e) => removeOne(l, e)} onPaste={(k, text) => paste(l, k, text)} note={notes[l]} />
            ))}
          </div>
          {canEdit && (
            <div className="flex flex-wrap items-center gap-2">
              <button ref={reviewButtonRef} type="button" className={t.primary} disabled={!dirty || busy || stale}
                onClick={() => { setSaved(null); setReapplied(null); setMode('review'); }} data-testid="tracker-review">
                Review changes…
              </button>
              {(dirty || stale) && (
                <button type="button" className={t.ghost} onClick={discard} disabled={busy} data-testid="tracker-discard">Discard changes</button>
              )}
              <span className={`text-xs ${t.faint}`} aria-live="polite" data-testid="tracker-status">
                {dirty ? `Unsaved: ${n(addedCount)} to add, ${n(removedCount)} to remove${movedCount ? `, ${n(movedCount)} to move` : ''} · ` : 'No unsaved changes · '}
                {n(draftTotal)} of {n(max)} max recipients{dirty ? ' after saving' : ''}
              </span>
            </div>
          )}
        </>
      ) : (
        <div className={`space-y-3 p-3 ${t.panelStrong}`} data-testid="tracker-review-panel">
          <h4 ref={reviewHeadingRef} tabIndex={-1} className={`text-sm font-semibold focus:outline-none ${t.text}`}>Review before saving</h4>
          <p className={`text-xs ${t.sub}`} data-testid="tracker-review-totals">
            {dirty
              ? <>{plural(addedCount, 'address', 'addresses')} will be ADDED, {plural(removedCount, 'address', 'addresses')} REMOVED{movedCount ? <> and {plural(movedCount, 'address', 'addresses')} MOVED between To and CC</> : null}. After saving: {plural(to.length, 'To address', 'To addresses')}, {plural(cc.length, 'CC address', 'CC addresses')} ({n(draftTotal)} of {n(max)} max).</>
              : 'No changes — the lists are the same as the saved ones.'}
          </p>
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {(['to', 'cc'] as const).map((l) => (
              <div key={l} className="min-w-0 space-y-2">
                {reviewList(`Will be added to ${LIST_LABEL[l]}`, review.added[l], `tracker-review-added-${l}`, t.green)}
                {reviewList(`Will be removed from ${LIST_LABEL[l]}`, review.removed[l], `tracker-review-removed-${l}`, t.red)}
              </div>
            ))}
          </div>
          {review.movedToTo.length > 0 && reviewList('Will move from CC to To', review.movedToTo, 'tracker-review-moved-to', t.sub)}
          {review.movedToCc.length > 0 && reviewList('Will move from To to CC', review.movedToCc, 'tracker-review-moved-cc', t.sub)}
          {notes2.alreadyPresent.length > 0 && (
            <div className={`text-xs ${t.sub}`} data-testid="tracker-review-skipped">{n(notes2.alreadyPresent.length)} already on the list — skipped:
              <AddressList items={notes2.alreadyPresent} t={t} testId="tracker-review-skipped-list" /></div>
          )}
          {notes2.alreadyInTo.length > 0 && (
            <div className={`text-xs ${t.sub}`}>{n(notes2.alreadyInTo.length)} pasted into CC were already in To — skipped:
              <AddressList items={notes2.alreadyInTo} t={t} testId="tracker-review-in-to-list" /></div>
          )}
          {notes2.repeated.length > 0 && (
            <div className={`text-xs ${t.sub}`}>{n(notes2.repeated.length)} appeared more than once in a paste — counted once:
              <AddressList items={notes2.repeated} t={t} testId="tracker-review-repeated-list" /></div>
          )}
          {notes2.notOnList.length > 0 && (
            <div className={`text-xs ${t.amber}`} data-testid="tracker-review-not-on-list">{n(notes2.notOnList.length)} asked to be removed but not on that list — nothing removed:
              <AddressList items={notes2.notOnList} t={t} testId="tracker-review-not-on-list-list" /></div>
          )}
          {notes2.invalid.length > 0 && (
            <div className={`text-xs ${t.amber}`} data-testid="tracker-review-invalid">
              {plural(notes2.invalid.length, 'pasted entry was', 'pasted entries were')} not a valid email address and will NOT be saved:
              <AddressList items={notes2.invalid} t={t} testId="tracker-review-invalid-list" />
            </div>
          )}
          {notes2.ignoredNames.length > 0 && (
            <div className={`text-xs ${t.muted}`} data-testid="tracker-review-names">Ignored as names (no email address next to them):
              <AddressList items={notes2.ignoredNames} t={t} testId="tracker-review-names-list" /></div>
          )}
          {blockers.length > 0 && (
            <div role="alert" className={`space-y-0.5 text-xs ${t.red}`} data-testid="tracker-review-blockers">
              <p className="font-medium">This can&apos;t be saved yet:</p>
              <ul className="list-disc pl-5">{blockers.map((b) => <li key={b}>{b}</li>)}</ul>
            </div>
          )}
          <p className={`text-xs ${t.muted}`}>Changes apply from the next scheduled send ({server.sendTimeIst} IST).</p>
          {saveError && <p ref={errorRef} tabIndex={-1} role="alert" className={`text-xs focus:outline-none ${t.errorText}`} data-testid="tracker-save-error">{saveError}</p>}
          <div className="flex flex-wrap gap-2">
            <button type="button" className={t.primary} onClick={() => void save()} disabled={busy || !dirty || blockers.length > 0 || stale} data-testid="tracker-confirm">
              {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : <CheckCircle className="h-3.5 w-3.5" aria-hidden />}
              {saving ? 'Saving…' : 'Confirm and save'}
            </button>
            <button type="button" className={t.ghost} disabled={busy}
              onClick={() => { setMode('edit'); setSaveError(null); requestAnimationFrame(() => reviewButtonRef.current?.focus()); }}
              data-testid="tracker-back">
              Back to editing
            </button>
          </div>
        </div>
      )}
    </div>,
  );
}
