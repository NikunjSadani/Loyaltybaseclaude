/**
 * Scratch cards — "Login history" (owner 2026-12-09): client types + fetch helpers for
 *   GET /api/scratch/login-history              → backend /v1/scratch/login-history (one page + filters)
 *   GET /api/scratch/login-history/export.xlsx  → every filtered row as Excel
 * (api/src/scratch/logins/*). Head office (CLIENT_ADMIN) + an assumed Gifsy admin only; the server checks the role
 * and the tenant, filters, sorts and pages (so the screen and the Excel always agree). Never throws.
 */
import { call, type FundResult } from '@/lib/fund';

export type LoginSortKey = 'name' | 'employeeId' | 'role' | 'status' | 'lastSignIn' | 'signIns' | 'm0' | 'm1' | 'm2' | 'm3' | 'm4' | 'm5';
export type LoginStatus = 'ACTIVE' | 'INACTIVE' | 'SUSPENDED' | 'PENDING_VERIFICATION' | 'REMOVED' | 'VACANT' | 'LEFT';

export interface LoginHistoryRow {
  userId: string;
  name: string;
  employeeId: string | null;
  roleKey: string;
  roleLabel: string;
  /** e.g. "••••3210" (or "—") — the full mobile never leaves the server. */
  mobileMasked: string;
  status: LoginStatus;
  statusLabel: string;
  /** ISO instant; null = never signed in. */
  lastSignInAt: string | null;
  signIns: number;
  neverSignedIn: boolean;
  /** Aligned with `months` (newest first: this month, last month, …). */
  activeDays: number[];
  activeLast30: number;
}

export interface LoginHistoryPage {
  months: { ym: string; label: string }[];
  rows: LoginHistoryRow[];
  total: number;
  /** Everyone listed — NET of removed / left people while they are hidden. */
  totalPeople: number;
  /** Removed / left people matching role + search (before the two checkboxes): the hide checkbox's "(N)". */
  hiddenLeftCount: number;
  /** Hidden removed / left people who ALSO pass the checkboxes (what un-hiding would add; 0 while shown). */
  hiddenLeftMatchingCount: number;
  page: number;
  pageSize: number;
  roles: { key: string; label: string }[];
  /** Over the role + search + hide-removed/left set (the two checkboxes themselves not applied). */
  counts: { neverSignedIn: number; notActive30: number };
  hiddenVacant: number;
  notActiveDays: number;
  explanation: string;
  /** "Active days are counted from 30 Jun 2026, when tracking started." */
  trackingNote: string;
  trackingStartedOn: string;
  generatedAt: string;
}

export interface LoginFilters {
  role?: string;
  q?: string;
  /** Include removed / left people (the screen's "Hide removed / left people" is on by default ⇒ false). */
  showLeft?: boolean;
  neverSignedIn?: boolean;
  notActive30?: boolean;
  sort?: LoginSortKey;
  dir?: 'asc' | 'desc';
}

const BASE = '/api/scratch/login-history';

/** Query string (blank / false filters dropped). Pure. */
export function loginQuery(f: LoginFilters, extra: { page?: number; pageSize?: number } = {}): string {
  const p = new URLSearchParams();
  if (f.role) p.set('role', f.role);
  if (f.q?.trim()) p.set('q', f.q.trim());
  if (f.showLeft) p.set('showLeft', 'true');
  if (f.neverSignedIn) p.set('neverSignedIn', 'true');
  if (f.notActive30) p.set('notActive30', 'true');
  if (f.sort) p.set('sort', f.sort);
  if (f.dir) p.set('dir', f.dir);
  if (extra.page) p.set('page', String(extra.page));
  if (extra.pageSize) p.set('pageSize', String(extra.pageSize));
  const s = p.toString();
  return s ? `?${s}` : '';
}

async function failureText(res: Response): Promise<string> {
  try {
    const b = (await res.json()) as { error?: unknown; message?: unknown } | null;
    const raw = b?.error ?? b?.message;
    if (typeof raw === 'string' && raw.trim()) return raw;
    if (raw && typeof raw === 'object' && typeof (raw as { message?: unknown }).message === 'string') return (raw as { message: string }).message;
  } catch {
    /* not JSON */
  }
  if (res.status === 403) return "You don't have permission to download this.";
  return `The download failed (error ${res.status}). Please try again.`;
}

export const scratchLoginHistoryApi = {
  list: (f: LoginFilters, page: number, pageSize: number, signal?: AbortSignal): Promise<FundResult<LoginHistoryPage>> => {
    const url = `${BASE}${loginQuery(f, { page, pageSize })}`;
    return signal ? call<LoginHistoryPage>(url, { signal }) : call<LoginHistoryPage>(url);
  },

  /** The Excel (every filtered row) as a Blob + its file name, or the server's reason (never an error page as a file). */
  exportXlsx: async (f: LoginFilters): Promise<FundResult<{ blob: Blob; fileName: string }>> => {
    let res: Response;
    try {
      res = await fetch(`${BASE}/export.xlsx${loginQuery(f)}`);
    } catch {
      return { ok: false, message: "Couldn't reach the server. Check your connection and try again." };
    }
    const type = res.headers?.get?.('content-type') ?? '';
    if (!res.ok || type.includes('application/json')) return { ok: false, status: res.status, message: await failureText(res) };
    const cd = res.headers?.get?.('content-disposition') ?? '';
    const m = /filename="?([^";]+)"?/i.exec(cd);
    return { ok: true, data: { blob: await res.blob(), fileName: m?.[1] ?? 'scratch-login-history.xlsx' } };
  },
};
