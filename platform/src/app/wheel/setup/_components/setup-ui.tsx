'use client';

/** Shared pieces of the wheel setup screens: fields, save results, confirmations and the "unsaved changes" warning. */
import React, { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Modal } from '@/components/ui/modal';
import { useUnsavedChangesGuard } from '@/lib/use-unsaved-changes-guard';
import { cn } from '@/lib/utils';
import type { Draft, RecordStore } from '../_lib/hooks';
import type { Failure, Result } from '../_lib/setup-api';

/* ── Leaving with unsaved changes ── */

type Leaving = 'unsaved' | 'saving';
const UnsavedContext = createContext<(id: string, why: Leaving | null) => void>(() => {});
const LEAVE_TEXT: Record<Leaving, string> = {
  unsaved: 'You have changes that are not saved. Leave this page and lose them?',
  saving: 'This is still being saved. If you leave now, the saving goes on, but you do not see here if it worked. Leave this page?',
};

/** One warning for the whole screen, however many forms on it have unsaved changes. */
export function UnsavedGuard({ children }: { children: React.ReactNode }) {
  const [ids, setIds] = useState<ReadonlyMap<string, Leaving>>(new Map());
  const report = useCallback((id: string, why: Leaving | null) => {
    setIds((old) => {
      if ((old.get(id) ?? null) === why) return old;
      const next = new Map(old);
      if (why) next.set(id, why);
      else next.delete(id);
      return next;
    });
  }, []);
  // While it saves, what was typed is on its way: it would not simply be lost.
  useUnsavedChangesGuard(ids.size > 0, LEAVE_TEXT[[...ids.values()].includes('saving') ? 'saving' : 'unsaved']);
  return <UnsavedContext.Provider value={report}>{children}</UnsavedContext.Provider>;
}

function useLeaving(why: Leaving | null): void {
  const report = useContext(UnsavedContext);
  const id = useId();
  useEffect(() => {
    report(id, why);
    return () => report(id, null);
  }, [report, id, why]);
}
export const useUnsaved = (dirty: boolean): void => useLeaving(dirty ? 'unsaved' : null);
/** Asks before leaving while something is being saved, because its outcome would not be seen. */
export const useSaving = (saving: boolean): void => useLeaving(saving ? 'saving' : null);

/* ── Messages ── */

/** Counts the actions on a setup page. A message belongs to the action it answers, and is gone when the next one starts. */
const ActionContext = createContext<{ current: number; latest: () => number; begin: () => void }>({ current: 0, latest: () => 0, begin: () => {} });

export function MessageScope({ children }: { children: React.ReactNode }) {
  const [current, setCurrent] = useState(0);
  const last = useRef(0);
  const latest = useCallback(() => last.current, []);
  const begin = useCallback(() => setCurrent(++last.current), []);
  const value = useMemo(() => ({ current, latest, begin }), [current, latest, begin]);
  return <ActionContext.Provider value={value}>{children}</ActionContext.Provider>;
}

/** Call it when a person starts something, also when their input is then found wrong: every older message on the page goes. */
export const useNewAction = () => useContext(ActionContext).begin;

/** A message that goes when the next action starts; `keep` holds it for as long as it is still true. */
export function useMessage<M>(keep = false): [M | null, (message: M | null) => void] {
  const { current, latest } = useContext(ActionContext);
  const [m, setM] = useState<{ message: M; action: number } | null>(null);
  return [m && (keep || m.action === current) ? m.message : null, (message) => setM(message === null ? null : { message, action: latest() })];
}

/* ── Layout ── */

/**
 * A table that becomes one block per row on a phone, so nothing lies outside the screen. The roles are written out because
 * `display: block` takes the table's own away; `data-label` on a cell replaces its column heading.
 */
export const STACK = {
  table: { role: 'table', className: 'block w-full text-sm md:table' },
  head: { role: 'rowgroup', className: 'hidden md:table-header-group' },
  body: { role: 'rowgroup', className: 'block md:table-row-group' },
  row: { role: 'row', className: 'block border-b border-gray-100 py-2 align-top last:border-0 md:table-row md:py-0' },
};
export const STACK_CELL =
  'block break-words px-3 py-1 text-left md:table-cell md:py-3 data-[label]:before:mr-2 before:text-xs before:font-medium before:text-gray-600 before:content-[attr(data-label)] md:before:hidden';

export function focusSection(id: string): void {
  const el = id ? document.getElementById(id) : null;
  if (!el) return;
  el.scrollIntoView({ block: 'start' });
  el.focus({ preventScroll: true });
}

