/**
 * Test-only fixture + in-memory Prisma for the visibility-campaigns Excel / report specs (Lane D). One Bajaj-shaped
 * tenant whose database ALREADY holds campaign rows (campaigns, memberships, campaign forms, stamped + held captures,
 * review events with actorRole) — so a switch-OFF run proves those rows are ignored, and a switch-ON run reads them.
 *
 * Outlet queries are answered by the REAL scope rule (outlet-where-testkit) plus an evaluator for the campaign
 * membership clause (`visibilityCampaignOutlets: { some }`), so the scope helper's campaign clause is exercised too.
 * Capture / submission rows honour `select` (top-level keys), so a column the code does not select is not returned.
 * Every campaign-table read is logged in `calls` (a switch-OFF run must make none).
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { FakeOutletRow, matchOutlet } from '../outlet-where-testkit-spec';

export const T = 'bajaj';
export const NOW = new Date('2026-11-20T06:30:00Z'); // 20 Nov 2026 12:00 IST — November open
const at = (iso: string) => new Date(iso);
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export const TENANT_FORM_V3 = {
  fields: [
    { id: 'w1', type: 'CAMERA', label: 'Window 1', required: true, order: 1 },
    { id: 'note', type: 'TEXT', label: 'Note', required: false, order: 2 },
  ],
};
const TENANT_FORM_V1 = { fields: [{ id: 'w1', type: 'CAMERA', label: 'Window (old)', required: true, order: 1 }] };
/** Campaign K1's form v1: the tenant form + an extra "Shelf" photo. */
const K1_FORM_V1 = {
  fields: [
    { id: 'w1', type: 'CAMERA', label: 'Window 1', required: true, order: 1 },
    { id: 'w9', type: 'CAMERA', label: 'Shelf', required: true, order: 2 },
  ],
};
const K2_FORM_V1 = { fields: [{ id: 'w1', type: 'CAMERA', label: 'Window 1', required: true, order: 1 }] };

interface Outlet extends FakeOutletRow {
  name: string;
}
const outlet = (n: number, typeCode = 'RET'): Outlet => ({
  id: `o${n}`, clientId: T, outletCode: `A00${n}`, name: `Shop ${n}`, typeCode, partnerId: null,
  createdAt: at('2026-01-01T00:00:00Z'),
});
/** Outlet-type display name the fake returns (the standing scope is RET only; WHS is outside it). */
const TYPE_NAME: Record<string, string> = { RET: 'Retailer', WHS: 'Wholesaler' };

export interface Db {
  outlets: Outlet[];
  campaigns: Array<{ id: string; clientId: string; name: string; archivedAt: Date | null }>;
  memberships: Array<{ id: string; clientId: string; campaignId: string; outletId: string; fromMonth: string; toMonth: string; removedAt: Date | null; addedAt: Date }>;
  captures: any[];
  submissions: any[];
  events: any[];
  users: Array<{ id: string; name: string; role: string }>;
  tenantVersions: Array<{ clientId: string; version: number; formSchema: any }>;
  campaignVersions: Array<{ clientId: string; campaignId: string; version: number; formSchema: any }>;
}

const rev = (status: string, by: string, iso: string) => ({ status, reviewedAt: iso, reviewedByUserId: by });
const cap = (o: Partial<any> & { id: string; outletId: string }) => {
  const n = o.outletId.slice(1);
  return {
    clientId: T, outletCode: `A00${n}`, outletName: `Shop ${n}`, windowKey: '2026-11-P1', status: 'SUBMITTED',
    geoFenceOk: true, distanceMeters: 12, captureAccuracy: 5, capturedAt: at('2026-11-05T05:00:00Z'),
    receivedAt: at('2026-11-05T05:01:00Z'), rejectionReasonCode: null, rejectionReason: null,
    formValues: { w1: `visibility-media/${T}/${o.id}-w1.jpg` }, formVersion: 3, currentVersion: 1, photoReviews: null,
    approvedByUserId: null, reviewedAt: null, submittedBySalesUserId: null,
    campaignId: null, holdAt: null, holdByUserId: null, holdReason: null,
    ...o,
  };
};

