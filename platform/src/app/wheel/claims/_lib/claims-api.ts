/**
 * Wheel claims and delivery — the shapes and calls of /api/spin/claims/* and /api/spin/delivery/* (api/src/spin/claims and
 * api/src/spin/delivery are the source of truth). Gifsy admin working inside a client only. Never throws.
 */
import type { CampaignState, ClaimStatus, DeliveryStatus } from '../../results/_lib/results-api';
import type { Message, WaitingFor } from '../../setup/_lib/records-api';
import { json, send, type Page, type Result, type UploadWarning } from '../../setup/_lib/setup-api';

export const VIEWS = ['TO_CHECK', 'WAITING_OUTLET', 'TO_SEND', 'ON_THE_WAY', 'FAILED', 'DELIVERED', 'NO_GIFT_CHOSEN', 'FORFEITED', 'CANCELLED', 'ALL'] as const;
export type View = (typeof VIEWS)[number];

export interface QueueCampaign {
  id: string;
  name: string;
  code: string;
  state: CampaignState;
  endAt: string | null;
  /** Set only when Gifsy closed it; otherwise it simply reached its end. */
  closedAt: string | null;
  stopped: boolean;
  taxRecorded: boolean;
}

export interface ClaimRow {
  winId: string;
  version: number;
  entryId: string;
  outletCode: string | null;
  outletName: string;
  mobile: string;
  mobileProblem: string | null;
  tierName: string;
  zoneName: string;
  giftName: string | null;
  claimStatus: ClaimStatus;
  fulfilmentStatus: DeliveryStatus;
  claimantName: string | null;
  wonAt: string;
  submittedAt: string | null;
  checkedAt: string | null;
  detailsSource: string | null;
  recheckNeeded: boolean;
  courier: string | null;
  trackingNumber: string | null;
  dispatchedAt: string | null;
  /** The date the asked view sorts by. */
  waitingSince: string;
  /** Only while the claim is sent back. */
  sentBackAt: string | null;
  /** Of the latest parcel; null = it did not fail, or nobody has said where it is. */
  failedParcel: 'RETURNED' | 'LOST' | null;
  lastMessage: { kind: string; status: string; tried: boolean; deliveryStatus: string | null; waitingFor: WaitingFor | null; waitingReason: string | null } | null;
}
export interface Queue extends Page<ClaimRow> {
  campaign: QueueCampaign;
  counts: Record<View, number>;
}

export type Action = 'edit' | 'check' | 'sendBack' | 'cancel' | 'dispatch' | 'resend' | 'markDelivered' | 'markFailed' | 'markReturned' | 'markLost' | 'undoOutcome' | 'editParcel' | 'confirmUnchanged';
export interface Allowed {
  ok: boolean;
  reasons: string[];
}
export interface ClaimFile {
  fileId: string;
  kind: 'PAN' | 'OTHER' | 'PROOF' | 'OLD';
  label: string | null;
  addedAt: string | null;
  isImage: boolean;
}
export interface Dispatch {
  id: string;
  attemptNo: number;
  giftName: string | null;
  isReplacement: boolean;
  courier: string | null;
  trackingNumber: string | null;
  dispatchedAt: string;
  recipientName: string;
  recipientMobile: string;
  recipientAddress: string;
  recipientCity: string | null;
  recipientState: string | null;
  recipientPincode: string | null;
  outcome: 'DELIVERED' | 'FAILED' | null;
  outcomeAt: string | null;
  outcomeNote: string | null;
  failedParcel: 'RETURNED' | 'LOST' | null;
}
export interface ClaimDetail extends ClaimRow {
  campaignId: string;
  /** Of the campaign. */
  endAt: string | null;
  closedAt: string | null;
  giftValuePaise: string | null;
  address: string | null;
  city: string | null;
  state: string | null;
  pincode: string | null;
  panNumber: string | null;
  panSource: string | null;
  /** The clean-up deleted the PAN number and photo then. */
  panRemovedAt: string | null;
  /** The outlet has an approved PAN in Loyaltybase that can be copied to this claim. */
  kycPan: { available: true } | null;
  chosenAt: string | null;
  sentBackReason: string | null;
  cancelledAt: string | null;
  cancelReason: string | null;
  checkedByName: string | null;
  detailsEnteredByName: string | null;
  termsAgreedAt: string | null;
  /** Null when an earlier version of the terms was agreed to, so its text is not known. */
  termsText: string | null;
  missing: string[];
  files: ClaimFile[];
  /** What the server's own rules say now. The screens never work it out themselves. */
  allowed: Record<Action, Allowed>;
  dispatches: Dispatch[];
  messages: Message[];
  /** Only in the answer to a write: what the person must know about it. */
  warnings?: string[];
}

