'use client';

/* ─── Gifsy console → client page → "Daily payout-tracker email" ─────────────────────────────────────────────────
   The To / CC lists of the client's daily payout-tracker email (ProgramSetting 'payoutTracker').
   API: GET /api/gifsy/clients/:slug/payout-tracker · PUT …/payout-tracker/recipients
        { recipients, cc, expectedUpdatedAt } (409 = someone saved since this was loaded).
   Only the two lists are editable here; on/off, send time and days are shown read-only (set by the Gifsy tech
   team). No row ⇒ "Not set up" (this screen never creates one). Edits are staged; Save opens a REVIEW (added /
   removed / skipped / invalid, all listed) and only "Confirm and save" writes. Write controls show only when the API
   says canEdit (tenancy:write; staff also need a tenant grant — server-enforced either way).
──────────────────────────────────────────────────────────────────────────────────────────────────────────────── */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle, Loader2, RefreshCw, Search, X } from 'lucide-react';
import { api } from '@/lib/api-client';
import {
  applyPlan, diffLists, formatDays, isValidTrackerEmail, LIST_LABEL, plural, planAdd, trackerSummary,
  type AddPlan, type ListName, type TrackerSaveResult, type TrackerView,
} from '@/lib/payout-tracker-recipients';

export const UNSAVED_TRACKER_MESSAGE = 'You have unsaved changes to the daily payout-tracker email recipients. Leave without saving?';

const INPUT_CLS =
  'w-full bg-white/5 border border-white/10 rounded-lg px-3 py-2 text-sm text-white placeholder:text-white/30 focus:outline-none focus:border-white/40 focus:ring-2 focus:ring-white/10 disabled:opacity-50';
const BTN_PRIMARY =
  'inline-flex items-center justify-center gap-1.5 px-3 py-2 bg-[var(--brand-primary)] text-white text-xs font-medium rounded-lg hover:opacity-90 transition-opacity disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-white/40';
const BTN_GHOST =
  'inline-flex items-center justify-center gap-1.5 px-3 py-2 bg-white/5 border border-white/10 text-white/70 text-xs font-medium rounded-lg hover:text-white transition-colors disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-white/40';

const fmtWhen = (iso: string) =>
  new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

/** Everything skipped / not added while editing — carried into the review so nothing disappears silently. */
interface EditLog {
  alreadyPresent: string[];
  alreadyInTo: string[];
  movedFromCc: string[];
  invalid: string[];
  repeated: string[];
}
const EMPTY_LOG: EditLog = { alreadyPresent: [], alreadyInTo: [], movedFromCc: [], invalid: [], repeated: [] };
const union = (a: string[], b: string[]) => [...a, ...b.filter((x) => !a.includes(x))];

function AddressList({ items, max = 0, testId }: { items: string[]; max?: number; testId: string }) {
  const shown = max > 0 ? items.slice(0, max) : items;
  return (
    <ul data-testid={testId} className="mt-1 max-h-40 overflow-auto rounded border border-white/10 bg-black/10 px-2 py-1 text-xs font-mono text-white/80 break-all">
      {shown.map((a) => <li key={a}>{a}</li>)}
      {items.length > shown.length && <li className="text-white/40 font-sans">…and {items.length - shown.length} more</li>}
    </ul>
  );
}

function AddNote({ plan, list }: { plan: AddPlan; list: ListName }) {
  const parts: string[] = [];
  parts.push(plan.toAdd.length ? `Added ${plural(plan.toAdd.length, 'address', 'addresses')} to ${LIST_LABEL[list]} (not saved yet).` : 'Nothing new to add.');
  if (plan.alreadyPresent.length) parts.push(`${plan.alreadyPresent.length.toLocaleString('en-IN')} already on the list — skipped.`);
  if (plan.alreadyInTo.length) parts.push(`${plan.alreadyInTo.length.toLocaleString('en-IN')} already in To — skipped (an address can be in only one list).`);
  if (plan.movedFromCc.length) parts.push(`${plan.movedFromCc.length.toLocaleString('en-IN')} moved from CC to To.`);
  if (plan.repeated.length) parts.push(`${plan.repeated.length.toLocaleString('en-IN')} appeared more than once in the paste — added once.`);
  return (
    <div className="space-y-1 text-xs" data-testid={`tracker-add-note-${list}`}>
      <p className="text-white/70">{parts.join(' ')}</p>
      {plan.invalid.length > 0 && (
        <div className="text-amber-300" data-testid={`tracker-add-invalid-${list}`}>
          {plural(plan.invalid.length, 'entry', 'entries')} not added — not a valid email address:
          <AddressList items={plan.invalid} testId={`tracker-add-invalid-list-${list}`} />
        </div>
      )}
    </div>
  );
}