/**
 * The fixture. STANDING scope = outlet type RET (o1..o6). Campaign memberships (Nov 2026): o1, o2, o5, o7 in K1; o3 in
 * K2; o6 removed from K2. o7 / o8 are WHS (outside the standing scope): o7 is CAMPAIGN-ONLY (K1, not captured), o8 is in
 * neither stream. Base captures: c1 (o1 K1), c2 (o2 K1, held), c3 (o3 K2), c4 (o4 standing).
 * `{ streams: true }` adds the two-stream cases (kept out of the base so the switch-off goldens stay the recorded ones):
 *   - c1s: o1's STANDING capture (Waiting) — o1 is standing AND in K1 with a capture in BOTH streams the same month;
 *   - c6k: a K2 capture of o6 whose membership was removed → not in any campaign stream ("out of scope", loudly).
 */
export function campaignDb(opts: { streams?: boolean } = {}): Db {
  const db = baseCampaignDb();
  if (opts.streams) {
    db.captures.push(
      cap({ id: 'c1s', outletId: 'o1', status: 'SUBMITTED', formVersion: 3, receivedAt: at('2026-11-10T05:01:00Z'), capturedAt: at('2026-11-10T05:00:00Z') }),
      cap({ id: 'c6k', outletId: 'o6', status: 'APPROVED', campaignId: 'K2', formVersion: 1 }),
    );
    db.submissions.push({
      clientId: T, captureId: 'c1s', windowKey: '2026-11-P1', version: 1, campaignId: null, formVersion: 3,
      createdAt: at('2026-11-10T05:01:00Z'), formValues: { w1: `visibility-media/${T}/c1s-w1.jpg` }, photoReviews: null,
    });
  }
  return db;
}

