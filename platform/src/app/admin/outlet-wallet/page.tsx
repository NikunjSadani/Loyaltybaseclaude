'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { Wallet, Store, Plus, Minus, AlertTriangle } from 'lucide-react';
import { SearchableSelect } from '@/components/ui/searchable-select';
import { TransactionItem } from '@/components/wallet/transaction-item';
import { StatementDownloadButton } from '@/components/wallet/statement-download-button';
import {
  StatementPeriodPicker,
  currentMonthInput,
  statementPickerBounds,
  toMonthKey,
  monthKeyToInput,
  monthInputToKey,
} from '@/components/wallet/statement-period-picker';
import { PayoutSummary, mapStatementRows, type ApiWalletTransaction } from '@/components/wallet/outlet-wallet-view';
import { PayoutStatementRow } from '@/components/wallet/payout-statement-row';
import { formatSignedPoints, negativeBalanceNote } from '@/lib/wallet-negative';
import {
  buildStatementDoc,
  payoutEntryDate,
  type StatementApiResponse,
  type StatementDoc,
} from '@/lib/wallet-statement/statement-model';
import { useAdminSession } from '@/lib/admin-session';
import { formatPoints } from '@/lib/utils';
import type { PayoutLedgerEntry, WalletTransaction } from '@/types';

/* ─── API types (frozen backend contract) ──────────────────────────────────────── */

interface ApiOutletId {
  outletId:   string; // = outletCode
  isActive:   boolean;
  kycStatus:  string;
}

interface ApiSummary {
  outlet:     { outletCode: string; name: string; ownerName: string };
  partnerId:  string | null;
  hasWallet:  boolean;
  wallet: {
    earnedPoints:     number;
    lockedPoints:     number;
    redeemablePoints: number;
    redeemedPoints:   number;
    expiredPoints:    number;
    lifetimeEarned:   number;
    lifetimeRedeemed: number;
    lifetimeExpired:  number;
    currency:         string;
    conversionRate:   number;
    /** Negative wallets only (owner decision 2, 2026-11-19). */
    owedPoints?:       number;
    owedFromReversal?: boolean;
    /** Negative wallets only: an upload deduction is behind the below-zero stretch (field names may be empty). */
    owedFromDeduction?:   boolean;
    owedDeductionFields?: string[];
  };
}

/** A passbook row of GET …/transactions — only its date is read (to find the activity range). */
interface ApiTransactionDate {
  date: string;
}

/** GET …/transactions?page&limit → data.pagination */
interface Pagination {
  page:  number;
  limit: number;
  total: number;
  pages: number;
}

/** Outlet + its default statement period: the first..last month with wallet activity. */
/** The outlet's first..last POINTS month (null when it has no points rows). */
interface ActivityBounds {
  code:     string;
  minMonth: string | null;
  maxMonth: string | null;
}

/** The outlet's ₹ payout ledger (GET …/payouts — the partner /api/partner/payouts shape). */
interface LoadedPayouts {
  code:    string;
  entries: PayoutLedgerEntry[];
}

/** One row of the combined on-screen statement (points + ₹ payouts), like the partner/sales view. */
type PassbookRow =
  | { kind: 'points'; date: Date; tx: WalletTransaction }
  | { kind: 'payout'; date: Date; entry: PayoutLedgerEntry };

const PAYOUTS_ERROR =
  "Couldn't load this outlet's ₹ payouts. The list shows points only, and the statement download is unavailable until they load.";

/** The on-screen statement for one outlet + period (rows NEWEST first). */
interface LoadedStatement {
  key:  string;
  rows: WalletTransaction[];
}

const STATEMENT_ERROR = "Couldn't load this outlet's statement. Please try again.";

function statementUrl(code: string, from: string, to: string): string {
  const params = new URLSearchParams({ from, to });
  return `/api/wallet/admin/outlet/${encodeURIComponent(code)}/statement?${params.toString()}`;
}

/* The on-screen passbook and the download BOTH come from the admin statement route for the
   selected month range — the same single source of truth the partner wallet and the sales outlet
   ledger use (their GET /api/wallet/statement · /api/kyc/:id/ledger/statement), mapped by the
   SAME shared mapper (mapStatementRows → mapApiTransaction: field-name header, raw-narration
   sub-line, upload-deduction text as-is, reversalRef for "Credit reversed" rows). */

