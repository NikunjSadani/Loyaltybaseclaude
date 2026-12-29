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

export type WaitingFor = 'TEMPLATE' | 'WHATSAPP' | 'PROVIDER';
export interface Message {
  id: string;
  kind: MessageKind;
  status: MessageStatus;
  /** False = sending was never tried. A QUEUED one then goes out by itself; one that was tried is never sent again by itself. */
  tried: boolean;
  /** Set only while it waits and cannot go out now. PROVIDER = the last ones failed, so sending is paused for a while. */
  waitingFor: WaitingFor | null;
  /** Why, in plain words. */
  waitingReason: string | null;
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
  /** `notDelivered` = sent, but reported as not delivered; part of SENT. `waiting` (never tried) and `notConfirmed` make up QUEUED. */
  counts: Partial<Record<MessageStatus | 'notDelivered' | 'waiting' | 'notConfirmed', number>>;
}
/**
 * One call of up to a minute. `waiting` = still waiting in the whole campaign. The result of `tried - sent - failed` is not
 * known. REFUSED when messages wait but none can go out: no template, or WhatsApp is not set up.
 */
export interface SendWaitingAnswer {
  tried: number;
  sent: number;
  failed: number;
  waiting: number;
  /** Why some of the waiting ones cannot go out now. The others can, so a later call may still send. */
  leftReason: string | null;
  /** The provider refused, and nothing else can go: do not call again. */
  stopped: boolean;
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
  sendWaiting: (campaignId: string): Promise<Result<SendWaitingAnswer>> => send(`${MESSAGES(campaignId)}/send-waiting`, { method: 'POST' }),
  resend: (campaignId: string, messageId: string, body: { confirm?: true }): Promise<Result<Message>> => json('POST', `${MESSAGES(campaignId)}/${enc(messageId)}/resend`, body),
};
