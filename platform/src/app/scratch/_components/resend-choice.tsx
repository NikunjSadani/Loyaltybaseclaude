'use client';

/**
 * "Send a new link" with a channel choice (owner 2026-12-07: "the options should be there to resend whatsapp or text if
 * it is not scratched") — shared by Transactions, Unclaimed and the rep's My redemptions.
 *
 * POST /scratch/redemptions/:id/resend {channels} ROTATES the link: the outlet's previous link stops working whichever
 * channel it came by — so an SMS-only resend also kills the link they got on WhatsApp. The confirm text says so.
 * Visibility stays with the caller (server `canResend` / `resendBlockedReason`: not when every card is scratched, not
 * when the campaign is closed, never for MIS).
 */
import React from 'react';
import { RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { deliveryCell } from '@/lib/scratch/reports';
import { UNTRACKED_NOTE, untrackedOnly, type MessageChannel } from '@/lib/scratch/redeem';
import { outletListLabel } from '@/lib/scratch/outlet-id';

export type ResendChoice = 'WHATSAPP' | 'SMS' | 'BOTH';

export const RESEND_OPTIONS: { choice: ResendChoice; label: string }[] = [
  { choice: 'WHATSAPP', label: 'Resend on WhatsApp' },
  { choice: 'SMS', label: 'Resend by SMS' },
  { choice: 'BOTH', label: 'Resend on both' },
];

export const channelName = (c: string): string => (c === 'WHATSAPP' ? 'WhatsApp' : 'SMS');

export function channelsOf(choice: ResendChoice): MessageChannel[] {
  return choice === 'BOTH' ? ['WHATSAPP', 'SMS'] : [choice];
}

/** "on WhatsApp" / "by SMS" / "on WhatsApp and SMS". */
export function choiceWords(choice: ResendChoice): string {
  return choice === 'WHATSAPP' ? 'on WhatsApp' : choice === 'SMS' ? 'by SMS' : 'on WhatsApp and SMS';
}

export function resendConfirmTitle(choice: ResendChoice): string {
  return `Send a new link ${choiceWords(choice)}?`;
}

/** The confirm text: which channel(s), the outlet mobile, and that the old link stops — on EVERY channel. */
/** `outlet` = the outlet's name, `outletCode` = its raw ID (null / '' for a new outlet with no ID yet). */
export function resendConfirmText(a: {
  outlet: string | null | undefined;
  outletCode: string | null | undefined;
  ref: string;
  mobile: string;
  choice: ResendChoice;
}): string {
  const head = `To ${outletListLabel(a.outlet, a.outletCode, `ref ${a.ref}`)} on ${a.mobile}. A new link goes ${choiceWords(a.choice)}.`;
  if (a.choice === 'BOTH') return `${head} The outlet's current link stops working.`;
  const other = a.choice === 'WHATSAPP' ? 'SMS' : 'WhatsApp';
  return `${head} The outlet's current link stops working — including the one they got by ${other}; no new ${other} message is sent.`;
}

export type ResendResult = { tone: 'success' | 'warning' | 'error'; lines: string[] };

type Outcome = { channel: string; status: string; error: string | null };

/**
 * The outcome of a resend, in plain words. SALES (`deliveryHidden`, owner 2026-12-07 — no WhatsApp / SMS delivery
 * status for the sales team): only which channel(s) the new link went to. HO / Gifsy: the real per-channel outcome.
 */
export function resendResultLines(
  data:
    | { deliveryHidden: true }
    | { deliveryHidden?: false; allSent: boolean; anySent: boolean; failures: Outcome[]; messages: Outcome[] },
  choice: ResendChoice,
): ResendResult {
  if (data.deliveryHidden) return { tone: 'success', lines: [`New link sent ${choiceWords(choice)}. The old link no longer works.`] };
  const fails = data.failures.map((f) => `${channelName(f.channel)}: ${deliveryCell(f)}`);
  if (data.allSent) {
    const where = choice === 'BOTH' ? 'on every channel' : choiceWords(choice);
    return {
      tone: 'success',
      lines: [
        untrackedOnly(data.messages.map((m) => m.status))
          ? `A new link was sent ${where}. ${UNTRACKED_NOTE} The old link no longer works.`
          : `A new link was sent ${where} — delivery is confirmed when the delivery report arrives. The old link no longer works.`,
        ...data.messages.map((m) => `${channelName(m.channel)}: ${deliveryCell(m)}`),
      ],
    };
  }
  if (data.anySent) return { tone: 'warning', lines: ['The new link went out on some channels only. The old link no longer works.', ...fails] };
  return { tone: 'error', lines: ['The new link did NOT reach the outlet. The old link no longer works — try again.', ...fails] };
}

/** The three resend buttons, grouped under one accessible name. */
export function ResendButtons({
  onPick,
  disabled,
  size = 'sm',
  testId,
  emphasis = false,
}: {
  onPick: (c: ResendChoice) => void;
  disabled?: boolean;
  size?: 'sm' | 'md';
  testId?: string;
  /** The link needs resending (nothing reached the outlet) — "Resend on both" is shown as the main action. */
  emphasis?: boolean;
}) {
  return (
    <div role="group" aria-label="Send a new link" className="flex flex-wrap items-center gap-2" data-testid={testId}>
      <span className="text-xs text-gray-600">
        <RefreshCw className="w-3.5 h-3.5 inline mr-1 -mt-0.5" aria-hidden="true" />
        Send a new link:
      </span>
      {RESEND_OPTIONS.map((o) => (
        <Button key={o.choice} type="button" size={size} variant={emphasis && o.choice === 'BOTH' ? 'primary' : 'outline'} className="min-h-11 sm:min-h-0" onClick={() => onPick(o.choice)} disabled={disabled}>
          {o.label}
        </Button>
      ))}
    </div>
  );
}
