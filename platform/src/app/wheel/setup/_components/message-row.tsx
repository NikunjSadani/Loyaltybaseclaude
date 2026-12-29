'use client';

/**
 * One message to an outlet, and sending it again. Also for the claim page:
 *   const resend = useResend(campaignId, reload);
 *   {resend.outcome}  <MessageRow message={m} resend={resend} />  {resend.dialog}
 * Keep `outcome` outside anything that disappears while the list loads again.
 */
import React, { useState } from 'react';
import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { formatISTDateTime } from '@/lib/ist-date';
import { cn } from '@/lib/utils';
import { useBusy } from '../_lib/hooks';
import { recordsApi, type Message, type MessageStatus } from '../_lib/records-api';
import { deliveryStatusText, isWaiting, kindText, messageState, unsentReason, WAITING_TEXT } from '../_lib/records-text';
import { paths, type Failure } from '../_lib/setup-api';
import { ConfirmDialog, DoneNote, FailureBox, Notice, useBringTo } from './setup-ui';

export interface Resend {
  ask: (m: Message) => void;
  busy: boolean;
  outcome: React.ReactNode;
  dialog: React.ReactNode;
  /** Where the message templates of the campaign are set. */
  templates: string;
}

const TemplatesLink = ({ href }: { href: string }) => (
  <Link href={href} className="inline-block py-1 font-medium underline">
    Open the message templates of this campaign
  </Link>
);

type Said = { ok: true; text: string } | { ok: false; title: string; text: string; noTemplate?: boolean };

const mayHaveItText = (m: Message) => `It is not known whether "${kindText(m.kind)}"${m.outletName ? ` to ${m.outletName}` : ''} went out. If it did, the outlet gets it twice.`;

/** `onChanged` gets the id of a message that was now sent again with success; without it, only the list has to be read again. */
export function useResend(campaignId: string, onChanged: (sentAgain?: string) => void): Resend {
  const { busy, run } = useBusy();
  const [asking, setAsking] = useState<Message | null>(null);
  /** The API's own question: the outlet may already have it. */
  const [mayHaveIt, setMayHaveIt] = useState<string | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [said, setSaid] = useState<Said | null>(null);
  const { ref, bring } = useBringTo<HTMLDivElement>();
  const templates = `${paths.campaign(campaignId)}#messages`;

  const ask = (m: Message) => {
    setSaid(null);
    setFailure(null);
    // The API would ask this about a message without an outcome, so it is asked at once.
    setMayHaveIt(m.status === 'QUEUED' ? mayHaveItText(m) : null);
    setAsking(m);
  };
  const finish = (s: Said, sentAgain?: string) => {
    setAsking(null);
    setSaid(s);
    bring();
    onChanged(sentAgain);
  };
  const send = async () => {
    const m = asking;
    if (!m) return;
    setFailure(null);
    const r = await run(() => recordsApi.resend(campaignId, m.id, mayHaveIt === null ? {} : { confirm: true }));
    if (!r) return;
    if (r.ok) {
      const why = unsentReason(r.data);
      const what = `"${kindText(r.data.kind)}"${m.outletName ? ` to ${m.outletName}` : ''}`;
      if (why === null) return finish({ ok: true, text: isWaiting(r.data) ? `${what} is waiting to be sent. ${WAITING_TEXT}` : `${what} was sent again.` }, m.id);
      if (isWaiting(r.data)) return finish({ ok: false, title: `${what} was not sent yet: it waits`, text: why, noTemplate: r.data.waitingFor === 'TEMPLATE' }, m.id);
      return finish({ ok: false, title: r.data.status === 'QUEUED' ? `It is not known yet whether ${what} was sent` : `${what} was not sent`, text: why });
    }
    if (r.failure.kind === 'confirm') return setMayHaveIt(r.failure.message);
    // Another press could send it twice, so the question closes and the list shows what happened.
    if (r.failure.kind === 'unknown') return finish({ ok: false, title: 'It may or may not have been sent again', text: `${r.failure.message} Look at the newest message in the list before you try again.` });
    setFailure(r.failure);
  };

  return {
    ask,
    busy,
    templates,
    outcome: said && (
      <div ref={ref} tabIndex={-1} className="scroll-mt-28">
        {said.ok ? (
          <DoneNote>{said.text}</DoneNote>
        ) : (
          <div role="alert">
            <Notice>
              <p className="font-semibold">{said.title}</p>
              <p className="break-words">{said.text}</p>
              {said.noTemplate && <TemplatesLink href={templates} />}
            </Notice>
          </div>
        )}
      </div>
    ),
    dialog: asking && (
      <ConfirmDialog
        title={mayHaveIt === null ? 'Send this message again?' : 'The outlet may already have it'}
        description={mayHaveIt ?? `A new "${kindText(asking.kind)}" message goes${asking.outletName ? ` to ${asking.outletName}` : ''}, to the mobile the outlet uses now.${asking.status === 'SENT' ? ' It was already sent once.' : ''}`}
        confirmText={mayHaveIt === null ? 'Yes, send again' : 'Send it anyway'}
        destructive={mayHaveIt !== null}
        busy={busy}
        onConfirm={() => void send()}
        onCancel={() => setAsking(null)}
      >
        <FailureBox failure={failure} title="Not sent" />
      </ConfirmDialog>
    ),
  };
}

