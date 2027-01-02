'use client';

/**
 * Every form of the setup screens: draft, checks before sending, one save at a time, and every answer the API can give
 * (saved, refused with reasons, someone else saved first, "are you sure?", no answer). What was typed stays until saved.
 */
import React, { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { useDraft, type Draft, type RecordStore } from '../_lib/hooks';
import type { Failure, Result } from '../_lib/setup-api';
import { ConfirmDialog, Overtaken, TextField, useBringTo, useErrors, useNewAction, useSave, useUnsaved, type Done } from './setup-ui';

export type ConfirmFailure = Extract<Failure, { kind: 'confirm' }>;
export interface ConfirmSpec {
  title: string;
  description: string;
  confirmText: string;
  destructive?: boolean;
  body?: React.ReactNode;
  /** Offer an optional reason, kept in the history. */
  reason?: boolean;
}
export interface Sending<T, V> {
  latest: T;
  values: V;
  changed: ReadonlySet<keyof V & string>;
  /** The person has said yes to the question the API asked. */
  confirmed: boolean;
  /** Typed in the question. */
  reason?: string;
}
type Errors = Record<string, string | false | null | undefined>;

export interface EditFormProps<T, V extends Record<string, string>> {
  store: RecordStore<T>;
  /** Names the form for screen readers. */
  label: string;
  saved: V;
  names: Partial<Record<keyof V, string>>;
  fields: (draft: Draft<V>, errors: Record<string, string>) => React.ReactNode;
  /** Only wrong fields; the API checks everything again. */
  validate?: (values: V, changed: ReadonlySet<keyof V & string>) => Errors;
  send: (s: Sending<T, V>) => Promise<Result<T>>;
  done: string | ((data: T) => Done);
  submitText?: string;
  confirm?: (f: ConfirmFailure, values: V) => ConfirmSpec;
  onSaved?: (data: T) => void;
  /** Told when unsaved typing appears or goes. Must stay the same function. */
  onDirty?: (dirty: boolean) => void;
  /** Take the view and the keyboard to the result, see `useSave`. */
  bringTo?: boolean;
}

const plainQuestion = (f: ConfirmFailure): ConfirmSpec => ({ title: 'Please confirm', confirmText: 'Yes, save', description: f.message });

export function EditForm<T, V extends Record<string, string>>({ store, label, saved, names, fields, validate, send, done, submitText = 'Save', confirm = plainQuestion, onSaved, onDirty, bringTo }: EditFormProps<T, V>) {
  const draft = useDraft(saved);
  const { formRef, errors, check } = useErrors();
  const { save, outcome, unsure } = useSave(store, { bringTo });
  const begin = useNewAction();
  const { ref: submitRef, bring: backToSubmit } = useBringTo<HTMLButtonElement>();
  const [ask, setAsk] = useState<ConfirmFailure | null>(null);
  const [reason, setReason] = useState('');
  useUnsaved(draft.dirty);
  useEffect(() => {
    onDirty?.(draft.dirty);
    return () => onDirty?.(false);
  }, [onDirty, draft.dirty]);

  const submit = async (confirmed: boolean) => {
    const { values, changed } = draft;
    const r = await save((latest) => send({ latest, values, changed, confirmed, reason: reason.trim() || undefined }), done);
    if (!r) return;
    if (!r.ok && r.failure.kind === 'confirm') return setAsk(r.failure);
    setAsk(null);
    if (r.ok) {
      setReason('');
      draft.settle(values);
      onSaved?.(r.data);
    }
  };
  const spec = ask && confirm(ask, draft.values);
  // The button was disabled while it saved, so the dialog cannot give the keyboard back to it by itself.
  const cancel = () => {
    setAsk(null);
    submitRef.current = formRef.current?.querySelector<HTMLButtonElement>('button[type="submit"]') ?? null;
    backToSubmit();
  };

  return (
    <form
      ref={formRef}
      noValidate
      aria-label={label}
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (!draft.dirty || unsure) return;
        begin();
        if (check(validate?.(draft.values, draft.changed) ?? {})) void submit(false);
      }}
    >
      {fields(draft, errors)}
      <Overtaken draft={draft} saved={saved} names={names} />
      {outcome}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" variant="primary" className="min-h-11" loading={store.busy} disabled={!draft.dirty || unsure}>
          {submitText}
        </Button>
        {draft.dirty && (
          <Button type="button" variant="outline" className="min-h-11" onClick={draft.reset} disabled={store.busy}>
            Undo what I typed
          </Button>
        )}
      </div>
      {spec && (
        <ConfirmDialog title={spec.title} description={spec.description} confirmText={spec.confirmText} destructive={spec.destructive} busy={store.busy} onConfirm={() => void submit(true)} onCancel={cancel}>
          {spec.body}
          {spec.reason && <TextField label="Reason (optional, kept in the history)" value={reason} onChange={setReason} maxLength={500} />}
        </ConfirmDialog>
      )}
    </form>
  );
}