/* ── Many at once ── */

/** DISPATCH = gifts that were sent; OUTCOME = delivered or failed. */
export type UploadType = 'DISPATCH' | 'OUTCOME';
export const ROW_STATUSES = ['READY', 'NOT_FILLED', 'REJECTED', 'SAVED', 'NOT_SAVED'] as const;
export type RowStatus = (typeof ROW_STATUSES)[number];
export type UploadStatus = 'PREVIEWED' | 'SAVING' | 'CONFIRMED' | 'DISCARDED';
export interface DeliveryRow {
  rowNumber: number;
  claimId: string;
  winId: string | null;
  outletName: string | null;
  giftName: string | null;
  status: RowStatus;
  reasons: string[];
  warnings: string[];
  courier: string | null;
  trackingNumber: string | null;
  /** The day it was sent, or of the result. */
  on: string | null;
  outcome: 'DELIVERED' | 'FAILED' | null;
  note: string | null;
}
export interface DeliveryUpload {
  id: string;
  type: UploadType;
  fileName: string | null;
  status: UploadStatus;
  rowsInFile: number;
  blankRows: number;
  ignoredColumns: string[];
  counts: Record<RowStatus, number>;
  /** Rows still to save. */
  remaining: number;
  /** Rows still to save whose outlet will get no message; the reason is in the row's warnings. Always 0 for outcomes. */
  readyWithoutMessage: number;
  /** Saved rows whose outlet gets no message; the reason is in the row's warnings. */
  savedWithoutMessage: number;
  /** Rows still to save whose message would wait, because it cannot go out now. Not in `readyWithoutMessage`. */
  readyMessagesHeld: number;
  /** Saved rows whose message waits for the same reason. Not in `savedWithoutMessage`. */
  messagesHeld: number;
  /** Why they wait, in plain words. */
  messagesHeldReason: string | null;
  warnings: UploadWarning[];
  canConfirm: boolean;
  canDiscard: boolean;
  createdAt: string;
  confirmedAt: string | null;
  rows: DeliveryRow[];
  page: number;
  pageSize: number;
  total: number;
}
export interface DeliveryUploadItem {
  id: string;
  type: UploadType;
  fileName: string | null;
  status: UploadStatus;
  rowsInFile: number;
  saved: number;
  rejected: number;
  uploadedByName: string | null;
  createdAt: string;
  confirmedAt: string | null;
}

/* ── Calls ── */

const enc = encodeURIComponent;
const CLAIMS = (c: string) => `/api/spin/claims/campaigns/${enc(c)}/wins`;
const CLAIM = (c: string, w: string) => `${CLAIMS(c)}/${enc(w)}`;
const DELIVERY = (c: string) => `/api/spin/delivery/campaigns/${enc(c)}`;
const UPLOAD = (c: string, id: string) => `${DELIVERY(c)}/uploads/${enc(id)}`;
const PARCEL = (c: string, w: string) => `${DELIVERY(c)}/wins/${enc(w)}`;

/** The browser sets the multipart header itself. */
function formBody(fields: Record<string, string | undefined>, files: [name: string, file: File][]): FormData {
  const body = new FormData();
  for (const [name, value] of Object.entries(fields)) if (value !== undefined) body.append(name, value);
  for (const [name, file] of files) body.append(name, file);
  return body;
}

type Written = { claim: ClaimDetail; warnings: string[] };
/** The new claim, carrying the warnings of the write that made it. */
async function written(answer: Promise<Result<Written>>): Promise<Result<ClaimDetail>> {
  const r = await answer;
  return r.ok ? { ok: true, data: { ...r.data.claim, warnings: r.data.warnings } } : r;
}

export type DetailField = 'claimantName' | 'address' | 'city' | 'state' | 'pincode' | 'panNumber';
export interface ClaimEdit extends Partial<Record<DetailField, string>> {
  version: number;
  reason: string;
  panPhoto?: File;
  otherImage?: File;
  otherImageLabel?: string;
  /** A file id. */
  removeOtherImage?: string;
  /** Copy the approved PAN instead of sending `panNumber` and `panPhoto`. */
  useKycPan?: 'true';
  /** Only for a claim that was sent back, and only alone: its details were right after all. */
  confirmUnchanged?: 'true';
}