function RecipientListEditor({
  list, items, canEdit, busy, onRemove, onAdd, note,
}: {
  list: ListName;
  items: string[];
  canEdit: boolean;
  busy: boolean;
  onRemove: (email: string) => void;
  onAdd: (text: string) => void;
  note: AddPlan | null;
}) {
  const label = LIST_LABEL[list];
  const [query, setQuery] = useState('');
  const [paste, setPaste] = useState('');
  const listRef = useRef<HTMLUListElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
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

  const ids = { search: `tracker-${list}-search`, paste: `tracker-${list}-paste`, count: `tracker-${list}-count` };

  return (
    <section aria-labelledby={`tracker-${list}-heading`} className="space-y-2 rounded-lg border border-white/10 bg-white/[0.02] p-3 min-w-0">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h4 id={`tracker-${list}-heading`} className="text-sm font-semibold text-white">{label}</h4>
        <span id={ids.count} className="text-xs text-white/50" data-testid={`tracker-${list}-count`}>
          {plural(items.length, 'address', 'addresses')}
        </span>
      </div>

      <div className="relative">
        <label htmlFor={ids.search} className="sr-only">Search {label} addresses</label>
        <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-white/30" aria-hidden />
        <input
          ref={searchRef}
          id={ids.search}
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={`Search ${label}`}
          className={`${INPUT_CLS} pl-8`}
          autoComplete="off"
        />
      </div>
      {q && (
        <p className="text-[11px] text-white/40" aria-live="polite" data-testid={`tracker-${list}-search-count`}>
          {filtered.length.toLocaleString('en-IN')} of {items.length.toLocaleString('en-IN')} match “{query.trim()}”
        </p>
      )}

      {items.length === 0 ? (
        <p className="rounded border border-dashed border-white/10 px-3 py-4 text-center text-xs text-white/40" data-testid={`tracker-${list}-empty`}>
          {list === 'to' ? 'No To addresses — at least one is needed for the email to go.' : 'No CC addresses.'}
        </p>
      ) : (
        <ul
          ref={listRef}
          aria-label={`${label} addresses`}
          className="max-h-64 overflow-auto divide-y divide-white/5 rounded border border-white/10"
          data-testid={`tracker-${list}-list`}
        >
          {filtered.map((a, i) => {
            const bad = !isValidTrackerEmail(a);
            return (
              <li key={a} className="flex items-center justify-between gap-2 px-2 py-1.5">
                <span className={`min-w-0 break-all font-mono text-xs ${bad ? 'text-red-300' : 'text-white/80'}`}>
                  {a}
                  {bad && <span className="ml-2 font-sans text-[10px] uppercase tracking-wide text-red-300">not valid</span>}
                </span>
                {canEdit && (
                  <button
                    type="button"
                    data-remove
                    disabled={busy}
                    aria-label={`Remove ${a} from ${label}`}
                    onClick={() => { focusAfter.current = i; onRemove(a); }}
                    className="flex-shrink-0 rounded p-1.5 text-white/40 hover:bg-white/10 hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-white/40 disabled:opacity-50"
                  >
                    <X className="h-3.5 w-3.5" aria-hidden />
                  </button>
                )}
              </li>
            );
          })}
          {filtered.length === 0 && <li className="px-2 py-3 text-center text-xs text-white/40">No address matches.</li>}
        </ul>
      )}

      {canEdit && (
        <div className="space-y-1.5 pt-1">
          <label htmlFor={ids.paste} className="block text-xs text-white/50">Add to {label} — paste or type addresses</label>
          <textarea
            id={ids.paste}
            rows={3}
            value={paste}
            disabled={busy}
            onChange={(e) => setPaste(e.target.value)}
            placeholder={'Isha Arora <isha.arora@example.com>; Ravi <ravi@example.com>\nor one per line, or separated by commas'}
            aria-describedby={`tracker-${list}-paste-help`}
            className={`${INPUT_CLS} font-mono text-xs`}
            spellCheck={false}
            autoCapitalize="none"
          />
          <p id={`tracker-${list}-paste-help`} className="text-[11px] text-white/40">
            Outlook format (Name &lt;email&gt;; …), commas, semicolons or one per line all work. Every address is picked out; anything that is not an address is listed, not added.
          </p>
          <button
            type="button"
            className={BTN_GHOST}
            disabled={busy || !paste.trim()}
            onClick={() => { onAdd(paste); setPaste(''); }}
            data-testid={`tracker-${list}-add`}
          >
            Add to {label}
          </button>
          <div role="status" aria-live="polite">{note && <AddNote plan={note} list={list} />}</div>
        </div>
      )}
    </section>
  );
}

