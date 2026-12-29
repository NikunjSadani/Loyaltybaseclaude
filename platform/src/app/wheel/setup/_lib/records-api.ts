/**
 * Wheel history and messages — the shapes and calls of /api/spin/history/* and /api/spin/messages/* (api/src/spin/messages is
 * the source of truth). Gifsy admin working inside a client only. Used by the setup and the claims screens.
 */
import { json, send, type Page, type Result } from './setup-api';

export const HISTORY_GROUPS = ['CLAIM', 'DELIVERY', 'LIST', 'SETUP', 'VIEW', 'MESSAGE'] as const;
export type HistoryGroup = (typeof HISTORY_GROUPS)[number];

export interface HistoryChange {
  field: string;
  before: unknown;
  after: unknown;
}
export interface HistoryItem {
  id: string;
  at: string;
  action: string;
  actionText: string;
  group: HistoryGroup;
  /** What it was done to, for example an outlet or a tier. */
  subject: string | null;
  entryId: string | null;
  winId: string | null;
  /** Null = done by the outlet or by the system. */
  byName: string | null;
  byRole: string | null;
  reason: string | null;
  changes: HistoryChange[];
  /** Replaced or viewed files. They are opened on the claim page, through a recorded link. */
  fileIds: string[];
}

export const MESSAGE_STATUSES = ['QUEUED', 'SENT', 'FAILED', 'NOT_CONFIGURED', 'INVALID_RECIPIENT'] as const;
export type MessageStatus = (typeof MESSAGE_STATUSES)[number];
export const MESSAGE_KINDS = ['OTP', 'CLAIM_SUBMITTED', 'SENT_BACK', 'DISPATCHED', 'TEST'] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];

export interface Message {
  id: string;
  kind: MessageKind;
  status: MessageStatus;
  /** Why it was not sent. */
  error: string | null;
  phoneMasked: string;
  outletName: string | null;
  entryId: string | null;
  winId: string | null;
  createdAt: string;
  sentAt: string | null;
  /** What WhatsApp reported afterwards; null when nothing was reported. */
  deliveryStatus: string | null;
  /** A later message for the same event exists. */
  sentAgain: boolean;
  canResend: boolean;
  cannotResendReason: string | null;
}
export interface MessagePage extends Page<Message> {
  counts: Partial<Record<MessageStatus, number>>;
}

/** Only what is set goes into the address. */
export function queryOf(values: Record<string, string | number | null | undefined>): string {
  const p = new URLSearchParams();
  for (const [name, v] of Object.entries(values)) if (v !== null && v !== undefined && v !== '') p.set(name, String(v));
  return p.toString();
}

const enc = encodeURIComponent;
const MESSAGES = (campaignId: string) => `/api/spin/messages/campaigns/${enc(campaignId)}`;

export const recordsApi = {
  history: (campaignId: string, query: string): Promise<Result<Page<HistoryItem>>> => send(`/api/spin/history/campaigns/${enc(campaignId)}?${query}`),
  messages: (campaignId: string, query: string): Promise<Result<MessagePage>> => send(`${MESSAGES(campaignId)}?${query}`),
  resend: (campaignId: string, messageId: string, body: { confirm?: true }): Promise<Result<Message>> => json('POST', `${MESSAGES(campaignId)}/${enc(messageId)}/resend`, body),
};
