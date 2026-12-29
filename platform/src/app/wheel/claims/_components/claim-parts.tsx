'use client';

/** Building blocks of the claim page: lines, the action buttons with their reasons, and a form that opens under them. */
import React, { useEffect } from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { EditForm, type EditFormProps } from '../../setup/_components/edit-form';
import { Notice, useBringTo, type Done } from '../../setup/_components/setup-ui';
import type { RecordStore } from '../../setup/_lib/hooks';
import { kindText, unsentReason } from '../../setup/_lib/records-text';
import type { Allowed, ClaimDetail } from '../_lib/claims-api';

export interface PartProps {
  campaignId: string;
  store: RecordStore<ClaimDetail>;
  /** A step was saved: shown at the top of the page. `next` = this claim is dealt with, offer the next one. */
  onDone: (done: Done, next: boolean) => void;
}

/** What was saved, the API's warnings, and every message of this step that did not go out. */
export function doneOf(text: string, before: ClaimDetail, after: ClaimDetail): Done {
  const old = new Set(before.messages.map((m) => m.id));
  const unsent = after.messages.flatMap((m) => {
    const why = old.has(m.id) ? null : unsentReason(m);
    return why ? [`The message "${kindText(m.kind)}" is not known to have reached the outlet: ${why}`] : [];
  });
  return { text, notes: [...new Set([...(after.warnings ?? []), ...unsent])] };
}

export const Lines = ({ children, className }: { children: React.ReactNode; className?: string }) => <dl className={cn('grid gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-3', className)}>{children}</dl>;
export function Line({ label, big, children }: { label: string; big?: boolean; children: React.ReactNode }) {
  const none = children === null || children === undefined || children === '';
  return (
    <div className="min-w-0">
      <dt className="text-xs text-gray-600">{label}</dt>
      <dd className={cn('break-words', none ? 'text-sm text-gray-600' : 'text-gray-900', big && !none ? 'text-lg font-semibold' : 'text-sm')}>{none ? 'Not given' : children}</dd>
    </div>
  );
}

export interface ActionButton<K extends string> {
  key: K;
  label: string;
  /** Left out = the API sends no rule for it; it decides when it is saved. */
  allowed?: Allowed;
  primary?: boolean;
  /** Not possible for a reason of this screen, for example an answer that is still missing. */
  off?: boolean;
}

/** Buttons follow the API's rules. For each one that is off, its reasons are written below; equal ones are written once. */
export function ActionBar<K extends string>({ label, actions, open, busy, onPress }: { label: string; actions: ActionButton<K>[]; open: K | null; busy: boolean; onPress: (key: K) => void }) {
  const off = new Map<string, string[]>();
  for (const a of actions) {
    if (!a.allowed || a.allowed.ok) continue;
    const why = a.allowed.reasons.join(' ') || 'The server gave no reason.';
    off.set(why, [...(off.get(why) ?? []), a.label]);
  }
  return (
    <div role="group" aria-label={label} className="space-y-2">
      <div className="flex flex-wrap gap-2">
        {actions.map((a) => (
          <Button
            key={a.key}
            type="button"
            variant={a.primary ? 'primary' : 'outline'}
            className="min-h-11"
            disabled={busy || a.off || (a.allowed && !a.allowed.ok)}
            aria-expanded={a.primary ? undefined : a.key === open}
            onClick={() => onPress(a.key)}
          >
            {a.label}
          </Button>
        ))}
      </div>
      {off.size > 0 && (
        <ul aria-label="Not possible now" className="space-y-1 text-sm text-gray-600">
          {[...off].map(([why, labels]) => (
            <li key={why} className="break-words">
              <span className="font-medium">{labels.join(', ')}:</span> {why}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * One form, opened by its button. It stays open, with what was typed, also when a reload shows that the step is no longer
 * possible; it then says why. Saving closes it, and the result goes to the top of the page.
 */
export function ClaimForm<V extends Record<string, string>>({
  store,
  onDone,
  onClose,
  allowed,
  next = false,
  doneText,
  intro,
  ...form
}: Omit<EditFormProps<ClaimDetail, V>, 'done' | 'bringTo' | 'store'> & Pick<PartProps, 'store' | 'onDone'> & { onClose: () => void; allowed?: Allowed; next?: boolean; doneText: string | ((c: ClaimDetail) => string); intro?: React.ReactNode }) {
  const { ref, bring } = useBringTo<HTMLDivElement>();
  useEffect(() => bring(), [bring]);
  const before = store.data;
  return (
    <div ref={ref} tabIndex={-1} role="region" aria-label={form.label} className="scroll-mt-28 space-y-4 rounded-xl border border-gray-300 bg-gray-50 p-4">
      <div className="flex items-start justify-between gap-3">
        <h3 className="pt-2 text-base font-semibold text-gray-900">{form.label}</h3>
        <Button type="button" variant="ghost" className="min-h-11" disabled={store.busy} onClick={onClose} aria-label={`Close: ${form.label}`}>
          Close
        </Button>
      </div>
      {allowed && !allowed.ok && (
        <Notice>
          <p className="font-semibold">This is not possible now.</p>
          <p>{allowed.reasons.join(' ')}</p>
        </Notice>
      )}
      {intro}
      <EditForm<ClaimDetail, V>
        {...form}
        store={store}
        bringTo
        done={typeof doneText === 'string' ? doneText : (c) => ({ text: doneText(c) })}
        onSaved={(after) => {
          onDone(doneOf(typeof doneText === 'string' ? doneText : doneText(after), before, after), next);
          onClose();
        }}
      />
    </div>
  );
}

export const reasonError = (v: { reason: string }, onlyReason = false): string | false => (!v.reason.trim() ? 'Give a reason. It is kept in the history.' : onlyReason && 'Nothing else was changed yet.');