/** Moves the view and the keyboard to `ref`, once everything on screen has settled: a closing dialog first gives the focus back. */
export function useBringTo<E extends HTMLElement>() {
  const ref = useRef<E>(null);
  const [asked, setAsked] = useState(0);
  useEffect(() => {
    if (!asked) return;
    const show = () => ref.current?.scrollIntoView({ block: 'nearest' });
    const timer = setTimeout(() => {
      show();
      ref.current?.focus({ preventScroll: true });
      // A dialog that closes and changes the height of the page makes the browser move the page once more, after this.
      window.addEventListener('scroll', show);
    }, 0);
    const stop = () => window.removeEventListener('scroll', show);
    const settled = setTimeout(stop, 500);
    // Whoever scrolls by hand is never pulled back.
    const byHand = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
    byHand.forEach((type) => window.addEventListener(type, stop, { passive: true }));
    return () => {
      clearTimeout(timer);
      clearTimeout(settled);
      stop();
      byHand.forEach((type) => window.removeEventListener(type, stop));
    };
  }, [asked]);
  const bring = useCallback(() => setAsked((n) => n + 1), []);
  return { ref, bring };
}

export function Section({ id, title, intro, children, level = 2 }: { id?: string; title: string; intro?: React.ReactNode; children: React.ReactNode; level?: 2 | 3 }) {
  const headingId = useId();
  const H = `h${level}` as 'h2' | 'h3';
  return (
    <Card id={id} role="region" aria-labelledby={headingId} tabIndex={id ? -1 : undefined} className="scroll-mt-28 space-y-4 p-4 sm:p-5">
      <div>
        <H id={headingId} className="text-base font-semibold text-gray-900">
          {title}
        </H>
        {intro && <div className="mt-1 text-sm text-gray-600">{intro}</div>}
      </div>
      {children}
    </Card>
  );
}

