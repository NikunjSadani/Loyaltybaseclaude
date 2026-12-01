/**
 * Self-dealing FLAGS (security audit 2026-11-30, owner decision plan §2 "Audit decisions (owner)") — pure, no I/O.
 * TENANT-SCOPED: the service feeds one campaign's redemptions + one client's staff users.
 *
 * FLAG, never refuse: shown to HO / Gifsy / MIS only (transactions list, Excel export, dashboard "Needs attention").
 * SALES never receive flags. (The hard REFUSAL — outlet mobile = an ACTIVE staff phone — lives in the redeem service.)
 *
 * The exact rules (also returned to the dashboard as SELF_DEALING_RULES):
 *  (a1) STAFF_MOBILE — the redemption's outlet mobile equals the phone of ANY staff user of the client (active,
 *       inactive or removed; staff = SCRATCH_STAFF_ROLES). Phones compared as the last 10 digits (+91 / 91 / 0 stripped).
 *  (a2) STAFF_UPI — the UPI used (redemption snapshot, else the outlet's saved UPI) has a phone-number name part (10
 *       digits after stripping +91 / 91 / 0) equal to ANY staff phone.
 *  (b1) REP_MANY_NEW_OUTLETS — one rep redeemed to ≥ 3 DIFFERENT outlets that are not in the uploaded list in this
 *       campaign ⇒ every one of that rep's redemptions to a not-in-list outlet is flagged.
 *  (b2) REP_SHARED_UPI_NAME — ≥ 2 DIFFERENT outlets redeemed by one rep use UPI IDs with the same name part (the text
 *       before "@", lower-cased, letters and digits only, ≥ 3 characters — any bank) ⇒ those redemptions are flagged.
 */
import { phoneKeyOf } from '../redeem/redeem.rules';

export const REP_NOT_IN_LIST_FLAG_MIN = 3;
export const SHARED_UPI_NAME_FLAG_MIN = 2;

export type RiskFlagCode = 'STAFF_MOBILE' | 'STAFF_UPI' | 'REP_MANY_NEW_OUTLETS' | 'REP_SHARED_UPI_NAME';

export interface RiskFlag {
  code: RiskFlagCode;
  message: string;
}

export interface StaffPhoneIn {
  phone: string | null;
  name: string | null;
  active: boolean;
}

export interface RiskRedemptionIn {
  id: string;
  salesUserId: string;
  outletId: string;
  inList: boolean;
  outletMobile: string;
  /** UPI used for this redemption (snapshot, else the outlet's saved UPI). */
  upi: string | null;
}

export const SELF_DEALING_RULES: readonly string[] = [
  'Outlet mobile is the phone of a staff member of this brand (active, inactive or removed).',
  'The UPI ID is a phone number (e.g. 98xxxxxxxx@ybl) that is the phone of a staff member.',
  `One rep redeemed to ${REP_NOT_IN_LIST_FLAG_MIN} or more different outlets that are not in the uploaded list.`,
  `${SHARED_UPI_NAME_FLAG_MIN} or more of one rep's outlets use UPI IDs with the same name before the "@" (any bank).`,
];

const localPart = (upi: string | null | undefined): string | null => {
  const s = (upi ?? '').trim();
  const at = s.indexOf('@');
  return at > 0 ? s.slice(0, at) : null;
};

/** The 10-digit mobile in a phone-number-style UPI (`98…@ybl`, `+9198…@paytm`), else null. */
export function upiPhoneKeyOf(upi: string | null | undefined): string | null {
  const lp = localPart(upi)?.replace(/\s/g, '') ?? '';
  return /^\+?\d{10,12}$/.test(lp) ? phoneKeyOf(lp) : null;
}

/** The comparable name part of a UPI (letters + digits, lower-cased), or null when shorter than 3 characters. */
export function upiNameBaseOf(upi: string | null | undefined): string | null {
  const base = (localPart(upi) ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return base.length >= 3 ? base : null;
}

const maskedBase = (b: string) => `${b.slice(0, 3)}…@…`;

export function computeRiskFlags(rows: RiskRedemptionIn[], staff: StaffPhoneIn[]): Map<string, RiskFlag[]> {
  const out = new Map<string, RiskFlag[]>();
  const add = (id: string, f: RiskFlag) => {
    const list = out.get(id) ?? [];
    if (!list.some((x) => x.code === f.code)) list.push(f);
    out.set(id, list);
  };

  // Active wins over inactive when one phone belongs to several staff rows.
  const staffByPhone = new Map<string, StaffPhoneIn>();
  for (const s of staff) {
    const k = phoneKeyOf(s.phone);
    if (!k) continue;
    const had = staffByPhone.get(k);
    if (!had || (!had.active && s.active)) staffByPhone.set(k, s);
  }
  const who = (s: StaffPhoneIn) => `${s.name?.trim() || 'a staff member'}${s.active ? '' : ' (inactive / removed)'}`;

  const newOutletsByRep = new Map<string, Set<string>>();
  const upiBasesByRep = new Map<string, Map<string, Set<string>>>();
  for (const r of rows) {
    const m = staffByPhone.get(phoneKeyOf(r.outletMobile) ?? '');
    if (m) add(r.id, { code: 'STAFF_MOBILE', message: `Outlet mobile is the phone of staff member ${who(m)}.` });
    const up = upiPhoneKeyOf(r.upi);
    const u = up ? staffByPhone.get(up) : undefined;
    if (u) add(r.id, { code: 'STAFF_UPI', message: `The UPI ID is the phone number of staff member ${who(u)}.` });
    if (!r.inList) {
      const set = newOutletsByRep.get(r.salesUserId) ?? new Set<string>();
      set.add(r.outletId);
      newOutletsByRep.set(r.salesUserId, set);
    }
    const base = upiNameBaseOf(r.upi);
    if (base) {
      const byBase = upiBasesByRep.get(r.salesUserId) ?? new Map<string, Set<string>>();
      const outlets = byBase.get(base) ?? new Set<string>();
      outlets.add(r.outletId);
      byBase.set(base, outlets);
      upiBasesByRep.set(r.salesUserId, byBase);
    }
  }
  for (const r of rows) {
    const n = newOutletsByRep.get(r.salesUserId)?.size ?? 0;
    if (!r.inList && n >= REP_NOT_IN_LIST_FLAG_MIN) {
      add(r.id, { code: 'REP_MANY_NEW_OUTLETS', message: `This rep redeemed to ${n} outlets that are not in the uploaded list in this campaign.` });
    }
    const base = upiNameBaseOf(r.upi);
    const k = base ? (upiBasesByRep.get(r.salesUserId)?.get(base)?.size ?? 0) : 0;
    if (base && k >= SHARED_UPI_NAME_FLAG_MIN) {
      add(r.id, { code: 'REP_SHARED_UPI_NAME', message: `${k} of this rep's outlets use UPI IDs with the same name (${maskedBase(base)}).` });
    }
  }
  return out;
}
