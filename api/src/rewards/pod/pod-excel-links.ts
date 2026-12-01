/**
 * Proof-of-delivery links for Excel exports (owner decision 2026-11-30): each POD file becomes a PUBLIC link that
 * opens WITHOUT a login and works for 15 days from the moment the file is generated — anyone holding the file can open
 * it (Gifsy accepted that the POD's personal data is exposed this way). One token per file, minted at generation time
 * (pod.helpers mintPodViewToken), pointing at `<tenant portal host>/api/pod/view?token=…` (the portal's /api → /v1
 * rewrite; the edge proxy lets exactly that path through without a session).
 *
 * The host follows the same server-config rule as every other export link (tenantPortalLink: never a staging host in
 * prod; the caller's origin only in a LOCAL environment). Excel allows ~65,530 hyperlinks per sheet → after
 * POD_LINK_LIMIT.perSheet links (counted together with any older typed POD links on the same sheet) a cell carries the
 * full address as text and the About sheet says how many.
 */
import { JwtService } from '@nestjs/jwt';
import type { HyperlinkCell } from '../../common/xlsx';
import { pickTenantDomain, tenantPortalLink } from '../../tickets/ticket-link';
import { POD_PUBLIC_VIEW_PATH, istExpiryText, mintPodViewToken, podLinkExpiresAt, POD_LINK_TTL_DAYS } from './pod.helpers';

/** Mutable so a spec can lower it (mirrors SCHEME_LINK_LIMIT). */
export const POD_LINK_LIMIT = { perSheet: 60_000 };

export interface PodLinkWriter {
  /** One uploaded POD file → "Open POD file" hyperlink (or the full address as text past the cap). */
  fileCell(podId: string): HyperlinkCell | string;
  /** An older TYPED POD link (RedemptionOrder.podUrl) → "Open link" hyperlink when it is a web address. */
  legacyCell(url: string): HyperlinkCell | string;
  /** Uploaded-file links written (as links or as text). */
  readonly fileLinks: number;
  /** Cells written as text because the sheet reached the hyperlink cap. */
  readonly asText: number;
  /** When every file link in this workbook stops working. */
  readonly expiresAt: Date;
  /** The portal host the links point at, or ''. */
  readonly host: string;
  /** Why the host is the `<slug>` fallback, when it is (never silent), else null. */
  readonly note: string | null;
  /**
   * False when the requester may NOT open POD files (pod.helpers podViewerKind — e.g. read-only Gifsy staff): every
   * link cell is "—" and no token is ever minted. The POD count / "No POD" column is unaffected.
   */
  readonly linksAllowed: boolean;
}

export function createPodLinkWriter(params: {
  clientId: string;
  callerOrigin: string;
  domainRows: { domain: string; isPrimary: boolean }[];
  issuedAt: Date;
  /** May the requester open POD files? (podViewerKind !== null) — false → no links at all. */
  linksAllowed: boolean;
  /** Resolves the signing secret only when the first file link is written (fails loudly if it is missing). */
  secret: () => string | undefined;
  env?: Record<string, string | undefined>;
}): PodLinkWriter {
  const picked = pickTenantDomain(params.domainRows, params.clientId, params.env);
  const jwt = new JwtService({});
  const urlFor = (token: string) =>
    tenantPortalLink({
      callerOrigin: params.callerOrigin,
      tenantPrimaryDomain: picked.domain,
      clientId: params.clientId,
      path: `${POD_PUBLIC_VIEW_PATH}?token=${encodeURIComponent(token)}`,
      env: params.env,
    });
  let host = '';
  try {
    host = new URL(urlFor('x')).host;
  } catch {
    host = '';
  }
  let links = 0;
  let asText = 0;
  let fileLinks = 0;
  const emit = (text: string, target: string): HyperlinkCell | string => {
    if (links < POD_LINK_LIMIT.perSheet) {
      links++;
      return { __hyperlink: true, text, target };
    }
    asText++;
    return target;
  };
  return {
    fileCell(podId: string) {
      if (!params.linksAllowed) return '—';
      const token = mintPodViewToken(jwt, params.secret(), podId, params.clientId, params.issuedAt);
      fileLinks++;
      return emit('Open POD file', urlFor(token));
    },
    legacyCell(url: string) {
      if (!params.linksAllowed) return '—';
      const u = (url ?? '').trim();
      if (!/^https?:\/\//i.test(u)) return 'Saved, but not a web link';
      return emit('Open link', u);
    },
    get fileLinks() {
      return fileLinks;
    },
    get asText() {
      return asText;
    },
    expiresAt: podLinkExpiresAt(params.issuedAt),
    host,
    note: picked.note,
    linksAllowed: params.linksAllowed,
  };
}

/** The About-sheet lines for POD links ([label, details] rows). */
export function podAboutRows(w: PodLinkWriter, sheet: string): Array<[string, string]> {
  if (!w.linksAllowed) {
    return [
      [
        'POD LINKS',
        'POD links are omitted for this user: your role cannot open proof-of-delivery files (Gifsy staff need the "manage orders" permission), so the "POD file 1 … 5" and "POD link (older, typed)" columns read "—". The "POD" column still shows how many files each order has, and "No POD".',
      ],
    ];
  }
  const rows: Array<[string, string]> = [
    [
      'POD LINKS',
      `POD links open without login and expire on ${istExpiryText(w.expiresAt)} (${POD_LINK_TTL_DAYS} days after this file was generated). A link stops working if the file is later removed. Anyone who has this file can open them, and they show the delivery proof (which may include the recipient's name, address and signature) — share the file with care.${w.host ? ` Links point at ${w.host}.` : ''}`,
    ],
  ];
  if (w.note) rows.push(['POD link address', w.note]);
  if (w.asText > 0) {
    rows.push([
      'POD LINK LIMIT',
      `Excel allows about 65,000 links per sheet. The first ${POD_LINK_LIMIT.perSheet.toLocaleString('en-IN')} POD links in the ${sheet} sheet are clickable; the remaining ${w.asText.toLocaleString('en-IN')} show the full link address as text — copy it into the browser.`,
    ]);
  }
  return rows;
}