function baseCampaignDb(): Db {
  return {
    outlets: [outlet(1), outlet(2), outlet(3), outlet(4), outlet(5), outlet(6), outlet(7, 'WHS'), outlet(8, 'WHS')],
    campaigns: [
      { id: 'K1', clientId: T, name: 'Diwali Windows', archivedAt: null },
      { id: 'K2', clientId: T, name: 'Summer Shelf', archivedAt: null },
      { id: 'KX', clientId: 'other', name: 'OTHER-TENANT CAMPAIGN', archivedAt: null },
    ],
    memberships: [
      { id: 'm1', clientId: T, campaignId: 'K1', outletId: 'o1', fromMonth: '2026-11', toMonth: '2026-12', removedAt: null, addedAt: at('2026-10-20T00:00:00Z') },
      { id: 'm2', clientId: T, campaignId: 'K1', outletId: 'o2', fromMonth: '2026-11', toMonth: '2026-12', removedAt: null, addedAt: at('2026-10-20T00:00:00Z') },
      { id: 'm3', clientId: T, campaignId: 'K2', outletId: 'o3', fromMonth: '2026-11', toMonth: '2026-11', removedAt: null, addedAt: at('2026-10-21T00:00:00Z') },
      { id: 'm5', clientId: T, campaignId: 'K1', outletId: 'o5', fromMonth: '2026-11', toMonth: '2026-12', removedAt: null, addedAt: at('2026-10-20T00:00:00Z') },
      // o6: removed from K2 → not in any live campaign (o4 never was).
      { id: 'm6', clientId: T, campaignId: 'K2', outletId: 'o6', fromMonth: '2026-11', toMonth: '2026-11', removedAt: at('2026-11-02T00:00:00Z'), addedAt: at('2026-10-21T00:00:00Z') },
      // o7 (WHS — outside the standing scope): a campaign-only outlet (K1 adds it).
      { id: 'm7', clientId: T, campaignId: 'K1', outletId: 'o7', fromMonth: '2026-11', toMonth: '2026-12', removedAt: null, addedAt: at('2026-10-22T00:00:00Z') },
    ],
    captures: [
      // Approved by a Visibility Auditor (the event carries actorRole MIS_USER); taken on campaign K1's form v1.
      cap({
        id: 'c1', outletId: 'o1', status: 'APPROVED', campaignId: 'K1', formVersion: 1,
        formValues: { w1: `visibility-media/${T}/c1-w1.jpg`, w9: `visibility-media/${T}/c1-w9.jpg` },
        photoReviews: { w1: rev('APPROVED', 'u-aud', '2026-11-06T04:00:00.000Z'), w9: rev('APPROVED', 'u-aud', '2026-11-06T04:01:00.000Z') },
        approvedByUserId: 'u-aud', reviewedAt: at('2026-11-06T04:01:00Z'),
      }),
      // On hold (still SUBMITTED) — held by the auditor.
      cap({
        id: 'c2', outletId: 'o2', status: 'SUBMITTED', campaignId: 'K1', formVersion: 1,
        formValues: { w1: `visibility-media/${T}/c2-w1.jpg`, w9: `visibility-media/${T}/c2-w9.jpg` },
        holdAt: at('2026-11-07T08:30:00Z'), holdByUserId: 'u-aud', holdReason: 'Brand not clear — head office to check',
      }),
      // Whole capture rejected by head office; the event pre-dates actorRole (null) → the user's role is used.
      cap({
        id: 'c3', outletId: 'o3', status: 'REJECTED', campaignId: 'K2', formVersion: 1, rejectionReasonCode: 'WRONG_OUTLET',
        approvedByUserId: 'u-ca', reviewedAt: at('2026-11-08T06:00:00Z'),
      }),
      // A capture from before the switch: no campaign, tenant form v3, approved by Gifsy (no events).
      cap({
        id: 'c4', outletId: 'o4', status: 'APPROVED', formVersion: 3,
        photoReviews: { w1: rev('APPROVED', 'u-gifsy', '2026-11-09T06:00:00.000Z') }, approvedByUserId: 'u-gifsy', reviewedAt: at('2026-11-09T06:00:00Z'),
      }),
      // Another tenant — never shown.
      { ...cap({ id: 'x1', outletId: 'o1', status: 'APPROVED' }), clientId: 'other', outletName: 'OTHER-TENANT' },
    ],
    submissions: [
      { clientId: T, captureId: 'c1', windowKey: '2026-11-P1', version: 1, campaignId: 'K1', formVersion: 1, createdAt: at('2026-11-05T05:01:00Z'),
        formValues: { w1: `visibility-media/${T}/c1-w1.jpg`, w9: `visibility-media/${T}/c1-w9.jpg` },
        photoReviews: { w1: rev('APPROVED', 'u-aud', '2026-11-06T04:00:00.000Z'), w9: rev('APPROVED', 'u-aud', '2026-11-06T04:01:00.000Z') } },
      { clientId: T, captureId: 'c2', windowKey: '2026-11-P1', version: 1, campaignId: 'K1', formVersion: 1, createdAt: at('2026-11-05T05:01:00Z'),
        formValues: { w1: `visibility-media/${T}/c2-w1.jpg`, w9: `visibility-media/${T}/c2-w9.jpg` }, photoReviews: null },
      { clientId: T, captureId: 'c4', windowKey: '2026-11-P1', version: 1, campaignId: null, formVersion: 3, createdAt: at('2026-11-05T05:01:00Z'),
        formValues: { w1: `visibility-media/${T}/c4-w1.jpg` }, photoReviews: null },
    ],
    events: [
      { clientId: T, captureId: 'c1', version: 1, action: 'PHOTO_APPROVED', actorUserId: 'u-aud', actorRole: 'MIS_USER', createdAt: at('2026-11-06T04:00:00Z'), id: 'e1' },
      { clientId: T, captureId: 'c1', version: 1, action: 'PHOTO_APPROVED', actorUserId: 'u-aud', actorRole: 'MIS_USER', createdAt: at('2026-11-06T04:01:00Z'), id: 'e2' },
      { clientId: T, captureId: 'c2', version: 1, action: 'CAPTURE_ON_HOLD', actorUserId: 'u-aud', actorRole: 'MIS_USER', createdAt: at('2026-11-07T08:30:00Z'), id: 'e3' },
      { clientId: T, captureId: 'c3', version: 1, action: 'CAPTURE_REJECTED_ALL', actorUserId: 'u-ca', actorRole: null, createdAt: at('2026-11-08T06:00:00Z'), id: 'e4' },
    ],
    users: [
      { id: 'u-aud', name: 'Asha Auditor', role: 'MIS_USER' },
      { id: 'u-ca', name: 'Chitra Head', role: 'CLIENT_ADMIN' },
      { id: 'u-gifsy', name: 'Gifsy Ops', role: 'GIFSY_ADMIN' },
    ],
    tenantVersions: [
      { clientId: T, version: 1, formSchema: TENANT_FORM_V1 },
      { clientId: T, version: 3, formSchema: TENANT_FORM_V3 },
    ],
    campaignVersions: [
      { clientId: T, campaignId: 'K1', version: 1, formSchema: K1_FORM_V1 },
      { clientId: T, campaignId: 'K2', version: 1, formSchema: K2_FORM_V1 },
    ],
  };
}