export const claimsApi = {
  queue: (c: string, query: string) => send<Queue>(`${CLAIMS(c)}?${query}`),
  claim: (c: string, w: string) => send<ClaimDetail>(CLAIM(c, w)),
  edit: (c: string, w: string, { version, panPhoto, otherImage, ...text }: ClaimEdit) =>
    written(
      send(CLAIM(c, w), {
        method: 'PATCH',
        body: formBody({ version: String(version), ...text }, [...(panPhoto ? [['panPhoto', panPhoto] as [string, File]] : []), ...(otherImage ? [['otherImage', otherImage] as [string, File]] : [])]),
      }),
    ),
  check: (c: string, w: string, version: number) => written(json('POST', `${CLAIM(c, w)}/check`, { version })),
  sendBack: (c: string, w: string, body: { version: number; reason: string }) => written(json('POST', `${CLAIM(c, w)}/send-back`, body)),
  cancel: (c: string, w: string, body: { version: number; reason: string; confirm?: true }) => written(json('POST', `${CLAIM(c, w)}/cancel`, body)),
  /** The server records the view before it answers. */
  fileLink: (c: string, w: string, fileId: string) => json<{ url: string; expiresAt: string }>('POST', `${CLAIM(c, w)}/file-link`, { fileId }),

  dispatch: (c: string, w: string, body: { version: number; requestKey: string; courier: string; trackingNumber?: string; dispatchedOn: string }) =>
    written(json('POST', `${PARCEL(c, w)}/dispatch`, body)),
  correctParcel: (c: string, w: string, dispatchId: string, body: { version: number; courier?: string; trackingNumber?: string; reason: string }) =>
    written(json('PATCH', `${PARCEL(c, w)}/dispatches/${enc(dispatchId)}`, body)),
  outcome: (c: string, w: string, b: { version: number; outcome: 'DELIVERED' | 'FAILED'; outcomeOn: string; note?: string }, proof: File[]) =>
    written(send(`${PARCEL(c, w)}/outcome`, { method: 'POST', body: formBody({ ...b, version: String(b.version) }, proof.map((f) => ['proof', f])) })),
  parcel: (c: string, w: string, body: { version: number; failedParcel: 'RETURNED' | 'LOST' }) => written(json('POST', `${PARCEL(c, w)}/parcel`, body)),
  undoOutcome: (c: string, w: string, body: { version: number; reason: string }) => written(json('POST', `${PARCEL(c, w)}/undo-outcome`, body)),

  uploads: (c: string) => send<{ items: DeliveryUploadItem[] }>(`${DELIVERY(c)}/uploads`),
  uploadFile: (c: string, type: UploadType, file: File) => send<DeliveryUpload>(`${DELIVERY(c)}/uploads`, { method: 'POST', body: formBody({ type }, [['file', file]]) }),
  upload: (c: string, id: string, query = '') => send<DeliveryUpload>(withQuery(UPLOAD(c, id), query)),
  /** Works for at most about 40 seconds; while the answer says SAVING, call it again. */
  confirmUpload: (c: string, id: string, acceptWarnings: string[]) => json<DeliveryUpload>('POST', `${UPLOAD(c, id)}/confirm`, { acceptWarnings }),
  discardUpload: (c: string, id: string) => json<DeliveryUpload>('POST', `${UPLOAD(c, id)}/discard`, {}),
};
export const xlsxUrls = {
  DISPATCH: (c: string) => `${DELIVERY(c)}/to-send.xlsx`,
  OUTCOME: (c: string) => `${DELIVERY(c)}/on-the-way.xlsx`,
  rejected: (c: string, id: string) => `${UPLOAD(c, id)}/rejected.xlsx`,
};

/* ── Screens ── */

const S = (c: string) => `/wheel/claims/${enc(c)}`;
const withQuery = (path: string, query: string) => (query ? `${path}?${query}` : path);
export const claimPaths = {
  queue: (c: string, query = '') => withQuery(S(c), query),
  claim: (c: string, w: string, query = '') => withQuery(`${S(c)}/wins/${enc(w)}`, query),
  delivery: (c: string) => `${S(c)}/delivery`,
  upload: (c: string, uploadId: string, query = '') => withQuery(`${S(c)}/delivery/uploads/${enc(uploadId)}`, query),
};
