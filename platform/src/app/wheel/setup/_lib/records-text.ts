/** Wheel history and messages in plain words. A code this screen does not know is shown as it came, never dropped. */
import { formatISTDateTime } from '@/lib/ist-date';
import type { HistoryChange, HistoryGroup, HistoryItem, Message, MessageKind, MessageStatus } from './records-api';

const say = (words: Record<string, string>, code: string): string => (Object.hasOwn(words, code) ? words[code] : code);

export const GROUP_TEXT: Record<HistoryGroup, string> = {
  CLAIM: 'Claims',
  DELIVERY: 'Delivery',
  LIST: 'Outlet list',
  SETUP: 'Campaign setup',
  VIEW: 'Private files and downloads',
  MESSAGE: 'Messages',
};
export const groupText = (g: string) => say(GROUP_TEXT, g);

const ROLE_TEXT: Record<string, string> = { GIFSY_ADMIN: 'Gifsy admin', GIFSY_STAFF: 'Gifsy staff', CLIENT_ADMIN: 'Client admin', MIS_USER: 'MIS user', ZONAL_ADMIN: 'Zonal admin', SSS: 'Outlet', WHOLESALER: 'Outlet', SUB_STOCKIST: 'Outlet' };
export function whoText(h: Pick<HistoryItem, 'byName' | 'byRole'>): string {
  const role = h.byRole && say(ROLE_TEXT, h.byRole);
  if (h.byName) return role ? `${h.byName} (${role})` : h.byName;
  return role || 'The outlet or the system';
}

const ISO_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?Z$/;
export function valueText(v: unknown): string {
  if (v === null || v === undefined || v === '') return '(empty)';
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (typeof v === 'number') return v.toLocaleString('en-IN');
  if (typeof v === 'string') return ISO_TIME.test(v) ? formatISTDateTime(v) : v;
  if (Array.isArray(v)) return v.length ? v.map(valueText).join(', ') : '(empty)';
  return Object.entries(v).map(([name, x]) => `${name}: ${valueText(x)}`).join(', ') || '(empty)';
}
/** Something made new has only an "after". */
export const changeText = (c: HistoryChange) =>
  c.before === null || c.before === undefined ? `${c.field}: ${valueText(c.after)}` : `${c.field}: ${valueText(c.before)} → ${valueText(c.after)}`;

export const KIND_TEXT: Record<MessageKind, string> = {
  OTP: 'One-time password (OTP)',
  CLAIM_SUBMITTED: 'Claim submitted',
  SENT_BACK: 'Details sent back',
  DISPATCHED: 'Gift sent',
  TEST: 'Test message',
};
export const kindText = (k: string) => say(KIND_TEXT, k);

export const STATUS_TEXT: Record<MessageStatus, string> = {
  QUEUED: 'Not confirmed',
  SENT: 'Sent',
  FAILED: 'Failed',
  NOT_CONFIGURED: 'Not set up',
  INVALID_RECIPIENT: 'Mobile not usable',
};
export const statusText = (s: string) => say(STATUS_TEXT, s);
export const NOT_DELIVERED_TEXT = 'Not delivered';
/** Never tried yet. Only when the API says so: one that was cut off while sending never goes out by itself. */
export const isWaiting = (m: { status: string; tried: boolean }) => m.status === 'QUEUED' && m.tried === false;
export const WAITING_TEXT = 'It goes out by itself.';
export const WAITING_STATE = 'Waiting to be sent';
/** "Sent" only while nobody has reported that it did not arrive. */
export const messageState = (m: { status: string; tried: boolean; deliveryStatus: string | null }) =>
  isWaiting(m) ? WAITING_STATE : m.status === 'SENT' && m.deliveryStatus === 'FAILED' ? NOT_DELIVERED_TEXT : statusText(m.status);

/** Why a waiting message cannot go out now; null when nothing stops it. */
export const heldReason = (m: { status: string; tried: boolean } & Pick<Message, 'waitingFor' | 'waitingReason'>): string | null =>
  isWaiting(m) && m.waitingFor ? (m.waitingReason ?? 'It cannot go out now.') : null;

/** Why a message is not known to have reached the outlet; null when nothing is wrong, also while it only waits for its turn. */
export function unsentReason(m: Pick<Message, 'status' | 'tried' | 'waitingFor' | 'waitingReason' | 'error' | 'deliveryStatus'>): string | null {
  if (isWaiting(m)) return heldReason(m);
  if (m.status === 'SENT') return m.deliveryStatus === 'FAILED' ? m.error || 'It was sent, but it did not reach the phone.' : null;
  if (m.error) return m.error;
  return m.status === 'QUEUED' ? 'It is not known yet if this was sent. The outlet may already have it.' : 'No reason was recorded.';
}

export const deliveryStatusText = (s: string) =>
  say({ QUEUED: 'Waiting at the provider', SENT: 'Handed to the network', DELIVERED: 'Reached the phone', READ: 'Read', FAILED: 'Did not reach the phone' }, s);