/** ₹-equivalent of a POINTS figure: points / conversionRate (Deoleo rate = 1 → 1pt = ₹1). */
function inrEquivalent(points: number, conversionRate: number): string {
  if (!conversionRate || conversionRate <= 0) return '—';
  return `₹${(points / conversionRate).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
}

/* ─── Page ───────────────────────────────────────────────────────────────────── */

export default function OutletWalletPage() {
  const session = useAdminSession();

  // Outlet picker — the whole (assumed) tenant's outlet codes, loaded once.
  const [outletIds,     setOutletIds]     = useState<string[]>([]);
  const [idsLoading,    setIdsLoading]    = useState(true);
  const [idsError,      setIdsError]      = useState<string | null>(null);
  const [selectedCode,  setSelectedCode]  = useState('');

  // Summary
  const [summary,        setSummary]        = useState<ApiSummary | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [summaryError,   setSummaryError]   = useState<string | null>(null);

  // Passbook = the statement for the selected month range (same model as partner / sales).
  // The DEFAULT period is the outlet's whole activity range (first..last active month), like the
  // partner/sales view; once the admin Applies a period of their own it is honoured until Reset
  // or until another outlet is picked (a new outlet always opens on its own full history).
  // Every piece of passbook state is TAGGED with the outlet (and period / reload) it belongs to and
  // only read when the tag matches the current selection — so a stale response or a previous
  // outlet's range/rows/error can never be shown, with no reset-in-effect needed.
  const [summaryCode,  setSummaryCode]  = useState('');
  const [bounds,       setBounds]       = useState<ActivityBounds | null>(null);
  const [boundsError,  setBoundsError]  = useState<{ key: string; message: string } | null>(null);
  const [picked,       setPicked]       = useState<{ code: string; from: string; to: string } | null>(null);
  const [statement,    setStatement]    = useState<LoadedStatement | null>(null);
  const [stmtError,    setStmtError]    = useState<{ key: string; message: string } | null>(null);
  const [payouts,      setPayouts]      = useState<LoadedPayouts | null>(null);
  const [payoutsError, setPayoutsError] = useState<{ key: string; message: string } | null>(null);
  // Bumped after an adjust / on Retry → refetch the activity range + statement.
  const [reloadNonce,  setReloadNonce]  = useState(0);

  // Adjust modal
  const [adjustOpen,     setAdjustOpen]     = useState(false);
  const [adjType,        setAdjType]        = useState<'CREDIT' | 'DEBIT'>('CREDIT');
  const [adjAmount,      setAdjAmount]      = useState('');
  const [adjReason,      setAdjReason]      = useState('');
  const [adjApprovedBy,  setAdjApprovedBy]  = useState('');
  const [adjConfirming,  setAdjConfirming]  = useState(false);
  const [adjSubmitting,  setAdjSubmitting]  = useState(false);
  const [adjMsg,         setAdjMsg]         = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const wallet    = summary?.wallet ?? null;
  const hasWallet = summary?.hasWallet === true && !!summary?.partnerId;

  // Keep the latest selected code in a ref so late async writes (the post-adjust
  // refetch) can detect a since-changed selection and drop stale responses.
  const selectedCodeRef = useRef(selectedCode);
  useEffect(() => { selectedCodeRef.current = selectedCode; }, [selectedCode]);

  const modalRef = useRef<HTMLDivElement>(null);

  // ── Load the outlet id list once ──
  useEffect(() => {
    let ignore = false;
    setIdsError(null);
    (async () => {
      try {
        const res  = await fetch('/api/admin/outlets/ids');
        const json = await res.json();
        if (ignore) return;
        if (json.success && Array.isArray(json.data?.outlets)) {
          const codes = (json.data.outlets as ApiOutletId[])
            .map((o) => o.outletId)
            .filter(Boolean)
            .sort((a, b) => a.localeCompare(b));
          setOutletIds(codes);
        } else {
          setIdsError(json.error ?? 'Could not load the outlet list.');
        }
      } catch (e) {
        if (!ignore) setIdsError(e instanceof Error ? e.message : 'Could not load the outlet list.');
      } finally {
        if (!ignore) setIdsLoading(false);
      }
    })();
    return () => { ignore = true; };
  }, []);

  // ── Fetch summary when the selected outlet changes ──
  useEffect(() => {
    if (!selectedCode) {
      setSummary(null);
      setSummaryError(null);
      return;
    }
    let ignore = false;
    setSummaryLoading(true);
    setSummaryError(null);
    setSummary(null);
    (async () => {
      try {
        const res  = await fetch(`/api/wallet/admin/outlet/${encodeURIComponent(selectedCode)}/summary`);
        const json = await res.json();
        if (ignore) return;
        if (json.success && json.data) {
          setSummary(json.data as ApiSummary);
          setSummaryCode(selectedCode);
        } else {
          setSummaryError(json.error ?? 'Failed to load wallet summary.');
        }
      } catch (e) {
        if (!ignore) setSummaryError(e instanceof Error ? e.message : 'Network error');
      } finally {
        if (!ignore) setSummaryLoading(false);
      }
    })();
    return () => { ignore = true; };
  }, [selectedCode]);

  // ── Activity range (the DEFAULT statement period) ──
  // The outlet's first..last active month, read from the two ends of the passbook
  // (`…/transactions`, 1 row per page): the newest row and the oldest row. min/max of the two
  // dates, so it does not depend on the passbook's sort order. No wallet (pre-KYC) or no rows →
  // the current month (never a hardcoded date), exactly like the partner/sales view.
  const summaryLoaded = summary !== null && summaryCode === selectedCode;
  const boundsKey     = `${selectedCode}|${reloadNonce}`;
  useEffect(() => {
    // Pre-KYC (no wallet) needs no fetch — its default period is derived below.
    if (!selectedCode || !summaryLoaded || !hasWallet) return;
    let ignore = false;
    const key = `${selectedCode}|${reloadNonce}`;
    const pageOf = async (pageNum: number) => {
      const params = new URLSearchParams({ page: String(pageNum), limit: '1' });
      const res  = await fetch(`/api/wallet/admin/outlet/${encodeURIComponent(selectedCode)}/transactions?${params.toString()}`);
      const json = await res.json();
      if (!json?.success || !json.data) throw new Error(json?.error ?? 'Failed to load passbook.');
      return {
        rows:       (json.data.transactions ?? []) as ApiTransactionDate[],
        pagination: (json.data.pagination ?? null) as Pagination | null,
      };
    };
    (async () => {
      try {
        const first = await pageOf(1);
        const total = first.pagination?.total ?? first.rows.length;
        const dates = first.rows.map((r) => r.date);
        if (total > 1) dates.push(...(await pageOf(total)).rows.map((r) => r.date));
        if (ignore) return;
        const keys = dates.map((d) => toMonthKey(new Date(d))).filter((k) => Number.isFinite(k));
        setBounds(
          keys.length === 0
            ? { code: selectedCode, minMonth: null, maxMonth: null }
            : { code: selectedCode, minMonth: monthKeyToInput(Math.min(...keys)), maxMonth: monthKeyToInput(Math.max(...keys)) },
        );
      } catch (e) {
        if (!ignore) setBoundsError({ key, message: e instanceof Error ? e.message : 'Network error' });
      }
    })();
    return () => { ignore = true; };
  }, [selectedCode, summaryLoaded, hasWallet, reloadNonce]);

  // ── The outlet's ₹ payout ledger (all periods; filtered to the range below, like partner/sales) ──
  // Fetched per outlet for EVERY outlet (a payout-only / pre-KYC outlet can still have payouts).
  const payoutsKey = `${selectedCode}|${reloadNonce}`;
  useEffect(() => {
    if (!selectedCode || !summaryLoaded) return;
    let ignore = false;
    const key = `${selectedCode}|${reloadNonce}`;
    (async () => {
      try {
        const res  = await fetch(`/api/wallet/admin/outlet/${encodeURIComponent(selectedCode)}/payouts`);
        const json = await res.json();
        if (ignore) return;
        if (res.ok && json?.success && Array.isArray(json.data?.payouts)) {
          setPayouts({ code: selectedCode, entries: json.data.payouts as PayoutLedgerEntry[] });
        } else {
          setPayoutsError({ key, message: json?.error ? `${PAYOUTS_ERROR} (${json.error})` : PAYOUTS_ERROR });
        }
      } catch {
        if (!ignore) setPayoutsError({ key, message: PAYOUTS_ERROR });
      }
    })();
    return () => { ignore = true; };
  }, [selectedCode, summaryLoaded, reloadNonce]);

  // This outlet's payouts (the last loaded set stays in use while a reload is in flight).
  const outletPayouts    = payouts && payouts.code === selectedCode ? payouts.entries : null;
  const payoutsErrMsg    = payoutsError && payoutsError.key === payoutsKey ? payoutsError.message : null;
  const payoutsSettled   = outletPayouts !== null || payoutsErrMsg !== null;
  // Non-FAILED payouts with their statement date — the SAME rule as the partner/sales statement.
  const datedPayouts = (outletPayouts ?? [])
    .filter((p) => p.status !== 'FAILED')
    .map((p) => ({ entry: p, date: payoutEntryDate(p) }));

  // The DEFAULT period = first..last active month across points AND payouts (partner/sales:
  // min/max over the combined history), the current month when there is no activity at all.
  // While a reload re-reads it, the outlet's last known range stays in use (no flicker).
  const currentMonth = currentMonthInput();
  const pointsBounds: ActivityBounds | null =
    !summaryLoaded ? null
    : !hasWallet   ? { code: selectedCode, minMonth: null, maxMonth: null }
    : bounds && bounds.code === selectedCode ? bounds
    : null;
  const boundsReady = pointsBounds !== null && payoutsSettled;
  const activityMonths = [
    ...(pointsBounds?.minMonth ? [pointsBounds.minMonth] : []),
    ...(pointsBounds?.maxMonth ? [pointsBounds.maxMonth] : []),
    ...datedPayouts.map((d) => monthKeyToInput(toMonthKey(d.date))),
  ].sort();
  const minMonth    = activityMonths[0] ?? currentMonth;
  const maxMonth    = activityMonths[activityMonths.length - 1] ?? currentMonth;
  const myPick      = picked && picked.code === selectedCode ? picked : null;
  const activeFrom  = myPick ? myPick.from : minMonth;
  const activeTo    = myPick ? myPick.to   : maxMonth;
  const { pickerMin, pickerMax } = statementPickerBounds(minMonth, maxMonth);
  const statementKey = `${selectedCode}|${activeFrom}|${activeTo}|${reloadNonce}`;

  // ── The statement for [activeFrom..activeTo] — the on-screen passbook ──
  useEffect(() => {
    if (!selectedCode || !boundsReady) return;
    let ignore = false;
    const key = `${selectedCode}|${activeFrom}|${activeTo}|${reloadNonce}`;
    (async () => {
      try {
        const res  = await fetch(statementUrl(selectedCode, activeFrom, activeTo));
        const json = await res.json();
        if (ignore) return;
        if (res.ok && json?.success && Array.isArray(json.data?.rows)) {
          setStatement({ key, rows: mapStatementRows(json.data.rows as ApiWalletTransaction[]) });
        } else {
          setStmtError({ key, message: json?.error ?? STATEMENT_ERROR });
        }
      } catch (e) {
        if (!ignore) setStmtError({ key, message: e instanceof Error && e.message ? e.message : STATEMENT_ERROR });
      }
    })();
    return () => { ignore = true; };
  }, [selectedCode, boundsReady, activeFrom, activeTo, reloadNonce]);

  // Only ever render rows that belong to the CURRENT outlet + period.
  const stmtRows    = statement && statement.key === statementKey ? statement.rows : null;
  const txError     =
    (boundsError && boundsError.key === boundsKey ? boundsError.message : null)
    ?? (stmtError && stmtError.key === statementKey ? stmtError.message : null);
  const txLoading   = !txError && (stmtRows === null || !payoutsSettled);

  // The combined on-screen statement — points rows for the period + ₹ payouts dated in the period,
  // newest first (stable sort keeps same-instant points in reverse-chain order), like partner/sales.
  const fromKey = monthInputToKey(activeFrom);
  const toKey   = monthInputToKey(activeTo);
  const passbookRows: PassbookRow[] = [
    ...(stmtRows ?? []).map((tx): PassbookRow => ({ kind: 'points', date: new Date(tx.createdAt), tx })),
    ...datedPayouts
      .filter((d) => { const k = toMonthKey(d.date); return k >= fromKey && k <= toKey; })
      .map((d): PassbookRow => ({ kind: 'payout', date: d.date, entry: d.entry })),
  ].sort((a, b) => +b.date - +a.date);
  const showPayoutCard = datedPayouts.length > 0;

  /* Download: the FULL statement for the selected range from the SAME admin route, built by the
     SHARED statement model (points rows + this outlet's ₹ payouts in the range, merged) and rendered
     by the shared Excel/PDF renderers (via the shared button) — so the file matches the partner /
     sales downloads. Refuses (the button shows its error) rather than build a points-only file when
     the payouts are not loaded. Points fetched fresh at click time; payouts are the page's set. */
  const loadStatementDoc = useCallback(async (
    code: string, from: string, to: string, fallbackName: string, outletPayoutEntries: PayoutLedgerEntry[] | null,
  ): Promise<StatementDoc> => {
    if (!outletPayoutEntries) throw new Error('payouts not loaded');
    const res  = await fetch(statementUrl(code, from, to));
    const json = await res.json();
    if (!res.ok || !json?.success || !Array.isArray(json.data?.rows)) throw new Error('statement unavailable');
    const api = json.data as StatementApiResponse & { outletCode?: string; outletName?: string | null };
    // Name and code on the document must be the SAME outlet: refuse a response for another outlet.
    if (typeof api.outletCode === 'string' && api.outletCode && api.outletCode !== code) {
      throw new Error('statement outlet mismatch');
    }
    const outletName = typeof api.outletName === 'string' && api.outletName.trim() ? api.outletName : fallbackName;
    return buildStatementDoc(api, outletPayoutEntries, { outletName, outletCode: code, from, to });
  }, []);

  // ── Re-fetch summary + the statement after a successful adjust ──
  // Guarded against a since-changed selection so a late response can't paint
  // outlet A's numbers while the picker now shows outlet B.
  const refetchAfterAdjust = useCallback(async (code: string) => {
    // Summary
    setSummaryLoading(true);
    try {
      const res  = await fetch(`/api/wallet/admin/outlet/${encodeURIComponent(code)}/summary`);
      const json = await res.json();
      if (selectedCodeRef.current === code && json.success && json.data) {
        setSummary(json.data as ApiSummary);
      }
    } catch { /* keep prior summary on transient error */ }
    finally {
      if (selectedCodeRef.current === code) setSummaryLoading(false);
    }
    // Statement — re-read the activity range (the adjust is the newest entry, so the default
    // period may now reach this month) and the rows for the period; the effects are keyed on the
    // selection, so a since-changed outlet is never painted.
    if (selectedCodeRef.current !== code) return;
    setReloadNonce((n) => n + 1);
  }, []);

  // ── Adjust modal helpers ──
  const amountNum  = Number(adjAmount);
  const amountValid = Number.isInteger(amountNum) && amountNum > 0;
  const reasonValid = adjReason.trim().length > 0;
  const approvedByValid = adjApprovedBy.trim().length > 0;
  // Client-side heads-up only — the backend is the source of truth for DEBIT.
  const debitExceeds =
    adjType === 'DEBIT' && amountValid && wallet != null && amountNum > wallet.redeemablePoints;
  const formValid = amountValid && reasonValid && approvedByValid;

  const closeAdjust = useCallback(() => {
    setAdjustOpen(false);
    setAdjConfirming(false);
    setAdjSubmitting(false);
  }, []);

  function openAdjust() {
    setAdjType('CREDIT');
    setAdjAmount('');
    setAdjReason('');
    setAdjApprovedBy(session.name || '');
    setAdjConfirming(false);
    setAdjSubmitting(false);
    setAdjMsg(null);
    setAdjustOpen(true);
  }

  // Modal a11y: focus into the dialog on open, Esc to close, simple focus trap,
  // and focus restored to the trigger on close.
  useEffect(() => {
    if (!adjustOpen) return;
    const prevFocus = document.activeElement as HTMLElement | null;
    const node = modalRef.current;
    const selector =
      'button:not([disabled]), [href], input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';
    // Focus the first field of the dialog once mounted.
    window.requestAnimationFrame(() => {
      node?.querySelector<HTMLElement>(selector)?.focus();
    });
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeAdjust();
        return;
      }
      if (e.key === 'Tab' && node) {
        const list = Array.from(node.querySelectorAll<HTMLElement>(selector));
        if (list.length === 0) return;
        const first = list[0];
        const last = list[list.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    }
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      prevFocus?.focus?.();
    };
  }, [adjustOpen, adjConfirming, adjMsg, closeAdjust]);

  async function submitAdjust() {
    if (adjSubmitting) return; // reentrancy guard on a money write
    if (!summary?.partnerId || !formValid) return;
    const code = summary.outlet.outletCode;
    setAdjSubmitting(true);
    setAdjMsg(null);
    try {
      const res = await fetch('/api/wallet/adjust', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          partnerId:  summary.partnerId,
          amount:     amountNum,
          type:       adjType,
          reason:     adjReason.trim(),
          approvedBy: adjApprovedBy.trim(),
        }),
      });
      const json = await res.json();
      if (!json.success) {
        setAdjMsg({ type: 'err', text: json.error ?? 'Failed to adjust balance.' });
        setAdjConfirming(false);
      } else {
        const newBal = json.data?.newBalance;
        setAdjMsg({
          type: 'ok',
          text: `Balance adjusted. New redeemable balance: ${
            typeof newBal === 'number' ? `${formatPoints(newBal)} pts` : String(newBal ?? '—')
          }.`,
        });
        await refetchAfterAdjust(code);
      }
    } catch (e) {
      setAdjMsg({ type: 'err', text: e instanceof Error ? e.message : 'Network error' });
      setAdjConfirming(false);
    } finally {
      setAdjSubmitting(false);
    }
  }

  const disabledAdjustReason = !hasWallet
    ? 'This outlet has no wallet yet (KYC not approved)'
    : undefined;

  return (
    <div className="max-w-4xl mx-auto space-y-6">
      {/* Header */}
      <div className="flex items-center gap-3">
        <Wallet className="w-5 h-5 text-[var(--brand-primary)]" />
        <div>
          <h2 className="text-lg font-bold text-gray-900">Outlet Wallet</h2>
          <p className="text-xs text-gray-500">
            View an outlet&apos;s points balance and passbook, and make an owner-only manual adjustment.
          </p>
        </div>
      </div>

      {/* Outlet picker */}
      <div className="bg-white rounded-xl border border-gray-200 p-4 space-y-2">
        <label htmlFor="outlet-wallet-picker" className="text-xs font-medium text-gray-600">
          Outlet
        </label>
        <SearchableSelect
          value={selectedCode}
          onChange={(code) => { setPicked(null); setSelectedCode(code); }}
          options={outletIds}
          placeholder={idsLoading ? 'Loading outlets…' : 'Search by outlet code…'}
          disabled={idsLoading}
          testIdPrefix="outlet-wallet-picker"
          aria-label="Outlet"
          className="w-full rounded-lg border border-gray-300 px-3 py-2.5 text-sm text-gray-900 placeholder:text-gray-400 focus:outline-none focus:ring-2 focus:border-[var(--brand-primary)] focus:ring-[var(--brand-primary)]/20 transition-colors"
        />
        {idsError && (
          <p className="text-[11px] text-red-600">{idsError}</p>
        )}
      </div>

      {/* Nothing selected */}
      {!selectedCode && (
        <div className="bg-gray-50 border border-dashed border-gray-300 rounded-xl p-10 text-center">
          <Store className="w-8 h-8 text-gray-300 mx-auto mb-3" />
          <p className="text-sm text-gray-500">Pick an outlet to view its points wallet.</p>
        </div>
      )}

      {/* Summary loading */}
      {selectedCode && summaryLoading && (
        <div className="bg-gray-50 border border-gray-200 rounded-xl p-10 text-center" role="status" aria-live="polite">
          <p className="text-sm text-gray-500 animate-pulse">Loading wallet…</p>
        </div>
      )}

      {/* Summary error (e.g. 404 outlet not in this tenant) */}
      {selectedCode && !summaryLoading && summaryError && (
        <div className="bg-red-50 border border-red-200 rounded-xl p-6 flex items-start gap-3" role="alert">
          <AlertTriangle className="w-5 h-5 text-red-500 shrink-0 mt-0.5" />
          <div>
            <p className="text-sm font-semibold text-red-700">Could not load this outlet&apos;s wallet</p>
            <p className="text-xs text-red-600 mt-1">{summaryError}</p>
          </div>
        </div>
      )}

      {/* Summary loaded */}
      {selectedCode && !summaryLoading && summary && (
        <>
          {/* Outlet identity + adjust button */}
          <div className="bg-white rounded-xl border border-gray-200 p-4 flex items-start justify-between gap-4 flex-wrap">
            <div>
              <p className="text-sm font-semibold text-gray-900">{summary.outlet.name || '—'}</p>
              <p className="text-xs text-gray-500 mt-0.5 font-mono">{summary.outlet.outletCode}</p>
              <p className="text-xs text-gray-500 mt-0.5">Owner: {summary.outlet.ownerName || '—'}</p>
            </div>
            <button
              type="button"
              onClick={openAdjust}
              disabled={!hasWallet}
              title={disabledAdjustReason}
              aria-label="Adjust balance"
              aria-disabled={!hasWallet}
              className="flex items-center gap-2 px-4 py-2 bg-[var(--brand-primary)] text-white rounded-xl text-sm font-semibold hover:bg-[var(--brand-primary-dark)] transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <Wallet className="w-4 h-4" />
              Adjust balance
            </button>
          </div>

          {/* No wallet (pre-KYC) */}
          {!hasWallet && (
            <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 flex items-start gap-3">
              <AlertTriangle className="w-5 h-5 text-amber-500 shrink-0 mt-0.5" />
              <div>
                <p className="text-sm font-semibold text-amber-800">This outlet has no wallet yet</p>
                <p className="text-xs text-amber-700 mt-1">
                  A wallet is created once KYC is approved. There is no balance to view or adjust.
                </p>
              </div>
            </div>
          )}

          {/* Balance */}
          {hasWallet && wallet && (
            <>
              {/* Headline: available-to-redeem + ₹-equivalent */}
              <div className="bg-white rounded-xl border border-gray-200 p-5">
                <p className="text-[11px] font-semibold text-gray-400 uppercase tracking-wide">Available to redeem</p>
                <p
                  data-testid="admin-available-to-redeem"
                  className={`text-3xl font-bold mt-1 break-words ${wallet.redeemablePoints < 0 ? 'text-amber-700' : 'text-gray-900'}`}
                >
                  {formatSignedPoints(wallet.redeemablePoints)}{' '}
                  <span className="text-base font-medium text-gray-400">pts</span>
                </p>
                {wallet.redeemablePoints < 0 ? (
                  // Owner decision 2 (2026-11-19): a negative balance shown as it is, with what it means — never a ₹ value.
                  <p data-testid="admin-negative-balance-note" className="text-xs text-amber-700 mt-1">
                    {negativeBalanceNote(
                      {
                        redeemable: wallet.redeemablePoints,
                        owedPoints: wallet.owedPoints,
                        owedFromReversal: wallet.owedFromReversal,
                        owedFromDeduction: wallet.owedFromDeduction,
                        owedDeductionFields: wallet.owedDeductionFields,
                      },
                      'staff',
                    )}
                  </p>
                ) : (
                  <p className="text-xs text-gray-500 mt-1">
                    ≈ {inrEquivalent(wallet.redeemablePoints, wallet.conversionRate)} redeemable value
                    {wallet.conversionRate > 0 ? ` · ${wallet.conversionRate} pt/₹` : ''}
                  </p>
                )}
              </div>

              {/* Full bucket breakdown */}
              <div className="bg-white rounded-xl border border-gray-200 p-4">
                <p className="text-[11px] font-semibold text-gray-400 uppercase tracking-wide mb-3">Balance detail</p>
                <dl className="grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-3 text-xs">
                  {([
                    ['Earned (current)',  wallet.earnedPoints],
                    ['Available to redeem', wallet.redeemablePoints],
                    ['On hold (locked)',  wallet.lockedPoints],
                    ['Redeemed',          wallet.redeemedPoints],
                    ['Expired',           wallet.expiredPoints],
                    ['Lifetime earned',   wallet.lifetimeEarned],
                    ['Lifetime redeemed', wallet.lifetimeRedeemed],
                    ['Lifetime expired',  wallet.lifetimeExpired],
                  ] as const).map(([label, value]) => (
                    <div key={label}>
                      <dt className="text-gray-400">{label}</dt>
                      <dd className="text-sm font-semibold text-gray-800 mt-0.5">{formatSignedPoints(value)} pts</dd>
                    </div>
                  ))}
                </dl>
              </div>
            </>
          )}

          {/* ₹ payout card — the SAME PayoutSummary the partner wallet / sales ledger show, drawn
              when this outlet has payout entries (lifetime + last-month PAID, gift notes). */}
          {showPayoutCard && <PayoutSummary payouts={outletPayouts ?? []} />}

          {/* Passbook = the COMBINED statement (points + ₹ payouts) for the selected month range.
              Shown for every outlet: a pre-KYC outlet gets the backend's empty points statement. */}
          <div data-testid="admin-passbook" className="bg-white rounded-2xl border border-gray-100 overflow-hidden">
            <div
              data-testid="admin-statement-controls"
              className="px-4 py-3 border-b border-gray-50 flex items-center justify-between gap-2 flex-wrap"
            >
              <div className="flex items-baseline gap-2">
                <p className="text-[11px] font-semibold text-gray-400 uppercase tracking-wide">Statement</p>
                {!txLoading && !txError && (
                  <span data-testid="admin-passbook-count" className="text-[10px] text-gray-400">{passbookRows.length} entries</span>
                )}
              </div>
              <div className="flex items-center gap-2">
                {/* Download → Excel / PDF of the FULL statement (points + ₹ payouts) for the period.
                    Disabled when the period is empty, and when the payouts could not be loaded. */}
                <StatementDownloadButton
                  disabled={txLoading || !!txError || outletPayouts === null || passbookRows.length === 0}
                  loadDoc={() => loadStatementDoc(selectedCode, activeFrom, activeTo, summary.outlet.name || selectedCode, outletPayouts)}
                  fileBase={`wallet-statement-${selectedCode}-${activeFrom}_${activeTo}`}
                />
                {/* Month range (From / To) — the SAME picker as the partner wallet + sales ledger */}
                <StatementPeriodPicker
                  key={selectedCode}
                  activeFrom={activeFrom}
                  activeTo={activeTo}
                  pickerMin={pickerMin}
                  pickerMax={pickerMax}
                  resetFrom={minMonth}
                  resetTo={maxMonth}
                  disabled={!boundsReady}
                  onReset={() => setPicked(null)}
                  onApply={(from, to) => setPicked({ code: selectedCode, from, to })}
                />
              </div>
            </div>

            {/* Payouts failed → said loudly (never a silent points-only list / file) + Retry. */}
            {payoutsErrMsg && !txError && (
              <div data-testid="admin-payouts-error" className="px-4 py-3 flex items-start gap-3 bg-red-50 border-b border-red-100" role="alert">
                <AlertTriangle className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
                <div className="space-y-2">
                  <p className="text-xs text-red-700">{payoutsErrMsg}</p>
                  <button
                    type="button"
                    onClick={() => setReloadNonce((n) => n + 1)}
                    className="px-3 py-1.5 text-xs font-medium border border-red-200 bg-white text-red-700 rounded-lg hover:bg-red-50 transition-colors"
                  >
                    Retry
                  </button>
                </div>
              </div>
            )}

            {txLoading ? (
              <p className="px-4 py-10 text-center text-sm text-gray-500 animate-pulse" role="status" aria-live="polite">
                Loading statement…
              </p>
            ) : txError ? (
              <div className="px-4 py-8 flex items-start gap-3" role="alert">
                <AlertTriangle className="w-5 h-5 text-red-500 shrink-0 mt-0.5" />
                <div className="space-y-2">
                  <p className="text-xs text-red-600">{txError}</p>
                  {payoutsErrMsg && <p className="text-xs text-red-600">{payoutsErrMsg}</p>}
                  <button
                    type="button"
                    onClick={() => setReloadNonce((n) => n + 1)}
                    className="px-3 py-1.5 text-xs font-medium border border-gray-200 text-gray-600 rounded-lg hover:bg-gray-50 transition-colors"
                  >
                    Retry
                  </button>
                </div>
              </div>
            ) : passbookRows.length === 0 ? (
              <div className="flex flex-col items-center gap-2 py-12">
                <Wallet className="h-8 w-8 text-gray-200" />
                <p className="text-sm text-gray-400">No transactions for this period.</p>
              </div>
            ) : (
              <div className="divide-y divide-gray-50 px-4">
                {passbookRows.map((r) => {
                  if (r.kind === 'payout') return <PayoutStatementRow key={`pay-${r.entry.id}`} entry={r.entry} />;
                  const tx = r.tx;
                  return <TransactionItem key={tx.id} transaction={tx} showReversalRef />;
                })}
              </div>
            )}
          </div>
        </>
      )}

      {/* Adjust modal */}
      {adjustOpen && summary && (
        <div
          className="fixed inset-0 bg-black/40 backdrop-blur-sm z-50 flex items-center justify-center p-4"
          onClick={(e) => { if (e.target === e.currentTarget) closeAdjust(); }}
        >
          <div
            ref={modalRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="adjust-modal-title"
            className="bg-white rounded-2xl shadow-2xl max-w-md w-full p-6 space-y-4 max-h-[90vh] overflow-y-auto"
          >
            <div className="flex items-center justify-between">
              <h3 id="adjust-modal-title" className="font-bold text-gray-900">Adjust wallet balance</h3>
              <button
                onClick={closeAdjust}
                aria-label="Close"
                className="text-gray-400 hover:text-gray-700 text-lg leading-none"
              >
                ×
              </button>
            </div>

            {/* Read-only target summary */}
            <div className="bg-gray-50 rounded-xl p-4 text-xs space-y-1">
              <div className="flex justify-between">
                <span className="text-gray-500">Outlet</span>
                <span className="font-medium text-gray-800">{summary.outlet.name || summary.outlet.outletCode}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-gray-500">Outlet code</span>
                <span className="font-mono font-medium text-gray-800">{summary.outlet.outletCode}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-gray-500">Available to redeem</span>
                <span className="font-medium text-gray-800">
                  {wallet ? `${formatPoints(wallet.redeemablePoints)} pts` : '—'}
                </span>
              </div>
            </div>

            {adjMsg && (
              <div
                role={adjMsg.type === 'err' ? 'alert' : 'status'}
                className={`rounded-xl px-4 py-3 text-xs ${adjMsg.type === 'ok' ? 'bg-emerald-50 text-emerald-700' : 'bg-red-50 text-red-700'}`}
              >
                {adjMsg.text}
              </div>
            )}

            {/* Success state — only a Close button */}
            {adjMsg?.type === 'ok' ? (
              <div className="flex justify-end pt-1">
                <button
                  onClick={closeAdjust}
                  className="px-4 py-2.5 bg-[var(--brand-primary)] text-white rounded-xl text-sm font-semibold hover:bg-[var(--brand-primary-dark)]"
                >
                  Done
                </button>
              </div>
            ) : !adjConfirming ? (
              /* ── Phase 1: form ── */
              <>
                {/* Type — segmented control */}
                <div className="space-y-2">
                  <span className="text-xs font-medium text-gray-700 block" id="adjust-type-label">Adjustment type</span>
                  <div className="flex gap-2" role="group" aria-labelledby="adjust-type-label">
                    {([
                      { v: 'CREDIT', label: 'Credit (add points)', icon: <Plus className="w-3.5 h-3.5" /> },
                      { v: 'DEBIT',  label: 'Debit (remove points)',  icon: <Minus className="w-3.5 h-3.5" /> },
                    ] as const).map((opt) => (
                      <button
                        key={opt.v}
                        type="button"
                        aria-pressed={adjType === opt.v}
                        onClick={() => setAdjType(opt.v)}
                        className={`flex-1 flex items-center justify-center gap-1.5 py-2 rounded-lg text-xs font-semibold border transition-all ${
                          adjType === opt.v
                            ? opt.v === 'CREDIT'
                              ? 'bg-emerald-600 text-white border-emerald-600'
                              : 'bg-red-500 text-white border-red-500'
                            : 'bg-white text-gray-600 border-gray-200 hover:border-gray-300'
                        }`}
                      >
                        {opt.icon}
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Amount */}
                <div className="space-y-2">
                  <label htmlFor="adjust-amount" className="text-xs font-medium text-gray-700">
                    Amount (whole points)
                  </label>
                  <input
                    id="adjust-amount"
                    type="number"
                    inputMode="numeric"
                    min={1}
                    step={1}
                    value={adjAmount}
                    onChange={(e) => setAdjAmount(e.target.value)}
                    className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/30"
                  />
                  {adjAmount !== '' && !amountValid && (
                    <p className="text-[11px] text-red-600">Enter a whole number of points greater than 0.</p>
                  )}
                  {debitExceeds && (
                    <p className="text-[11px] text-amber-600">
                      Amount exceeds the {wallet ? formatPoints(wallet.redeemablePoints) : ''} pts available to
                      redeem — the backend will reject this debit.
                    </p>
                  )}
                </div>

                {/* Reason */}
                <div className="space-y-2">
                  <label htmlFor="adjust-reason" className="text-xs font-medium text-gray-700">Reason</label>
                  <textarea
                    id="adjust-reason"
                    value={adjReason}
                    onChange={(e) => setAdjReason(e.target.value)}
                    rows={2}
                    placeholder="Why is this manual adjustment being made?"
                    className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/30 resize-none"
                  />
                </div>

                {/* Approved by */}
                <div className="space-y-2">
                  <label htmlFor="adjust-approved-by" className="text-xs font-medium text-gray-700">Approved by</label>
                  <input
                    id="adjust-approved-by"
                    type="text"
                    value={adjApprovedBy}
                    onChange={(e) => setAdjApprovedBy(e.target.value)}
                    placeholder="Your name"
                    className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/30"
                  />
                </div>

                <div className="flex gap-3 pt-2">
                  <button
                    onClick={() => setAdjConfirming(true)}
                    disabled={!formValid}
                    className="flex-1 py-2.5 bg-[var(--brand-primary)] text-white rounded-xl text-sm font-semibold hover:bg-[var(--brand-primary-dark)] disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    Review
                  </button>
                  <button
                    onClick={closeAdjust}
                    className="px-4 py-2.5 border border-gray-300 rounded-xl text-sm text-gray-600 hover:bg-gray-50"
                  >
                    Cancel
                  </button>
                </div>
              </>
            ) : (
              /* ── Phase 2: confirm ── */
              <>
                <div className="rounded-xl border border-gray-200 px-4 py-3 text-sm text-gray-800">
                  <p>
                    <strong className={adjType === 'CREDIT' ? 'text-emerald-700' : 'text-red-600'}>
                      {adjType === 'CREDIT' ? 'Credit' : 'Debit'} {formatPoints(amountNum)} points
                    </strong>{' '}
                    {adjType === 'CREDIT' ? 'to' : 'from'}{' '}
                    <strong>{summary.outlet.name || summary.outlet.outletCode}</strong> ({summary.outlet.outletCode})?
                  </p>
                  <p className="text-xs text-gray-500 mt-1.5">Reason: {adjReason.trim()}</p>
                  <p className="text-xs text-gray-500 mt-0.5">Approved by: {adjApprovedBy.trim()}</p>
                </div>

                {debitExceeds && (
                  <div className="rounded-xl bg-amber-50 border border-amber-200 px-4 py-2.5 text-[11px] text-amber-700">
                    This debit exceeds the {wallet ? formatPoints(wallet.redeemablePoints) : ''} pts available to
                    redeem and will be rejected by the backend.
                  </div>
                )}

                <div className="flex items-start gap-2 rounded-xl bg-gray-50 px-4 py-2.5 text-[11px] text-gray-500">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-px text-gray-400" />
                  <span>This posts a permanent entry to the outlet&apos;s wallet ledger and cannot be undone from here.</span>
                </div>

                <div className="flex gap-3 pt-1">
                  <button
                    onClick={submitAdjust}
                    disabled={adjSubmitting}
                    className="flex-1 py-2.5 bg-[var(--brand-primary)] text-white rounded-xl text-sm font-semibold hover:bg-[var(--brand-primary-dark)] disabled:opacity-50"
                  >
                    {adjSubmitting ? 'Submitting…' : 'Confirm & submit'}
                  </button>
                  <button
                    onClick={() => setAdjConfirming(false)}
                    disabled={adjSubmitting}
                    className="px-4 py-2.5 border border-gray-300 rounded-xl text-sm text-gray-600 hover:bg-gray-50 disabled:opacity-50"
                  >
                    Back
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