export function PayoutTrackerRecipientsSection({ slug, onDirtyChange }: { slug: string; onDirtyChange?: (dirty: boolean) => void }) {
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [server, setServer] = useState<TrackerView | null>(null);
  const [to, setTo] = useState<string[]>([]);
  const [cc, setCc] = useState<string[]>([]);
  const [notes, setNotes] = useState<Record<ListName, AddPlan | null>>({ to: null, cc: null });
  const [log, setLog] = useState<EditLog>(EMPTY_LOG);
  const [mode, setMode] = useState<'edit' | 'review'>('edit');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [saved, setSaved] = useState<TrackerSaveResult | null>(null);

  const reviewHeadingRef = useRef<HTMLHeadingElement>(null);
  const reviewButtonRef = useRef<HTMLButtonElement>(null);
  const staleRef = useRef<HTMLDivElement>(null);
  const savedRef = useRef<HTMLDivElement>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);

  const hydrate = useCallback((v: TrackerView) => {
    setServer(v); setTo(v.recipients); setCc(v.cc);
    setNotes({ to: null, cc: null }); setLog(EMPTY_LOG); setMode('edit');
    setSaveError(null); setStale(false);
  }, []);

  const load = useCallback(async () => {
    setLoading(true); setLoadError(null); setSaved(null);
    const res = await api.get<TrackerView>(`/api/gifsy/clients/${encodeURIComponent(slug)}/payout-tracker`);
    if (res.success) hydrate(res.data);
    else setLoadError(res.error);
    setLoading(false);
  }, [slug, hydrate]);

  useEffect(() => { void load(); }, [load]);

  const diff = useMemo(
    () => diffLists({ to: server?.recipients ?? [], cc: server?.cc ?? [] }, { to, cc }),
    [server, to, cc],
  );
  const dirty = diff.changed;

  const onDirtyRef = useRef(onDirtyChange);
  useEffect(() => { onDirtyRef.current = onDirtyChange; }, [onDirtyChange]);
  useEffect(() => { onDirtyRef.current?.(dirty); }, [dirty]);
  useEffect(() => () => { onDirtyRef.current?.(false); }, []);

  useEffect(() => { if (mode === 'review') reviewHeadingRef.current?.focus(); }, [mode]);
  useEffect(() => { if (stale) staleRef.current?.focus(); }, [stale]);
  useEffect(() => { if (saved) savedRef.current?.focus(); }, [saved]);
  useEffect(() => { if (saveError) errorRef.current?.focus(); }, [saveError]);

  const add = (list: ListName, text: string) => {
    const plan = planAdd(text, list, to, cc);
    const next = applyPlan(plan, list, to, cc);
    setTo(next.to); setCc(next.cc);
    setNotes((n) => ({ ...n, [list]: plan }));
    setLog((l) => ({
      alreadyPresent: union(l.alreadyPresent, plan.alreadyPresent),
      alreadyInTo: union(l.alreadyInTo, plan.alreadyInTo),
      movedFromCc: union(l.movedFromCc, plan.movedFromCc),
      invalid: union(l.invalid, plan.invalid),
      repeated: union(l.repeated, plan.repeated),
    }));
    setSaved(null); setSaveError(null);
  };

  const remove = (list: ListName, email: string) => {
    if (list === 'to') setTo((l) => l.filter((a) => a !== email));
    else setCc((l) => l.filter((a) => a !== email));
    setSaved(null); setSaveError(null);
  };

  const discard = () => { if (server) hydrate(server); setSaved(null); };

  const save = async () => {
    if (!server?.updatedAt) return;
    setSaving(true); setSaveError(null); setStale(false);
    const res = await api.put<TrackerSaveResult>(
      `/api/gifsy/clients/${encodeURIComponent(slug)}/payout-tracker/recipients`,
      { recipients: to, cc, expectedUpdatedAt: server.updatedAt },
    );
    setSaving(false);
    if (res.success) {
      hydrate(res.data);
      setSaved(res.data);
      return;
    }
    if (res.status === 409) { setStale(true); return; }
    setSaveError(res.error);
  };

  // ── Render ────────────────────────────────────────────────────────────────────────────────────────────────
  if (loading) {
    return (
      <div className="flex items-center gap-2 py-6 text-sm text-white/40" role="status">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden />Loading the daily email settings…
      </div>
    );
  }
  if (loadError || !server) {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-3 py-4 text-xs text-red-400">
        Could not load the daily email settings: {loadError ?? 'unknown error'}
        <button type="button" className={BTN_GHOST} onClick={() => void load()}><RefreshCw className="h-3.5 w-3.5" aria-hidden />Retry</button>
      </div>
    );
  }

  const summary = trackerSummary(server);

  if (!server.configured) {
    return (
      <div className="space-y-2 pt-2" data-testid="tracker-not-set-up">
        <p className="text-sm font-medium text-white" data-testid="tracker-summary">{summary}</p>
        <p className="text-xs text-white/60">
          The daily email isn&apos;t set up for this client — ask the Gifsy tech team. Once they switch it on, the recipient lists can be edited here.
        </p>
      </div>
    );
  }

  const canEdit = server.canEdit;
  const busy = saving;
  const draftInvalid = [...to, ...cc].filter((a) => !isValidTrackerEmail(a));
  const draftTotal = new Set([...to, ...cc]).size;
  const blockers: string[] = [];
  if (to.length === 0) blockers.push('Add at least one address to To.');
  if (draftInvalid.length) blockers.push(`Remove the ${plural(draftInvalid.length, 'address', 'addresses')} marked “not valid”.`);
  if (draftTotal > server.maxTotalRecipients) {
    blockers.push(`To + CC has ${draftTotal.toLocaleString('en-IN')} addresses — at most ${server.maxTotalRecipients.toLocaleString('en-IN')} are allowed.`);
  }
  const addedCount = diff.added.to.length + diff.added.cc.length;
  const removedCount = diff.removed.to.length + diff.removed.cc.length;

  return (
    <div className="space-y-4 pt-2" data-testid="tracker-section">
      {/* Header + read-only schedule */}
      <div className="space-y-1">
        <p className="text-sm font-medium text-white" data-testid="tracker-summary">{summary}</p>
        <p className="text-xs text-white/50">
          {server.sendOnHolidays ? 'Also sends on holidays.' : 'Skips holidays.'}{' '}
          {server.lastChange
            ? <span data-testid="tracker-last-change">Recipients last changed by {server.lastChange.byName} on {fmtWhen(server.lastChange.at)}.</span>
            : <span data-testid="tracker-last-change">Recipients not changed from this screen yet.</span>}
        </p>
      </div>
      <div className="rounded-lg border border-blue-500/20 bg-blue-500/10 px-3 py-2 text-xs text-blue-200" data-testid="tracker-info">
        Changes apply from the next scheduled send ({server.sendTimeIst} IST, {formatDays(server.days)}). The send time, the days and turning the email on or off are set by the Gifsy tech team — ask them to change those.
      </div>
      {server.parseError && (
        <div role="alert" className="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-200" data-testid="tracker-parse-error">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" aria-hidden />
          <span>The saved setting has a problem, so the email will not go until it is fixed: {server.parseError}</span>
        </div>
      )}
      {!canEdit && (
        <p className="text-xs text-white/50" data-testid="tracker-read-only">
          You can view these lists but not change them (needs the tenancy write permission).
        </p>
      )}

      {stale && (
        <div ref={staleRef} tabIndex={-1} role="alert" className="flex flex-wrap items-center gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-200 focus:outline-none" data-testid="tracker-stale">
          <span>Someone changed this list — reload. Your unsaved edits will be lost; copy anything you need first.</span>
          <button type="button" className={BTN_GHOST} onClick={() => void load()} data-testid="tracker-reload">
            <RefreshCw className="h-3.5 w-3.5" aria-hidden />Reload
          </button>
        </div>
      )}
      {saved && (
        <div ref={savedRef} tabIndex={-1} role="status" className="space-y-1 rounded-lg border border-green-500/30 bg-green-500/10 px-3 py-2 text-xs text-green-200 focus:outline-none" data-testid="tracker-saved">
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
            <RecipientListEditor list="to" items={to} canEdit={canEdit} busy={busy}
              onRemove={(e) => remove('to', e)} onAdd={(t) => add('to', t)} note={notes.to} />
            <RecipientListEditor list="cc" items={cc} canEdit={canEdit} busy={busy}
              onRemove={(e) => remove('cc', e)} onAdd={(t) => add('cc', t)} note={notes.cc} />
          </div>
          {canEdit && (
            <div className="flex flex-wrap items-center gap-2">
              <button
                ref={reviewButtonRef}
                type="button"
                className={BTN_PRIMARY}
                disabled={!dirty || busy || stale}
                onClick={() => { setSaved(null); setMode('review'); }}
                data-testid="tracker-review"
              >
                Review changes…
              </button>
              {dirty && (
                <button type="button" className={BTN_GHOST} onClick={discard} disabled={busy} data-testid="tracker-discard">
                  Discard changes
                </button>
              )}
              <span className="text-xs text-white/40" aria-live="polite">
                {dirty ? `Unsaved: ${addedCount} to add, ${removedCount} to remove · ${plural(draftTotal, 'recipient')} after saving` : 'No unsaved changes'}
              </span>
            </div>
          )}
        </>
      ) : (
        <div className="space-y-3 rounded-lg border border-white/15 bg-white/[0.03] p-3" data-testid="tracker-review-panel">
          <h4 ref={reviewHeadingRef} tabIndex={-1} className="text-sm font-semibold text-white focus:outline-none">
            Review before saving
          </h4>
          <p className="text-xs text-white/70" data-testid="tracker-review-totals">
            {plural(addedCount, 'address', 'addresses')} will be ADDED and {plural(removedCount, 'address', 'addresses')} REMOVED.
            {' '}After saving: {plural(to.length, 'To address', 'To addresses')}, {plural(cc.length, 'CC address', 'CC addresses')}.
          </p>
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {(['to', 'cc'] as const).map((l) => (
              <div key={l} className="space-y-2 min-w-0">
                <div data-testid={`tracker-review-added-${l}`}>
                  <p className="text-xs font-medium text-green-300">Added to {LIST_LABEL[l]} ({diff.added[l].length})</p>
                  {diff.added[l].length > 0 ? <AddressList items={diff.added[l]} testId={`tracker-review-added-list-${l}`} /> : <p className="text-[11px] text-white/40">None</p>}
                </div>
                <div data-testid={`tracker-review-removed-${l}`}>
                  <p className="text-xs font-medium text-red-300">Removed from {LIST_LABEL[l]} ({diff.removed[l].length})</p>
                  {diff.removed[l].length > 0 ? <AddressList items={diff.removed[l]} testId={`tracker-review-removed-list-${l}`} /> : <p className="text-[11px] text-white/40">None</p>}
                </div>
              </div>
            ))}
          </div>
          {(log.alreadyPresent.length > 0 || log.alreadyInTo.length > 0 || log.movedFromCc.length > 0 || log.repeated.length > 0) && (
            <ul className="list-disc space-y-0.5 pl-5 text-xs text-white/60" data-testid="tracker-review-skipped">
              {log.alreadyPresent.length > 0 && <li>{log.alreadyPresent.length.toLocaleString('en-IN')} already on the list — skipped.</li>}
              {log.alreadyInTo.length > 0 && <li>{log.alreadyInTo.length.toLocaleString('en-IN')} pasted into CC were already in To — skipped: {log.alreadyInTo.join(', ')}</li>}
              {log.movedFromCc.length > 0 && <li>{log.movedFromCc.length.toLocaleString('en-IN')} moved from CC to To: {log.movedFromCc.join(', ')}</li>}
              {log.repeated.length > 0 && <li>{log.repeated.length.toLocaleString('en-IN')} appeared more than once in a paste — added once.</li>}
            </ul>
          )}
          {log.invalid.length > 0 && (
            <div className="text-xs text-amber-300" data-testid="tracker-review-invalid">
              {plural(log.invalid.length, 'pasted entry was', 'pasted entries were')} not a valid email address and will NOT be saved:
              <AddressList items={log.invalid} testId="tracker-review-invalid-list" />
            </div>
          )}
          {blockers.length > 0 && (
            <div role="alert" className="space-y-0.5 text-xs text-red-300" data-testid="tracker-review-blockers">
              <p className="font-medium">This can&apos;t be saved yet:</p>
              <ul className="list-disc pl-5">{blockers.map((b) => <li key={b}>{b}</li>)}</ul>
            </div>
          )}
          <p className="text-xs text-white/50">Changes apply from the next scheduled send ({server.sendTimeIst} IST).</p>
          {saveError && <p ref={errorRef} tabIndex={-1} role="alert" className="text-xs text-red-400 focus:outline-none" data-testid="tracker-save-error">{saveError}</p>}
          <div className="flex flex-wrap gap-2">
            <button type="button" className={BTN_PRIMARY} onClick={() => void save()} disabled={busy || blockers.length > 0 || stale} data-testid="tracker-confirm">
              {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : <CheckCircle className="h-3.5 w-3.5" aria-hidden />}
              {saving ? 'Saving…' : 'Confirm and save'}
            </button>
            <button
              type="button"
              className={BTN_GHOST}
              disabled={busy}
              onClick={() => { setMode('edit'); setSaveError(null); requestAnimationFrame(() => reviewButtonRef.current?.focus()); }}
              data-testid="tracker-back"
            >
              Back to editing
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
