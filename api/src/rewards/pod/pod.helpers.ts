/**
 * Proof-of-delivery (POD) files — PURE rules shared by the service, the controllers, the order lists and the
 * Redemption report (owner-approved 2026-11-30, PLATFORM-WIDE incl. Deoleo). No DI, no I/O.
 *
 * Owner decisions (fixed):
 *  - PDF / JPG / PNG, ≤ 10 MB each, at most 5 LIVE files per order (a removed file frees its slot).
 *  - Gifsy ops (GIFSY_ADMIN, or GIFSY_STAFF with rewards:manage_orders) upload + remove; the order's fulfilling vendor
 *    uploads + views on the vendor portal (inside the vendor PII window); a CLIENT_ADMIN views only (own tenant);
 *    the member app gets nothing.
 *  - POD is OPTIONAL: it never blocks DELIVERED. A DELIVERED physical gift with no POD is flagged "No POD".
 *  - The Excel POD link is a PUBLIC link valid 15 days from when the file is generated (no login).
 */
import type { JwtService } from '@nestjs/jwt';

// ─── Who may open POD files (ONE rule — PodService and every export that writes POD links use it) ──────────────

/** The role facts the rule needs (a JwtPayload satisfies it). */
export interface PodViewerIdentity {
  role?: string | null;
  clientId?: string | null;
  gifsyRoleId?: string | null;
}

/**
 * May this PORTAL user open POD files (and therefore receive POD links)? The same people who see the delivery address:
 *  - 'operator'    — GIFSY_ADMIN, or GIFSY_STAFF whose GifsyRole grants rewards:manage_orders;
 *  - 'clientAdmin' — CLIENT_ADMIN with a tenant (view only, own tenant);
 *  - null          — everyone else (read-only staff, MIS, sales, members, vendors on portal routes).
 * `staffPermissions` is called only for GIFSY_STAFF (no lookup for anyone else); a missing resolver fails CLOSED.
 */
export async function podViewerKind(
  user: PodViewerIdentity | null | undefined,
  staffPermissions?: (gifsyRoleId: string | undefined) => Promise<ReadonlySet<string>>,
): Promise<'operator' | 'clientAdmin' | null> {
  if (!user) return null;
  if (user.role === 'GIFSY_ADMIN') return 'operator';
  if (user.role === 'GIFSY_STAFF') {
    if (!staffPermissions) return null;
    const perms = await staffPermissions(user.gifsyRoleId ?? undefined);
    return perms.has('rewards:manage_orders') ? 'operator' : null;
  }
  if (user.role === 'CLIENT_ADMIN' && user.clientId) return 'clientAdmin';
  return null;
}

/** Per-file byte ceiling (owner: ≤ 10 MB). */
export const POD_MAX_BYTES = 10 * 1024 * 1024;

/** Live POD files an order may hold (owner: up to 5). */
export const POD_MAX_FILES = 5;

/** The only types accepted — decided from the file's BYTES (magic sniff), never the client's mimetype / extension. */
export const POD_ALLOWED_MIME: ReadonlySet<string> = new Set(['application/pdf', 'image/jpeg', 'image/png']);

/**
 * Order statuses a POD may be added in. Before DISPATCHED nothing has left the warehouse, so there is nothing to
 * prove; CANCELLED / FAILED orders were never delivered. RETURNED keeps it open: the delivery proof is exactly what a
 * return dispute needs. (Removal is allowed in any status — it only hides a wrong file.)
 */
export const POD_UPLOAD_STATUSES: readonly string[] = ['DISPATCHED', 'DELIVERED', 'RETURNED'];

/** Owner scope: POD is for PHYSICAL gifts only (never e-vouchers / gift cards / cash). */
export const POD_PHYSICAL_ONLY_MESSAGE =
  'Proof of delivery is only for physical gifts — this order is a voucher, gift card or cash payout.';

export function podUploadStatusMessage(status: string): string {
  return `Proof of delivery can be added once the order is Dispatched (it is ${statusWord(status)}). It can be added to Dispatched, Delivered and Returned orders.`;
}

function statusWord(status: string): string {
  const s = (status ?? '').toLowerCase();
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : 'unknown';
}

/** Object-key folder for every POD: `pod/<clientId>/<yyyy-mm>/<uuid>-pod.<ext>` (StorageService.generateKey). */
export const POD_KEY_PREFIX = 'pod/';

/** The full stored-key shape (tenant segment + upload month + one file name; no traversal). */
const POD_KEY_RE = /^pod\/[A-Za-z0-9_-]+\/\d{4}-(0[1-9]|1[0-2])\/[^/\s\\]+$/;

/** True only for a well-formed POD key inside THIS tenant's folder. Never trust a key that fails this. */
export function isPodKeyForClient(key: unknown, clientId: string): key is string {
  return (
    typeof key === 'string' &&
    !!clientId &&
    POD_KEY_RE.test(key) &&
    key.startsWith(`${POD_KEY_PREFIX}${clientId}/`) &&
    !key.split('/').some((s) => s === '.' || s === '..')
  );
}

/** The safe extension for each accepted (sniffed) type. */
const POD_EXT: Record<string, string> = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png' };

/**
 * The sanitised BASE of a client file name: path and the LAST extension removed, any remaining dots become spaces,
 * only letters / digits / space / `_` / `-` kept (everything else → `_`), ≤ 100 chars. '' when nothing is left.
 */
function sanitisedBase(original: string | undefined | null): string {
  const leaf = String(original ?? '').split(/[\\/]/).pop() ?? '';
  const noExt = leaf.replace(/\.[^.]*$/, '').replace(/\./g, ' ');
  return noExt.replace(/[^\w\- ]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 100);
}