export function Figures({ items, label }: { items: [label: string, value: React.ReactNode][]; label: string }) {
  return (
    <dl aria-label={label} className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
      {items.map(([name, value]) => (
        <div key={name} className="rounded-lg border border-gray-200 bg-white px-3 py-2">
          <dt className="text-xs text-gray-600">{name}</dt>
          <dd className="text-lg font-semibold tabular-nums text-gray-900">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Notice({ tone = 'warning', children }: { tone?: 'warning' | 'plain'; children: React.ReactNode }) {
  return (
    <div className={cn('flex items-start gap-2 rounded-lg border px-4 py-3 text-sm', tone === 'warning' ? 'border-amber-300 bg-amber-50 text-amber-900' : 'border-gray-200 bg-gray-50 text-gray-700')}>
      {tone === 'warning' && <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />}
      <div className="min-w-0 flex-1 space-y-1">{children}</div>
    </div>
  );
}

/* ── Fields ── */

const BOX = 'w-full rounded-lg border bg-white px-3 py-2 text-sm text-gray-900 disabled:cursor-not-allowed disabled:bg-gray-100 disabled:text-gray-600';

interface FieldProps {
  label: string;
  /** Read out instead of `label` where several fields look alike, e.g. in a table. */
  fullLabel?: string;
  hideLabel?: boolean;
  value: string;
  onChange: (value: string) => void;
  help?: React.ReactNode;
  error?: string;
  disabled?: boolean;
  required?: boolean;
  className?: string;
}

function Wrap({ label, hideLabel, help, error, className, children }: Pick<FieldProps, 'label' | 'hideLabel' | 'help' | 'error' | 'className'> & { children: (ids: { id: string; describedBy: string | undefined }) => React.ReactNode }) {
  const id = useId();
  const describedBy = [error && `${id}-error`, help && `${id}-help`].filter(Boolean).join(' ') || undefined;
  return (
    <div className={cn('min-w-0 space-y-1', className)}>
      <label htmlFor={id} className={hideLabel ? 'sr-only' : 'block text-sm font-medium text-gray-700'}>
        {label}
      </label>
      {children({ id, describedBy })}
      {error && (
        <p id={`${id}-error`} className="text-xs font-medium text-red-700">
          {error}
        </p>
      )}
      {help && (
        <p id={`${id}-help`} className="text-xs text-gray-600">
          {help}
        </p>
      )}
    </div>
  );
}

export function TextField({
  type = 'text',
  rows,
  inputMode,
  maxLength,
  autoComplete = 'off',
  ...p
}: FieldProps & { type?: 'text' | 'search' | 'email' | 'tel' | 'datetime-local'; rows?: number; inputMode?: 'numeric' | 'decimal'; maxLength?: number; autoComplete?: string }) {
  return (
    <Wrap {...p}>
      {({ id, describedBy }) => {
        const common = {
          id,
          value: p.value,
          disabled: p.disabled,
          maxLength,
          'aria-label': p.fullLabel,
          'aria-describedby': describedBy,
          'aria-invalid': p.error ? true : undefined,
          'aria-required': p.required || undefined,
          className: cn(BOX, rows ? '' : 'min-h-11', p.error ? 'border-red-400' : 'border-gray-300'),
        };
        return rows ? (
          <textarea {...common} rows={rows} onChange={(e) => p.onChange(e.target.value)} />
        ) : (
          <input {...common} type={type} inputMode={inputMode} autoComplete={autoComplete} onChange={(e) => p.onChange(e.target.value)} />
        );
      }}
    </Wrap>
  );
}

export function SelectField({ options, empty, ...p }: FieldProps & { options: [value: string, label: string][]; empty?: string }) {
  return (
    <Wrap {...p}>
      {({ id, describedBy }) => (
        <select
          id={id}
          value={p.value}
          disabled={p.disabled}
          aria-label={p.fullLabel}
          aria-describedby={describedBy}
          aria-invalid={p.error ? true : undefined}
          onChange={(e) => p.onChange(e.target.value)}
          className={cn(BOX, 'min-h-11', p.error ? 'border-red-400' : 'border-gray-300')}
        >
          {empty !== undefined && <option value="">{empty}</option>}
          {/* A value that is not among the choices stays visible. */}
          {p.value !== '' && !options.some(([v]) => v === p.value) && <option value={p.value}>{p.value}</option>}
          {options.map(([v, text]) => (
            <option key={v} value={v}>
              {text}
            </option>
          ))}
        </select>
      )}
    </Wrap>
  );
}

export function RadioField({ legend, value, onChange, options, error, disabled }: { legend: string; value: string; onChange: (v: string) => void; options: [value: string, label: React.ReactNode][]; error?: string; disabled?: boolean }) {
  const id = useId();
  return (
    <fieldset className="min-w-0 space-y-1" disabled={disabled} aria-describedby={error ? `${id}-error` : undefined}>
      <legend className="text-sm font-medium text-gray-700">{legend}</legend>
      {options.map(([v, text]) => (
        <label key={v} className="flex min-h-9 items-start gap-2 py-1 text-sm text-gray-800">
          <input type="radio" name={id} value={v} checked={value === v} aria-invalid={error ? true : undefined} onChange={() => onChange(v)} className="mt-0.5" />
          <span className="min-w-0">{text}</span>
        </label>
      ))}
      {error && (
        <p id={`${id}-error`} className="text-xs font-medium text-red-700">
          {error}
        </p>
      )}
    </fieldset>
  );
}

/** Errors by field. `check` keeps only the real ones, moves the focus to the first wrong field, and says if all is well. */
export function useErrors() {
  const formRef = useRef<HTMLFormElement>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  useEffect(() => {
    if (Object.keys(errors).length) formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [errors]);
  const check = (found: Record<string, string | false | null | undefined>): boolean => {
    const real = Object.fromEntries(Object.entries(found).filter((e): e is [string, string] => !!e[1]));
    setErrors(real);
    return Object.keys(real).length === 0;
  };
  return { formRef, errors, check };
}

/* ── Saving ── */

export function failureText(f: Failure): string {
  return f.kind === 'refused' ? f.reasons.join(' ') : f.message;
}

/** Why something was not done, and what to do next. */
export function FailureBox({
  failure,
  onReload,
  busy,
  title = 'Not saved',
  unsure: stillUnsure = false,
}: {
  failure: Failure | null;
  onReload?: () => void;
  busy?: boolean;
  title?: string;
  /** An earlier save may have worked, whatever `failure` says now (the reload may have failed too). */
  unsure?: boolean;
}) {
  if (!failure) return null;
  const unsure = (failure.kind === 'unknown' || stillUnsure) && !!onReload;
  const reload = (failure.kind === 'stale' || unsure) && onReload;
  return (
    <div role="alert" className="flex items-start gap-2 rounded-lg border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800">
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
      <div className="min-w-0 flex-1 space-y-2">
        <p className="font-semibold">{failure.kind === 'stale' ? 'Someone else saved a change first' : unsure ? 'It may or may not have been saved' : title}</p>
        {failure.kind === 'refused' && failure.reasons.length > 1 ? (
          <ul className="list-disc space-y-1 pl-5">
            {failure.reasons.map((r, i) => (
              <li key={i}>{r}</li>
            ))}
          </ul>
        ) : (
          <p>
            {failure.kind === 'stale' ? 'Yours was not saved. What you typed is still here. Load the latest version, check it, then save again.' : failureText(failure)}
            {unsure && ' Load the latest version to see. What you typed is still here; save again only if it is needed.'}
          </p>
        )}
        {reload && (
          <Button type="button" size="sm" variant="outline" className="min-h-9 bg-white" onClick={onReload} loading={busy}>
            Load the latest version
          </Button>
        )}
      </div>
    </div>
  );
}

export function DoneNote({ children }: { children: React.ReactNode }) {
  return (
    <p role="status" className="flex items-start gap-2 rounded-lg border border-green-300 bg-green-50 px-4 py-3 text-sm text-green-800">
      <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
      <span>{children}</span>
    </p>
  );
}

/** What to say after a save. `notes` are things the person must not miss; without `text` there was no success to report. */
export interface Done {
  text: string | null;
  notes?: string[];
}

export function DoneMessage({ done: { text, notes } }: { done: Done }) {
  return (
    <>
      {text && <DoneNote>{text}</DoneNote>}
      {!!notes?.length && (
        <div role="alert" className="font-semibold">
          <Notice>
            {notes.map((n) => (
              <p key={n} className="break-words">
                {n}
              </p>
            ))}
          </Notice>
        </div>
      )}
    </>
  );
}

/**
 * One form's saves on a record, with its own result line. A needed confirmation is handed back to the form.
 * `bringTo`: the result may be out of sight, so the view and the keyboard go to it.
 */
export function useSave<T>(store: RecordStore<T>, { bringTo = false }: { bringTo?: boolean } = {}) {
  /** The last save may have worked. Until the latest version is loaded, saving again could do it twice. */
  const [unsure, setUnsure] = useState(false);
  const [failure, setFailure] = useMessage<Failure>(unsure);
  const [note, setNote] = useMessage<Done>();
  const begin = useNewAction();
  const { ref, bring } = useBringTo<HTMLDivElement>();
  const save = async <R extends T>(fn: (latest: T) => Promise<Result<R>>, done: string | ((data: R) => Done)): Promise<Result<R> | null> => {
    begin();
    const r = await store.write(fn);
    if (r?.ok) setNote(typeof done === 'string' ? { text: done } : done(r.data));
    else if (r && r.failure.kind !== 'confirm') {
      setFailure(r.failure);
      if (r.failure.kind === 'unknown') setUnsure(true);
    }
    if (bringTo && r) bring();
    return r;
  };
  const reload = async (): Promise<boolean> => {
    begin();
    const r = await store.reload();
    if (!r) return false;
    setFailure(r.ok ? null : r.failure);
    if (r.ok) {
      setUnsure(false);
      setNote({ text: 'This is the latest version. Anything you typed and did not save is still here: check it before you save.' });
    }
    if (bringTo) bring();
    return r.ok;
  };
  /** There is something to read in `outcome`. */
  const said = !!failure || !!note?.text || !!note?.notes?.length;
  const messages = (
    <>
      <FailureBox failure={failure} unsure={unsure} onReload={() => void reload()} busy={store.busy} />
      {note && <DoneMessage done={note} />}
    </>
  );
  return {
    save,
    reload,
    unsure,
    said,
    outcome: !bringTo ? (
      messages
    ) : said ? (
      <div ref={ref} tabIndex={-1} className="scroll-mt-28 space-y-3">
        {messages}
      </div>
    ) : null,
  };
}

/** Fields a person typed in that someone else has since changed: both values are shown. */
export function Overtaken<V extends Record<string, string>>({ draft, saved, names }: { draft: Draft<V>; saved: V; names: Partial<Record<keyof V, string>> }) {
  if (draft.overtaken.length === 0) return null;
  return (
    <Notice>
      <p className="font-semibold">Someone else changed these while you were typing. Saving replaces their value with yours.</p>
      <ul className="list-disc pl-5">
        {draft.overtaken.map((k) => (
          <li key={k} className="break-words">
            {names[k] ?? k}: saved now {saved[k] ? `"${saved[k].slice(0, 200)}"` : '(empty)'}
          </li>
        ))}
      </ul>
    </Notice>
  );
}

export function ConfirmDialog({
  title,
  description,
  confirmText,
  destructive = false,
  busy,
  disabled,
  onConfirm,
  onCancel,
  children,
}: {
  title: string;
  /** What will happen. Read out by screen readers when the dialog opens. */
  description: string;
  confirmText: string;
  destructive?: boolean;
  busy: boolean;
  disabled?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  children?: React.ReactNode;
}) {
  return (
    <Modal open onOpenChange={(open) => !open && !busy && onCancel()} title={title} description={description}>
      <form
        className="space-y-4 text-sm text-gray-700"
        onSubmit={(e) => {
          e.preventDefault();
          // React passes a dialog's submit on to the form it was opened from.
          e.stopPropagation();
          if (!busy && !disabled) onConfirm();
        }}
      >
        {children}
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" className="min-h-11" onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" variant={destructive ? 'destructive' : 'primary'} className="min-h-11" loading={busy} disabled={disabled}>
            {confirmText}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

/* ── Files and pictures ── */

/** The browser's own file field, with its button looking like the other buttons. */
export const FILE_INPUT =
  'block w-full max-w-sm cursor-pointer text-sm text-gray-700 file:mr-3 file:min-h-11 file:cursor-pointer file:rounded-lg file:border file:border-solid file:border-gray-300 file:bg-white file:px-4 file:py-2 file:text-sm file:font-medium file:text-gray-700 hover:file:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 disabled:file:cursor-not-allowed';

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const IMAGE_MAX_BYTES = 5 * 1024 * 1024;

/** Shows the picture and replaces it as soon as a file is chosen. */
export function Picture({ label, url, busy, onUpload, emptyText }: { label: string; url: string | null; busy: boolean; onUpload?: (file: File) => Promise<void>; emptyText: string }) {
  const id = useId();
  const [error, setError] = useMessage<string>();
  const begin = useNewAction();
  const [broken, setBroken] = useState<string | null>(null);
  const pick = async (input: HTMLInputElement) => {
    const file = input.files?.[0];
    // The same file can then be chosen again after a failure.
    input.value = '';
    if (!file || !onUpload) return;
    begin();
    if (!IMAGE_TYPES.includes(file.type)) return setError('Choose a PNG, JPG, WEBP or GIF picture. Nothing was uploaded.');
    if (file.size > IMAGE_MAX_BYTES) return setError('This picture is larger than 5 MB. Nothing was uploaded. Choose a smaller one.');
    await onUpload(file);
  };
  return (
    <div className="space-y-2">
      <p className="text-sm font-medium text-gray-700">{label}</p>
      {url && broken !== url ? (
        // eslint-disable-next-line @next/next/no-img-element -- served by the API behind the sign-in, not by the image optimiser
        <img src={url} alt={label} loading="lazy" onError={() => setBroken(url)} className="h-24 w-auto max-w-full rounded-lg border border-gray-200 bg-gray-50 object-contain" />
      ) : (
        <p className="text-sm text-gray-600">{url ? 'The picture could not be shown. Reload the page, or choose it again.' : emptyText}</p>
      )}
      {onUpload && (
        <div className="space-y-1">
          <label htmlFor={id} className="block text-xs text-gray-600">
            {url ? `Replace: ${label}` : `Choose: ${label}`} (PNG, JPG, WEBP or GIF, up to 5 MB). It is saved at once.
          </label>
          <input
            id={id}
            type="file"
            accept={IMAGE_TYPES.join(',')}
            disabled={busy}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? `${id}-error` : undefined}
            onChange={(e) => void pick(e.currentTarget)}
            className={FILE_INPUT}
          />
          {error && (
            <p id={`${id}-error`} role="alert" className="text-xs font-medium text-red-700">
              {error}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

export function PageButtons({ page, pages, onPage, busy }: { page: number; pages: number; onPage: (n: number) => void; busy?: boolean }) {
  if (pages <= 1) return null;
  return (
    <nav aria-label="Pages" className="flex items-center justify-between gap-3">
      <Button type="button" variant="outline" className="min-h-11 bg-white" disabled={busy || page <= 1} onClick={() => onPage(page - 1)}>
        Previous
      </Button>
      <span className="text-sm text-gray-600">
        Page {page.toLocaleString('en-IN')} of {pages.toLocaleString('en-IN')}
      </span>
      <Button type="button" variant="outline" className="min-h-11 bg-white" disabled={busy || page >= pages} onClick={() => onPage(page + 1)}>
        Next
      </Button>
    </nav>
  );
}
