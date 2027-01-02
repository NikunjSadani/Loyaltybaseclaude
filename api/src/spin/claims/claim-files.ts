/**
 * Every private file of one win, under an opaque id (plan §15). A storage key never leaves the server: a `fileId` is looked
 * up in this list only, so it can never open a file of another win, another client, or a KYC file.
 */
import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { SPIN_PRIVATE_PREFIX } from '../play/spin-pan.service';

export type ClaimFileKind = 'PAN' | 'OTHER' | 'PROOF' | 'OLD';

export interface ClaimFile {
  fileId: string;
  kind: ClaimFileKind;
  label: string;
  addedAt: Date | null;
  /** The browser can show it as a picture. */
  isImage: boolean;
}
/** With the storage key. Never send this out; use `claimFileView`. */
export type StoredClaimFile = ClaimFile & { key: string };

/** One item of SpinWin.otherImages. */
export interface OtherImage {
  key: string;
  label: string;
  addedAt?: string;
}

/** Load a win with at least this to list its files. */
export const WIN_FILES_SELECT = {
  id: true,
  clientId: true,
  panImageKey: true,
  otherImages: true,
  submittedAt: true,
  detailsUpdatedAt: true,
  dispatches: { orderBy: { attemptNo: 'asc' }, select: { attemptNo: true, proofKeys: true, outcomeAt: true } },
  changes: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { action: true, createdAt: true, replacedFileKeys: true, filesDeletedAt: true, after: true } },
} satisfies Prisma.SpinWinSelect;
export type WinFilesIn = Prisma.SpinWinGetPayload<{ select: typeof WIN_FILES_SELECT }>;

/** The keys are random, so the hash tells nothing about them; the win id ties it to this claim. */
export const fileIdOf = (winId: string, key: string): string => createHash('sha256').update(`${winId}|${key}`).digest('hex').slice(0, 32);

export function otherImagesOf(json: unknown): OtherImage[] {
  if (!Array.isArray(json)) return [];
  return (json as Partial<OtherImage>[]).filter((x): x is OtherImage => typeof x?.key === 'string').map((x) => ({ ...x, label: x.label || 'Other image' }));
}

/** Files in use first, then the replaced ones that are still kept. Each file once. */
export function filesOfWin(w: WinFilesIn): StoredClaimFile[] {
  const files = new Map<string, StoredClaimFile>();
  const add = (key: string | null, kind: ClaimFileKind, label: string, addedAt: Date | null) => {
    if (!key?.startsWith(`${SPIN_PRIVATE_PREFIX}${w.clientId}/`) || files.has(key)) return;
    files.set(key, { key, fileId: fileIdOf(w.id, key), kind, label, addedAt, isImage: /\.(jpe?g|png|webp)$/i.test(key) });
  };
  const saved = w.changes.find((c) => (c.after as { panImageKey?: unknown } | null)?.panImageKey === w.panImageKey);
  add(w.panImageKey, 'PAN', 'PAN card photo', saved?.createdAt ?? w.submittedAt ?? w.detailsUpdatedAt);
  for (const o of otherImagesOf(w.otherImages)) add(o.key, 'OTHER', o.label, o.addedAt ? new Date(o.addedAt) : null);
  for (const d of w.dispatches) {
    d.proofKeys.forEach((k, i) => add(k, 'PROOF', `Proof for parcel ${d.attemptNo}${d.proofKeys.length > 1 ? ` (${i + 1})` : ''}`, d.outcomeAt));
  }
  for (const c of w.changes) {
    if (c.filesDeletedAt) continue;
    for (const k of c.replacedFileKeys) add(k, 'OLD', oldLabel(k, c.action), c.createdAt);
  }
  return [...files.values()];
}

function oldLabel(key: string, action: string): string {
  const what = key.includes('/proof/') ? 'proof' : key.includes('/other/') ? 'other image' : 'PAN card photo';
  return action === 'CLAIM_FILE_KEPT' ? `Unused ${what} (its save did not go through)` : `Earlier ${what}`;
}

export const claimFileView = ({ fileId, kind, label, addedAt, isImage }: StoredClaimFile): ClaimFile => ({ fileId, kind, label, addedAt, isImage });