const TONE: Partial<Record<MessageStatus, string>> = {
  SENT: 'border-emerald-300 bg-emerald-50 text-emerald-800',
  QUEUED: 'border-gray-300 bg-gray-50 text-gray-700',
};

/** Draw it inside a list (`<ul>`). `hideOutlet` where every row is the same outlet. */
export function MessageRow({ message: m, resend, hideOutlet = false }: { message: Message; resend: Resend; hideOutlet?: boolean }) {
  const why = unsentReason(m);
  // Once a later one was made, this one is no longer something to act on.
  const calm = m.sentAgain || why === null;
  return (
    <li className="space-y-1 px-4 py-3 text-sm text-gray-700">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <p className="font-semibold text-gray-900">{kindText(m.kind)}</p>
        <span className={cn('rounded-full border px-2.5 py-0.5 text-xs font-semibold', calm ? (TONE[m.sentAgain ? 'QUEUED' : m.status] ?? TONE.QUEUED) : 'border-amber-300 bg-amber-50 text-amber-900')}>{messageState(m)}</span>
        {m.sentAgain && <span className="text-xs text-gray-600">A later message was made for it</span>}
      </div>
      <p className="break-words">
        {!hideOutlet && `${m.outletName ?? 'No outlet'} · `}
        <span className="tabular-nums">{m.phoneMasked}</span>
      </p>
      <p className="text-xs text-gray-600">
        Made {formatISTDateTime(m.createdAt)}
        {m.sentAt && ` · Sent ${formatISTDateTime(m.sentAt)}`}
        {m.deliveryStatus && ` · ${deliveryStatusText(m.deliveryStatus)}`}
      </p>
      {why && <p className={cn('break-words', calm ? 'text-xs text-gray-600' : 'font-medium text-amber-900')}>{why}</p>}
      {isWaiting(m) && m.waitingFor === 'TEMPLATE' && <TemplatesLink href={resend.templates} />}
      {m.canResend ? (
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          disabled={resend.busy}
          aria-label={`Send again: ${kindText(m.kind)}${m.outletName ? `, ${m.outletName}` : ''}`}
          onClick={() => resend.ask(m)}
        >
          Send again
        </Button>
      ) : (
        // Nobody has to send a waiting one, so there is nothing to refuse.
        (isWaiting(m) && why === null && <p className="text-xs text-gray-600">{WAITING_TEXT}</p>) ||
        (!isWaiting(m) && m.cannotResendReason && <p className="break-words text-xs text-gray-600">Cannot be sent again: {m.cannotResendReason}</p>)
      )}
    </li>
  );
}