function cmpScalar(val: any, cond: any): boolean {
  if (cond === null) return val === null || val === undefined;
  if (cond instanceof Date) return val instanceof Date && val.getTime() === cond.getTime();
  if (typeof cond !== 'object') return val === cond;
  for (const [op, arg] of Object.entries<any>(cond)) {
    switch (op) {
      case 'in': if (!(arg as any[]).includes(val)) return false; break;
      case 'notIn': if ((arg as any[]).includes(val)) return false; break;
      case 'gt': if (!(val > arg)) return false; break;
      case 'lte': if (!(val <= arg)) return false; break;
      case 'gte': if (!(val >= arg)) return false; break;
      case 'startsWith': if (!String(val).startsWith(arg)) return false; break;
      case 'not': if (arg === null ? val === null || val === undefined : val === arg) return false; break;
      default: throw new Error(`campaigns testkit: unsupported operator ${op}`);
    }
  }
  return true;
}

function matchMembership(db: Db, m: Db['memberships'][number], w: any): boolean {
  for (const [k, cond] of Object.entries<any>(w)) {
    if (k === 'campaign') {
      const c = db.campaigns.find((x) => x.id === m.campaignId)!;
      if (!cmpScalar(c.archivedAt, cond.archivedAt)) return false;
    } else if (k === 'outlet') {
      // The DUE membership's "outlet already has a campaign capture that month" (owner 2027-01-02).
      if (!matchOutletWithCampaigns(db, db.outlets.find((o) => o.id === m.outletId)!, cond)) return false;
    } else if (!cmpScalar((m as any)[k], cond)) return false;
  }
  return true;
}

/** Outlet where = the real scope rule + the campaign membership clause. */
export function matchOutletWithCampaigns(db: Db, o: Outlet, w: any): boolean {
  if (!w) return true;
  // AND / OR / NOT are evaluated HERE (their branches may hold the membership clause — the additive scope is
  // `{ OR: [standing, { AND: [guards, membership] }] }`); every other key goes to the real scope matcher.
  const { AND, OR, NOT, visibilityCampaignOutlets, visibilityCaptures, ...rest } = w;
  const list = (v: any): any[] => (Array.isArray(v) ? v : [v]);
  if (visibilityCaptures) {
    const some = visibilityCaptures.some;
    if (!some || Object.keys(visibilityCaptures).length !== 1) throw new Error('campaigns testkit: unsupported captures filter');
    if (!db.captures.some((c) => c.outletId === o.id && matchCapture(db, c, some))) return false;
  }
  if (visibilityCampaignOutlets) {
    const some = visibilityCampaignOutlets.some;
    if (!some || Object.keys(visibilityCampaignOutlets).length !== 1) throw new Error('campaigns testkit: unsupported membership filter');
    if (!db.memberships.some((m) => m.outletId === o.id && m.clientId === o.clientId && matchMembership(db, m, some))) return false;
  }
  if (AND && !list(AND).every((x) => matchOutletWithCampaigns(db, o, x))) return false;
  if (OR && !list(OR).some((x) => matchOutletWithCampaigns(db, o, x))) return false;
  if (NOT && list(NOT).some((x) => matchOutletWithCampaigns(db, o, x))) return false;
  return Object.keys(rest).length === 0 || matchOutlet(o, rest);
}

function matchCapture(db: Db, c: any, w: any): boolean {
  if (!w) return true;
  for (const [k, cond] of Object.entries<any>(w)) {
    switch (k) {
      case 'AND': if (!(cond as any[]).every((x) => matchCapture(db, c, x))) return false; break;
      case 'OR': if (!(cond as any[]).some((x) => matchCapture(db, c, x))) return false; break;
      case 'NOT': if (matchCapture(db, c, cond)) return false; break;
      case 'outlet': if (!matchOutletWithCampaigns(db, db.outlets.find((o) => o.id === c.outletId)!, cond)) return false; break;
      case 'capture': if (!matchCapture(db, db.captures.find((x) => x.id === c.captureId), cond)) return false; break;
      default: if (!cmpScalar(c[k], cond)) return false;
    }
  }
  return true;
}