/**
 * The name stored on the row: `<sanitised base>.<SNIFFED ext>` — the uploader's extension is NEVER kept (a polyglot
 * "x.html" whose bytes sniff as PNG is stored as "x.png"). Falls back to `pod.<ext>`. Display-only — the object key
 * never uses it.
 */
export function podDisplayName(original: string | undefined | null, ext: string): string {
  return `${sanitisedBase(original) || 'pod'}.${ext}`;
}

/**
 * The Content-Disposition name: the stored name's sanitised base + the extension of the STORED (sniffed) content
 * type, recomputed at serve time — even an older / altered row can never name a download `.html` / `.svg`.
 */
export function podDownloadName(fileName: string, contentType: string): string {
  const ext = POD_EXT[(contentType || '').toLowerCase()] ?? 'bin';
  return `${sanitisedBase(fileName) || 'pod'}.${ext}`;
}

/**
 * How a stored POD is served: IMAGES inline (they open in the tab); a PDF as a download (attachment) so a crafted PDF
 * can never run in the portal's origin (the CreditEvidence precedent); anything unexpected → octet-stream download.
 */
export function podServeAs(contentType: string): { type: string; inline: boolean } {
  const mime = (contentType || '').toLowerCase();
  if (!POD_ALLOWED_MIME.has(mime)) return { type: 'application/octet-stream', inline: false };
  return { type: mime, inline: mime.startsWith('image/') };
}

export function podContentDisposition(fileName: string, contentType: string, inline: boolean): string {
  return `${inline ? 'inline' : 'attachment'}; filename="${podDownloadName(fileName, contentType)}"`;
}

/**
 * The reward-type rule of the Redemption report (rewardTypeOf): cash → not physical; a gift card or anything sent as a
 * digital voucher → not physical; everything else is a physical gift.
 */
export function isPhysicalGift(o: { redemptionMode: string | null | undefined; fulfilmentChannel?: string | null }): boolean {
  const mode = o.redemptionMode ?? '';
  if (mode === 'UPI' || mode === 'BANK_TRANSFER') return false;
  if (mode === 'GIFT_CARD' || o.fulfilmentChannel === 'DIGITAL_VOUCHER') return false;
  return true;
}

/**
 * "No POD": a CURRENTLY Delivered physical gift with no live POD file AND no legacy typed POD link. Never blocks
 * anything — it is a flag for the order list and the Excel.
 */
export function isNoPod(o: {
  status: string;
  redemptionMode: string | null | undefined;
  fulfilmentChannel?: string | null;
  podUrl?: string | null;
  livePodCount: number;
}): boolean {
  return o.status === 'DELIVERED' && isPhysicalGift(o) && o.livePodCount === 0 && !(o.podUrl ?? '').trim();
}

// ─── Public 15-day link (Excel) ─────────────────────────────────────────────────────────────────────────────────

/** Token type — a token minted for any other viewer (docview / schememedia / a session) is never accepted here. */
export const POD_TOKEN_TYP = 'podview';

/** Owner: the Excel POD link works for 15 days from the moment the file is generated. */
export const POD_LINK_TTL_DAYS = 15;

/** The public route behind the link, as reached through the portal's /api → /v1 rewrite. */
export const POD_PUBLIC_VIEW_PATH = '/api/pod/view';

/** When links minted at `issuedAt` expire (exactly 15 × 24 h later, whole seconds — the JWT `exp`). */
export function podLinkExpiresAt(issuedAt: Date): Date {
  const iat = Math.floor(issuedAt.getTime() / 1000);
  return new Date((iat + POD_LINK_TTL_DAYS * 86_400) * 1000);
}

/**
 * Mint the public view token for ONE POD file: `{ sub: podId, clientId, typ: 'podview', iat, exp }`, HS256 with the
 * API's JWT secret. The object key is NEVER in the token — the view route resolves it from the POD row.
 */
export function mintPodViewToken(
  jwt: JwtService,
  secret: string | undefined,
  podId: string,
  clientId: string,
  issuedAt: Date,
): string {
  if (!secret) throw new Error('JWT secret is not configured — cannot sign POD links');
  const iat = Math.floor(issuedAt.getTime() / 1000);
  const exp = Math.floor(podLinkExpiresAt(issuedAt).getTime() / 1000);
  return jwt.sign({ sub: podId, clientId, typ: POD_TOKEN_TYP, iat, exp }, { secret, algorithm: 'HS256' });
}

/** Verify a public POD token. Returns the claims, or null on ANY problem (bad signature / expired / wrong type …). */
export function verifyPodViewToken(
  jwt: JwtService,
  secret: string | undefined,
  token: unknown,
): { podId: string; clientId: string } | null {
  if (!secret || typeof token !== 'string' || !token || token.length > 2048) return null;
  let payload: { sub?: unknown; clientId?: unknown; typ?: unknown };
  try {
    // Pin HS256 (never alg:none or an asymmetric-key confusion); `exp` is enforced by verify.
    payload = jwt.verify(token, { secret, algorithms: ['HS256'] });
  } catch {
    return null;
  }
  if (payload.typ !== POD_TOKEN_TYP) return null;
  if (typeof payload.sub !== 'string' || !payload.sub || typeof payload.clientId !== 'string' || !payload.clientId) return null;
  return { podId: payload.sub, clientId: payload.clientId };
}

/** "2 Dec 2026, 14:05 IST" — the About-sheet expiry wording. */
export function istExpiryText(d: Date): string {
  const s = d.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  return `${s} IST`;
}
