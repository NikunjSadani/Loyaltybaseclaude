'use client';

/** Building blocks of the claim page: lines, the action buttons with their reasons, and a form that opens under them. */
import React, { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { EditForm, type EditFormProps } from '../../setup/_components/edit-form';
import { ConfirmDialog, Notice, useBringTo, type Done } from '../../setup/_components/setup-ui';
import type { RecordStore } from '../../setup/_lib/hooks';
import { isWaiting, kindText, unsentReason } from '../../setup/_lib/records-text';
import type { MessageKind } from '../../setup/_lib/records-api';
import type { Allowed, ClaimDetail } from '../_lib/claims-api';

export interface PartProps {
  campaignId: string;
  store: RecordStore<ClaimDetail>;
  /** A step was saved: shown at the top of the page, with the next claim. */
  onDone: (done: ClaimDone) => void;
  desk: Desk;
}

/** The one form that is open on the claim page. What is typed in it is never dropped without asking. */
export interface Desk {
  open: string | null;
  /** The name of the open form while it holds unsaved typing. */
  unsaved: string | null;
  /** Opens the form, or closes it when it is the open one. */
  press: (key: string, label: string) => void;
  /** Asks first when something would be lost. */
  leave: () => void;
  /** The form was saved: nothing is left to lose. */
  close: () => void;
  onDirty: (dirty: boolean) => void;
}
const buttonId = (key: string) => `claim-action-${key}`;
/** The form that had the keyboard is gone, so it goes back to the button that opened it. */
const focusButton = (key: string) => setTimeout(() => document.getElementById(buttonId(key))?.focus({ preventScroll: true }), 0);

export function useDesk(): { desk: Desk; dialog: React.ReactNode } {
  type Form = { key: string; label: string };
  const [open, setOpen] = useState<Form | null>(null);
  const [dirty, setDirty] = useState(false);
  const [asking, setAsking] = useState<{ to: Form | null } | null>(null);
  const go = (to: Form | null) => {
    setAsking(null);
    setOpen(to);
    if (!to && open) focusButton(open.key);
  };
  const tryTo = (to: Form | null) => (dirty ? setAsking({ to }) : go(to));
  const close = useCallback(() => setOpen(null), []);
  return {
    desk: {
      open: open?.key ?? null,
      unsaved: dirty && open ? open.label : null,
      press: (key, label) => tryTo(open?.key === key ? null : { key, label }),
      leave: () => tryTo(null),
      close,
      onDirty: setDirty,
    },
    dialog: asking && open && (
      <ConfirmDialog
        title="Discard what you typed?"
        description={`What you typed in "${open.label}" is not saved. It is lost if you go on.`}
        confirmText="Yes, discard it"
        destructive
        busy={false}
        onConfirm={() => go(asking.to)}
        onCancel={() => setAsking(null)}
      />
    ),
  };
}

/** `unsent`: the note about each message that did not go out, so it can go once that message is sent again. */
export interface ClaimDone extends Done {
  unsent: Partial<Record<MessageKind, string>>;
}

/** What was saved, the API's warnings, and every message of this step that did not go out. */
export function doneOf(text: string, before: ClaimDetail, after: ClaimDetail): ClaimDone {
  const old = new Set(before.messages.map((m) => m.id));
  const unsent: ClaimDone['unsent'] = {};
  for (const m of after.messages) {
    const why = old.has(m.id) ? null : unsentReason(m);
    if (!why) continue;
    // The API may already say in a warning that it waits; the same thing is not said twice.
    const said = isWaiting(m) && after.warnings?.find((w) => w.includes('the message to the outlet waits') || (!!m.waitingReason && w.includes(m.waitingReason)));
    if (said) unsent[m.kind] = said;
    else if (isWaiting(m)) unsent[m.kind] = `The message "${kindText(m.kind)}" has not gone to the outlet: ${why}`;
    else unsent[m.kind] = `The message "${kindText(m.kind)}" is not known to have reached the outlet: ${why}`;
  }
  return { text, notes: [...new Set([...(after.warnings ?? []), ...Object.values(unsent)])], unsent };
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
export function ActionBar<K extends string>({ label, actions, open, busy, onPress }: { label: string; actions: ActionButton<K>[]; open: string | null; busy: boolean; onPress: (key: K, label: string) => void }) {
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
            id={buttonId(a.key)}
            type="button"
            variant={a.primary ? 'primary' : 'outline'}
            className="min-h-11"
            disabled={busy || a.off || (a.allowed && !a.allowed.ok)}
            aria-expanded={a.primary ? undefined : a.key === open}
            onClick={() => onPress(a.key, a.label)}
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
  desk,
  allowed,
  doneText,
  intro,
  fields,
  ...form
}: Omit<EditFormProps<ClaimDetail, V>, 'done' | 'bringTo' | 'store' | 'onDirty' | 'onSaved'> & Pick<PartProps, 'store' | 'onDone' | 'desk'> & { allowed?: Allowed; doneText: string | ((c: ClaimDetail) => string); intro?: React.ReactNode }) {
  const { ref, bring } = useBringTo<HTMLDivElement>();
  useEffect(() => bring(), [bring]);
  const before = store.data;
  return (
    <div ref={ref} tabIndex={-1} role="region" aria-label={form.label} className="scroll-mt-28 space-y-4 rounded-xl border border-gray-300 bg-gray-50 p-4">
      <div className="flex items-start justify-between gap-3">
        <h3 className="pt-2 text-base font-semibold text-gray-900">{form.label}</h3>
        <Button type="button" variant="ghost" className="min-h-11" disabled={store.busy} onClick={desk.leave} aria-label={`Close: ${form.label}`}>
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
        onDirty={desk.onDirty}
        // Nothing can be typed while it is saved: the form closes then, and the new typing would be lost.
        fields={(d, errors) => (
          <fieldset disabled={store.busy} className="min-w-0 space-y-4">
            {fields(d, errors)}
          </fieldset>
        )}
        done={typeof doneText === 'string' ? doneText : (c) => ({ text: doneText(c) })}
        onSaved={(after) => {
          onDone(doneOf(typeof doneText === 'string' ? doneText : doneText(after), before, after));
          desk.close();
        }}
      />
    </div>
  );
}

export const reasonError = (v: { reason: string }, onlyReason = false): string | false => (!v.reason.trim() ? 'Give a reason. It is kept in the history.' : onlyReason && 'Nothing else was changed yet.');