/** Keep only the top-level keys a `select` asked for (relations handled by the caller). */
function pick(row: any, select: any): any {
  if (!select) return row;
  const out: any = {};
  for (const k of Object.keys(select)) if (k in row) out[k] = row[k];
  return out;
}

export function campaignPrisma(db: Db) {
  const calls: Record<string, any[]> = {};
  const log = (k: string, a: unknown) => (calls[k] ??= []).push(a);
  const outletRel = (id: string) => {
    const o = db.outlets.find((x) => x.id === id)!;
    return { name: o.name, city: 'Pune', state: 'MH', programName: null, programCategory: null, partnerId: null, latitude: null, longitude: null, outletType: { code: o.typeCode, name: TYPE_NAME[o.typeCode] } };
  };
  const outletRow = (o: Outlet) => ({
    id: o.id, outletCode: o.outletCode, name: o.name, city: 'Pune', state: 'MH', programName: null, programCategory: null,
    outletType: { code: o.typeCode, name: TYPE_NAME[o.typeCode] },
  });
  const capSort = (x: any, y: any) => cmp(x.windowKey, y.windowKey) || cmp(x.outletCode, y.outletCode) || cmp(x.id, y.id);
  return {
    calls,
    $queryRaw: async (q: { sql: string }) => {
      if (!String(q.sql).includes('MIN("receivedAt")')) return []; // importedWindowKeys: no imported captures
      const own = db.captures.filter((c) => c.clientId === T);
      return [{ goLive: own.reduce<Date | null>((m, c) => (!m || c.receivedAt < m ? c.receivedAt : m), null) }];
    },
    client: { findUnique: async () => null },
    outletTypeClientConfig: { findMany: async () => [] },
    clientDomain: { findMany: async () => [{ domain: 'rewards.bajaj.example', isPrimary: true }] },
    visibilityForm: { findUnique: async (a: any) => (a.where.clientId === T ? { formSchema: TENANT_FORM_V3 } : null) },
    visibilityGuide: { findUnique: async () => null },
    visibilityFormVersion: {
      findMany: async (a: any) => {
        log('visibilityFormVersion.findMany', a);
        return db.tenantVersions.filter((v) => v.clientId === a.where.clientId && a.where.version.in.includes(v.version)).map(({ version, formSchema }) => ({ version, formSchema }));
      },
    },
    visibilityCapture: {
      count: async (a: any) => db.captures.filter((c) => matchCapture(db, c, a.where)).length,
      findMany: async (a: any) => {
        log('visibilityCapture.findMany', a);
        let rows = db.captures.filter((c) => matchCapture(db, c, a.where));
        if (a.distinct) {
          const seen = new Map<string, any>();
          for (const r of rows) {
            const key = a.distinct.map((d: string) => String(r[d])).join('|');
            if (!seen.has(key)) seen.set(key, pick(r, a.select));
          }
          return [...seen.values()];
        }
        rows = [...rows].sort(capSort);
        if (a.take) rows = rows.slice(0, a.take);
        return rows.map((r) => {
          const out = pick(r, a.select);
          if (a.select?.outlet) out.outlet = outletRel(r.outletId);
          if (a.select?.submittedBy) out.submittedBy = null;
          return out;
        });
      },
    },
    visibilityCaptureSubmission: {
      findMany: async (a: any) => {
        log('visibilityCaptureSubmission.findMany', a);
        let rows = db.submissions.filter((s) => matchCapture(db, s, a.where));
        rows = [...rows].sort((x, y) => cmp(x.windowKey, y.windowKey) || cmp(x.captureId, y.captureId) || x.version - y.version);
        if (a.take) rows = rows.slice(0, a.take);
        return rows.map((s) => {
          const c = db.captures.find((x) => x.id === s.captureId);
          return {
            ...pick(s, a.select),
            capture: {
              outletCode: c.outletCode, outletName: c.outletName, outlet: { name: outletRel(c.outletId).name },
              currentVersion: c.currentVersion, status: c.status, approvedByUserId: c.approvedByUserId, reviewedAt: c.reviewedAt,
              rejectionReason: c.rejectionReason, rejectionReasonCode: c.rejectionReasonCode,
            },
          };
        });
      },
    },
    visibilityImageHash: { findMany: async () => [] },
    channelPartner: { findMany: async () => [] },
    outlet: {
      count: async (a: any) => db.outlets.filter((o) => matchOutletWithCampaigns(db, o, a.where)).length,
      findMany: async (a: any) => {
        log('outlet.findMany', a);
        return db.outlets
          .filter((o) => matchOutletWithCampaigns(db, o, a.where))
          .sort((x, y) => cmp(x.outletCode, y.outletCode) || cmp(x.id, y.id))
          .slice(0, a.take ?? Infinity)
          .map((o) => outletRow(o));
      },
    },
    salesUser: { findMany: async () => [] },
    salesUserAssignment: { findMany: async () => [] },
    user: {
      findMany: async (a: any) => {
        log('user.findMany', a);
        return db.users.filter((u) => a.where.id.in.includes(u.id)).map((u) => pick(u, a.select));
      },
    },
    // ── campaign tables (a switch-OFF run must never touch these) ──
    visibilityReviewEvent: {
      findMany: async (a: any) => {
        log('visibilityReviewEvent.findMany', a);
        const rows = db.events.filter((e) => e.clientId === a.where.clientId && a.where.captureId.in.includes(e.captureId) && (!a.where.action || a.where.action.in.includes(e.action)));
        return [...rows].sort((x, y) => x.createdAt.getTime() - y.createdAt.getTime() || cmp(x.id, y.id)).map((e) => pick(e, a.select));
      },
    },
    visibilityCampaign: {
      findMany: async (a: any) => {
        log('visibilityCampaign.findMany', a);
        return db.campaigns.filter((c) => c.clientId === a.where.clientId).map((c) => pick(c, a.select));
      },
      findFirst: async (a: any) => {
        log('visibilityCampaign.findFirst', a);
        const c = db.campaigns.find((x) => x.id === a.where.id && x.clientId === a.where.clientId);
        return c ? pick(c, a.select) : null;
      },
    },
    visibilityCampaignFormVersion: {
      findMany: async (a: any) => {
        log('visibilityCampaignFormVersion.findMany', a);
        return db.campaignVersions
          .filter((v) => v.clientId === a.where.clientId && a.where.campaignId.in.includes(v.campaignId) && a.where.version.in.includes(v.version))
          .map((v) => pick(v, a.select));
      },
    },
    visibilityCampaignOutlet: {
      findMany: async (a: any) => {
        log('visibilityCampaignOutlet.findMany', a);
        const { outletId, outlet: outletWhere, ...rest } = a.where;
        // Order as asked (addedAt asc | desc, then id) — the default is newest first.
        const asc = Array.isArray(a.orderBy) && a.orderBy[0]?.addedAt === 'asc';
        return db.memberships
          .filter((m) => !outletId || outletId.in.includes(m.outletId))
          .filter((m) => matchMembership(db, m, rest))
          .filter((m) => !outletWhere || matchOutletWithCampaigns(db, db.outlets.find((o) => o.id === m.outletId)!, outletWhere))
          .sort((x, y) => (asc ? 1 : -1) * (x.addedAt.getTime() - y.addedAt.getTime()) || cmp(x.id, y.id))
          .map((m) => {
            const out = pick(m, a.select);
            if (a.select?.outlet) out.outlet = outletRow(db.outlets.find((o) => o.id === m.outletId)!);
            return out;
          });
      },
    },
  };
}

/** Names of the campaign-only tables (asserted untouched on a switch-OFF run). */
export const CAMPAIGN_TABLE_CALLS = [
  'visibilityReviewEvent.findMany',
  'visibilityCampaign.findMany',
  'visibilityCampaign.findFirst',
  'visibilityCampaignFormVersion.findMany',
  'visibilityCampaignOutlet.findMany',
];

/** The tenant's effective visibility config; `campaigns` exactly as given (absent when undefined). */
export function visibilityConfig(campaigns?: unknown, extra: Record<string, unknown> = {}) {
  return {
    geoFence: { radiusMeters: 50 },
    frequencyPerMonth: 1,
    outletScope: ['RET'],
    programs: [],
    subPrograms: [],
    ...(campaigns === undefined ? {} : { campaigns }),
    ...extra,
  };
}
