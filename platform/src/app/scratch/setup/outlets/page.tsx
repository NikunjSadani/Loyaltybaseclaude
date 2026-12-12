'use client';

/**
 * /scratch/setup/outlets — the campaign outlet list (WP-W2; SCRATCH-CARD-MODULE-DESIGN §5.1 / §7.1). Gifsy admins reach
 * it under Setup; the brand's CLIENT_ADMIN reaches the SAME page at /scratch/outlets ("Outlet list" — owner 2026-12-07;
 * that route re-exports this one). The API re-checks role (GIFSY_ADMIN + CLIENT_ADMIN) + tenant + module flag.
 * Campaign choices: a Gifsy admin reads the Setup campaign list (GET /scratch/setup/campaigns — Gifsy-only); a client
 * admin uses the brand's campaigns from /scratch/me (the same tenant-wide list), and is never pointed at Gifsy's Setup.
 *
 * Flow: pick campaign → download template → choose file → Preview (every row classified; EVERY rejected and conflict
 * row shown with its reason; warnings shown) → Confirm (the same file + previewId) → result incl. "not applied" rows
 * (downloadable, formula-injection-safe .xlsx). On screen each not-applied / warnings table shows at most
 * ON_SCREEN_ROW_CAP rows with a loud "showing N of M — use Download" note; the Download always has every row. A stale preview (a newer file previewed elsewhere) → preview again.
 * Built from components/ui (D24 restyle via the shell's `.scratch-theme`).
 * List: the search is debounced and only the answer to the LATEST request is shown (an older, slower answer for a
 * previous search / campaign is dropped); switching campaign clears the old campaign's rows at once.
 * "Outlet beats + ISR mapping" (per-client switch, owner 2026-12-07 — Pladis): when the API says `mappingEnabled`, the
 * preview and the list show Beat + ISR, and an outlet a rep added WITHOUT an ID shows "— (new, no ID yet)" plus its
 * "New outlet ref" (head office puts it in the upload's "New outlet ref" column to give it its real ID). Off ⇒ as before.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Download, FileSpreadsheet, Upload } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { Modal } from '@/components/ui/modal';
import * as XLSX from 'xlsx';
import { aoaToSheetSafe } from '@/lib/xlsx-safe';
import { getStoredUser } from '@/lib/auth-client';
import { useScratchMe } from '@/lib/scratch/me';
import {
  buildNotAppliedWorkbook,
  scratchOutletsApi,
  type ScratchCampaignOption,
  type ScratchOutletConfirmResult,
  type ScratchOutletList,
  type ScratchOutletListFilter,
  type ScratchOutletPreview,
  type ScratchOutletPreviewRow,
  type ScratchOutletMobileChange,
  type ScratchOutletUploadSummary,
  type ScratchOutletDuplicates,
  type ScratchOutletListRow,
  type ScratchTdsCarriedOver,
  outletIdLabel,
  outletListLabel,
} from '@/lib/scratch/outlets';
import { isIdentityChanged } from '@/lib/page-identity';

type NotApplied = { rowNumber: number; outletCode: string; kind?: string; reasons: string[] };

export const SEARCH_DEBOUNCE_MS = 300;

function downloadNotApplied(
rows: NotApplied[], name: string) {
  const buf = buildNotAppliedWorkbook(rows);
  const url = URL.createObjectURL(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function ErrorBox({ children }: { children: React.ReactNode }) {
  return (
    <div role="alert" className="flex gap-2 items-start rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
      <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
      <div>{children}</div>
    </div>
  );
}

function Count({ label, value, tone, testId }: { label: string; value: number; tone?: 'danger' | 'warning' | 'success'; testId: string }) {
  const color = tone === 'danger' && value ? 'text-red-700' : tone === 'warning' && value ? 'text-amber-700' : tone === 'success' ? 'text-green-700' : 'text-gray-900';
  return (
    <div className="rounded-lg border border-gray-200 bg-white px-3 py-2">
      <p className="text-xs text-gray-500">{label}</p>
      <p className={`text-lg font-semibold ${color}`} data-testid={testId}>{value}</p>
    </div>
  );
}

/** Rows drawn on screen per table — a 10k-row bad file must not render 10k rows; the Download has them all. */
const ON_SCREEN_ROW_CAP = 200;

function CapNote({ shown, total, what }: { shown: number; total: number; what: string }) {
  if (total <= shown) return null;
  return (
    <p role="status" className="text-xs font-medium text-amber-800" data-testid="row-cap-note">
      Showing the first {shown.toLocaleString('en-IN')} of {total.toLocaleString('en-IN')} {what} — use Download for the full list.
    </p>
  );
}

/** List-mobile changes (owner 2026-12-07): the OTP for each outlet's next redemption goes to the new number. */
function MobileChangesTable({ rows: all }: { rows: ScratchOutletMobileChange[] }) {
  const rows = all.slice(0, ON_SCREEN_ROW_CAP);
  return (
    <div className="overflow-x-auto space-y-1">
      <CapNote shown={rows.length} total={all.length} what="mobile changes" />
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-xs text-gray-500 border-b">
            <th className="py-1.5 pr-3">Row</th>
            <th className="py-1.5 pr-3">Outlet ID</th>
            <th className="py-1.5 pr-3">Name</th>
            <th className="py-1.5 pr-3">Old mobile</th>
            <th className="py-1.5">New mobile</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.rowNumber} className="border-b last:border-0">
              <td className="py-1.5 pr-3 tabular-nums">{r.rowNumber}</td>
              <td className="py-1.5 pr-3 font-mono">{r.outletCode}</td>
              <td className="py-1.5 pr-3">{r.name ?? <span className="text-gray-400">—</span>}</td>
              <td className="py-1.5 pr-3 tabular-nums">{r.from ?? <span className="text-gray-400">none</span>}</td>
              <td className="py-1.5 tabular-nums font-medium">{r.to}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function MobileChangesNotice({ rows, testId }: { rows: ScratchOutletMobileChange[]; testId: string }) {
  if (!rows.length) return null;
  return (
    <section className="space-y-2" data-testid={testId}>
      <h3 role="status" className="text-sm font-semibold text-amber-800">
        {rows.length} outlet{rows.length === 1 ? ' gets' : 's get'} a new mobile — the OTP for {rows.length === 1 ? 'its' : 'their'} next
        redemption goes to the new number.
      </h3>
      <MobileChangesTable rows={rows} />
    </section>
  );
}

function downloadWarnings(rows: ScratchOutletPreviewRow[], name: string) {
  const wb = XLSX.utils.book_new();
  const ws = aoaToSheetSafe([
    ['Row in file', 'Outlet ID', 'Name', 'Warning'],
    ...rows.map((r) => [r.rowNumber, r.outletCode, r.name ?? '', [...r.kept, ...r.warnings].join(' · ')]),
  ]);
  XLSX.utils.book_append_sheet(wb, ws, 'Warnings');
  const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
  const url = URL.createObjectURL(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function NotAppliedTable({ rows: all }: { rows: NotApplied[] }) {
  const rows = all.slice(0, ON_SCREEN_ROW_CAP);
  return (
    <div className="overflow-x-auto space-y-1">
      <CapNote shown={rows.length} total={all.length} what="rows not applied" />
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-xs text-gray-500 border-b">
            <th className="py-1.5 pr-3">Row</th>
            <th className="py-1.5 pr-3">Outlet ID</th>
            <th className="py-1.5 pr-3">Type</th>
            <th className="py-1.5">Reason</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={`${r.kind}-${r.rowNumber}`} className="border-b last:border-0 align-top">
              <td className="py-1.5 pr-3 tabular-nums">{r.rowNumber}</td>
              <td className="py-1.5 pr-3 font-mono">{r.outletCode || '—'}</td>
              <td className="py-1.5 pr-3">
                <Badge variant={r.kind === 'CONFLICT' ? 'warning' : 'danger'}>{r.kind === 'CONFLICT' ? 'Conflict' : 'Rejected'}</Badge>
              </td>
              <td className="py-1.5 text-gray-800">{r.reasons.join(' · ')}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function RowsTable({ rows: all, showChanges, capWhat, mapping }: { rows: ScratchOutletPreviewRow[]; showChanges?: boolean; capWhat?: string; mapping?: boolean }) {
  const rows = capWhat ? all.slice(0, ON_SCREEN_ROW_CAP) : all;
  return (
    <div className="overflow-x-auto space-y-1">
      {capWhat && <CapNote shown={rows.length} total={all.length} what={capWhat} />}
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-xs text-gray-500 border-b">
            <th className="py-1.5 pr-3">Row</th>
            <th className="py-1.5 pr-3">Outlet ID</th>
            <th className="py-1.5 pr-3">Name</th>
            <th className="py-1.5 pr-3">Mobile</th>
            <th className="py-1.5 pr-3">KYC link</th>
            {mapping && <th className="py-1.5 pr-3">Beat</th>}
            {mapping && <th className="py-1.5 pr-3">ISR</th>}
            <th className="py-1.5">{showChanges ? 'Changes / notes' : 'Notes'}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.rowNumber} className="border-b last:border-0 align-top">
              <td className="py-1.5 pr-3 tabular-nums">{r.rowNumber}</td>
              <td className="py-1.5 pr-3 font-mono">{r.outletCode}</td>
              <td className="py-1.5 pr-3">{r.name ?? <span className="text-gray-400">—</span>}</td>
              {/* Full mobile, like the outlet list below (owner 2026-11-30: staff see outlet mobiles in full); masked only as a fallback for an older API. */}
              <td className="py-1.5 pr-3 tabular-nums">{r.mobile ?? r.mobileMasked ?? <span className="text-gray-400">—</span>}</td>
              <td className="py-1.5 pr-3">{r.kycLinkedTo ?? <span className="text-gray-400">—</span>}</td>
              {mapping && <td className="py-1.5 pr-3">{[r.beatId, r.beatName].filter(Boolean).join(' · ') || <span className="text-gray-400">—</span>}</td>}
              {mapping && <td className="py-1.5 pr-3">{r.isr ?? <span className="text-gray-500">Unmapped (anyone)</span>}</td>}
              <td className="py-1.5 text-gray-700">
                {[...(showChanges ? r.changes : []), ...r.kept, ...r.warnings].join(' · ') || <span className="text-gray-400">—</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const rupees = (paise: string) => `₹${(Number(paise) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}`;

/** Mapping switch: 194R register rows that moved with each no-ID outlet given its ID (owner 2026-12-08). */
function TdsCarriedOverNotice({ rows }: { rows: ScratchTdsCarriedOver[] }) {
  if (!rows.length) return null;
  return (
    <section className="space-y-1" data-testid="tds-carried-over">
      <h3 className="text-sm font-semibold text-gray-900">194R rows moved to the new Outlet IDs</h3>
      <ul className="text-sm text-gray-800 space-y-1">
        {rows.map((r) => (
          <li key={r.outletCode}>
            <span className="font-mono">{r.outletCode}</span>: {r.registerRows} row{r.registerRows === 1 ? '' : 's'} ({rupees(r.movedAmountPaise)}) moved ·{' '}
            {r.pan === 'PORTAL_PAN' ? "linked to the portal outlet's PAN" : r.pan === 'NO_PAN' ? 'no PAN' : 'PAN NOT linked'}
            {r.fys.length ? ` · ${r.fys.map((f) => `FY ${f.fy} ${f.quarters.join('/')}${f.panReChecked ? '' : ' (kept as recorded)'}`).join(', ')}` : ''}
            {(r.alreadyWorkedOut?.rows ?? 0) > 0 && (
              <span role="alert" className="block font-medium text-amber-800">
                {r.alreadyWorkedOut!.rows} row{r.alreadyWorkedOut!.rows === 1 ? '' : 's'} ({rupees(r.alreadyWorkedOut!.amountPaise)}) already had TDS worked out — they now
                count under {r.pan === 'PORTAL_PAN' ? 'the portal PAN' : 'this Outlet ID'}; the TDS already worked out is not redone.
              </span>
            )}
            {(r.payeeDiffers?.length ?? 0) > 0 && (
              <span role="alert" className="block font-medium text-amber-800">
                The payee already under {r.outletCode} differs from the new outlet's in: {r.payeeDiffers!.join(', ')} — the existing details were kept. Check them.
              </span>
            )}
            {r.pan === 'AMBIGUOUS' && (
              <span role="alert" className="block font-medium text-red-700">
                {r.ambiguous ?? 'Several portal outlets match this ID'} — the rows were moved but NO PAN was linked. Fix the portal outlet codes.
              </span>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

const WHY_TEXT: Record<string, string> = {
  SAME_NAME: 'Same name',
  SIMILAR_NAME: 'Similar name',
  NAME_INSIDE_OTHER: 'One name inside the other',
  SAME_NAME_OTHER_BEAT: 'Same name, different (or no) beat',
};

/** Head office: possible duplicate outlets (same beat, similar names) — a list to check, never blocking (audit 2026-12-08). */
function PossibleDuplicates({ campaignId }: { campaignId: string }) {
  const [data, setData] = useState<ScratchOutletDuplicates | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const check = async () => {
    setBusy(true);
    setError(null);
    const r = await scratchOutletsApi.duplicates(campaignId);
    setBusy(false);
    if (r.ok) setData(r.data);
    else setError(r.message);
  };
  const who = (o: ScratchOutletDuplicates['pairs'][number]['a']) => o.outletCode ? `${o.name ?? '—'} (${o.outletCode})` : outletListLabel(o.name, null, `ref ${o.newOutletRef}`);
  return (
    <Card>
      <CardHeader>
        <CardTitle>Possible duplicate outlets</CardTitle>
        <CardDescription>Outlets of the same beat with the same or similar names — for example a shop a rep added again as a new outlet. Nothing is blocked; check these by hand.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-2">
        <Button size="sm" variant="outline" onClick={() => void check()} loading={busy} disabled={busy}>
          {data ? 'Check again' : 'Check now'}
        </Button>
        {error && <ErrorBox>{error}</ErrorBox>}
        {data && data.pairs.length === 0 && <p className="text-sm text-gray-600">No possible duplicates among {data.checkedOutlets} outlets with a beat.</p>}
        {data && data.pairs.length > 0 && (
          <ul className="divide-y text-sm" data-testid="possible-duplicates">
            {data.pairs.map((p) => (
              <li key={`${p.a.id}-${p.b.id}`} className="py-1.5">
                <span className="text-gray-500">Beat {p.beat} · {WHY_TEXT[p.why] ?? p.why}:</span> {who(p.a)} ↔ {who(p.b)}
              </li>
            ))}
          </ul>
        )}
        {data?.truncated && <p className="text-xs font-medium text-amber-800">Only the first {data.pairs.length} pairs are shown.</p>}
        {data && data.beatsNotChecked.length > 0 && (
          <p className="text-xs font-medium text-amber-800" data-testid="beats-not-checked">
            Similar names were not compared in {data.beatsNotChecked.length === 1 ? 'this beat' : 'these beats'} (more than {data.beatMax ?? 500} outlets in one beat — only
            exact same names were checked): {data.beatsNotChecked.map((b) => `${b.beat} (${b.outlets})`).join(', ')}.
          </p>
        )}
        {data && (data.outletsWithoutBeat ?? 0) > 0 && (
          <p className="text-xs text-gray-600" data-testid="outlets-without-beat">
            {data.outletsWithoutBeat} outlet{data.outletsWithoutBeat === 1 ? ' has' : 's have'} no beat — compared by exact name across all beats.
          </p>
        )}
      </CardContent>
    </Card>
  );
}

/** Gifsy only: "same shop as X" / "undo wrong ID" for one outlet (owner 2026-12-08). Moves 194R rows — reason required. */
function GifsyOutletAction({
  campaignId,
  row,
  kind,
  onClose,
  onDone,
}: {
  campaignId: string;
  row: ScratchOutletListRow;
  kind: 'SAME_SHOP' | 'UNDO';
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const [code, setCode] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const go = async () => {
    setBusy(true);
    setError(null);
    if (kind === 'SAME_SHOP') {
      const r = await scratchOutletsApi.sameShop(campaignId, row.id, { outletCode: code.trim(), reason: reason.trim() });
      setBusy(false);
      if (!r.ok) return setError(r.message);
      onDone(`${row.name ?? 'The new outlet'} is now recorded as the same shop as ${r.data.sameShopAs.outletCode} — ${r.data.tds.registerRows} 194R row(s) moved.`);
    } else {
      const r = await scratchOutletsApi.undoId(campaignId, row.id, { reason: reason.trim() });
      setBusy(false);
      if (!r.ok) return setError(r.message);
      onDone(
        `${r.data.kind === 'ID_GIVEN' ? `Outlet ID ${r.data.removedOutletId} removed — the outlet has no ID again` : '"Same shop" undone'}: ${r.data.tds.restoredRows + r.data.tds.laterRows} 194R row(s) moved back${r.data.tds.notRestored.length ? `; ${r.data.tds.notRestored.length} row(s) changed since and were left alone` : ''}.${(r.data.tds.notes ?? []).map((n) => ` ⚠ ${n}`).join('')}`,
      );
    }
  };
  return (
    <Modal
      open
      onOpenChange={(o) => !o && onClose()}
      title={kind === 'SAME_SHOP' ? 'This new outlet is the same shop as…' : row.undo?.kind === 'SAME_SHOP' ? 'Undo "same shop"' : 'Undo wrong ID'}
      description={
        kind === 'SAME_SHOP'
          ? `${row.name ?? 'This outlet'} has no ID. Its 194R rows (Off-portal payments) move to the outlet you name, and its later prizes are recorded there.`
          : row.undo?.kind === 'SAME_SHOP'
            ? 'Its 194R rows move back to the new outlet (no ID).'
            : `Removes Outlet ID ${row.outletCode} from this outlet (it was given by an upload) and moves its 194R rows back. Head office can then give the right ID.`
      }
    >
      <div className="space-y-3">
        {kind === 'SAME_SHOP' && <Input label="Outlet ID of that shop" id="same-shop-code" value={code} onChange={(e) => setCode(e.target.value)} />}
        <Input
          label="Reason"
          id="gifsy-action-reason"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          maxLength={500}
          aria-describedby="gifsy-action-reason-hint"
        />
        <p id="gifsy-action-reason-hint" className="-mt-2 text-xs text-gray-500">
          At least 5 characters — saved in the audit trail with your name.
        </p>
        {error && <ErrorBox>{error}</ErrorBox>}
        <div className="flex gap-2">
          <Button variant="primary" onClick={() => void go()} loading={busy} disabled={busy || reason.trim().length < 5 || (kind === 'SAME_SHOP' && !code.trim())}>
            {kind === 'SAME_SHOP' ? 'Move to that outlet' : 'Undo'}
          </Button>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
        </div>
      </div>
    </Modal>
  );
}

export default function ScratchOutletsPage() {
  const [campaigns, setCampaigns] = useState<ScratchCampaignOption[] | null>(null);
  const [campaignsError, setCampaignsError] = useState<string | null>(null);
  const [campaignId, setCampaignId] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<ScratchOutletPreview | null>(null);
  const [result, setResult] = useState<ScratchOutletConfirmResult | null>(null);
  const [busy, setBusy] = useState<'preview' | 'confirm' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fileKey, setFileKey] = useState(0);

  const [list, setList] = useState<ScratchOutletList | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [q, setQ] = useState('');
  /** The search actually sent — `q` after the typist pauses. */
  const [searchQ, setSearchQ] = useState('');
  const listSeq = useRef(0);
  const [filter, setFilter] = useState<ScratchOutletListFilter>('ALL');
  const [page, setPage] = useState(1);
  const [gifsyAction, setGifsyAction] = useState<{ row: ScratchOutletListRow; kind: 'SAME_SHOP' | 'UNDO' } | null>(null);
  const [gifsyNote, setGifsyNote] = useState<string | null>(null);

  // Signed-in role (client-only — read after mount). CLIENT_ADMIN takes its campaigns from /scratch/me (the Setup
  // campaign list is Gifsy-only); everyone else keeps the Setup read (the API refuses anyone not allowed — loudly).
  const [role, setRole] = useState<string | null>(null);
  useEffect(() => setRole(getStoredUser()?.role ?? ''), []);
  const clientAdmin = role === 'CLIENT_ADMIN';
  const me = useScratchMe();
  const meCampaigns = me.status === 'ready' ? me.me.campaigns : null;
  const meError = me.status === 'error' ? me.message : null;

  const applyCampaigns = useCallback((list: ScratchCampaignOption[]) => {
    setCampaigns(list);
    setCampaignsError(null);
    let wanted = '';
    try {
      wanted = new URLSearchParams(window.location.search).get('campaign') ?? '';
    } catch {
      wanted = '';
    }
    const pick = list.find((c) => c.id === wanted) ?? (list.length === 1 ? list[0] : undefined);
    // Keep the admin's own choice on a later refresh of the list (e.g. /me re-read on window focus).
    setCampaignId((cur) => (cur && list.some((c) => c.id === cur) ? cur : pick?.id ?? ''));
  }, []);

  useEffect(() => {
    if (role === null || clientAdmin) return;
    let cancelled = false;
    void scratchOutletsApi.campaigns().then((r) => {
      if (cancelled) return;
      if (!r.ok) {
        setCampaignsError(r.message);
        return;
      }
      applyCampaigns(r.data);
    });
    return () => {
      cancelled = true;
    };
  }, [role, clientAdmin, applyCampaigns]);

  useEffect(() => {
    if (!clientAdmin) return;
    if (meCampaigns) applyCampaigns(meCampaigns.map((c) => ({ id: c.id, code: c.code ?? '', name: c.name || c.code || c.id })));
    else if (meError) setCampaignsError(meError);
  }, [clientAdmin, meCampaigns, meError, applyCampaigns]);

  useEffect(() => {
    if (q === searchQ) return;
    const t = setTimeout(() => setSearchQ(q), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [q, searchQ]);

  const loadList = useCallback(async () => {
    const seq = ++listSeq.current;
    if (!campaignId) return;
    const r = await scratchOutletsApi.list(campaignId, { q: searchQ, list: filter, page, pageSize: 50 });
    if (seq !== listSeq.current) return; // a newer search / page / campaign was asked for since
    if (r.ok) {
      setList(r.data);
      setListError(null);
    } else setListError(r.message);
  }, [campaignId, searchQ, filter, page]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  // Upload history (owner 2026-12-07): who uploaded each confirmed file — name + "Head office" / "Gifsy".
  const [uploads, setUploads] = useState<ScratchOutletUploadSummary[] | null>(null);
  const [uploadsError, setUploadsError] = useState<string | null>(null);
  const uploadsSeq = useRef(0);
  const loadUploads = useCallback(async () => {
    const seq = ++uploadsSeq.current;
    if (!campaignId) return;
    const r = await scratchOutletsApi.uploads(campaignId);
    if (seq !== uploadsSeq.current) return;
    if (r.ok) {
      setUploads(r.data);
      setUploadsError(null);
    } else setUploadsError(r.message);
  }, [campaignId]);
  useEffect(() => {
    setUploads(null);
    void loadUploads();
  }, [loadUploads]);

  const resetUpload = () => {
    setPreview(null);
    setResult(null);
    setError(null);
  };

  const onCampaign = (id: string) => {
    setGifsyNote(null);
    setGifsyAction(null);
    if (id !== campaignId) {
      setList(null);
      setListError(null);
    }
    setCampaignId(id);
    setFile(null);
    setFileKey((k) => k + 1);
    setPage(1);
    resetUpload();
  };

  const doPreview = async () => {
    if (!campaignId || !file) return;
    setBusy('preview');
    resetUpload();
    const r = await scratchOutletsApi.preview(campaignId, file);
    setBusy(null);
    if (r.ok) setPreview(r.data);
    else setError(r.message);
  };

  const doConfirm = async () => {
    if (!campaignId || !file || !preview) return;
    setBusy('confirm');
    setError(null);
    const r = await scratchOutletsApi.confirm(campaignId, preview.previewId, file);
    setBusy(null);
    if (!r.ok) {
      if (isIdentityChanged(r)) return; // identity refusal: the full-screen notice takes over (preview kept)
      setError(r.message);
      // Stale / discarded preview: it can't be confirmed any more — make the admin preview again.
      if (r.status === 409) setPreview(null);
      return;
    }
    setResult(r.data);
    setPreview(null);
    void loadList();
    void loadUploads();
  };

  const campaign = campaigns?.find((c) => c.id === campaignId) ?? null;
  const toApply = preview ? preview.counts.new + preview.counts.update : 0;
  const previewNotApplied: NotApplied[] = preview
    ? [
        ...preview.rejected.map((r) => ({ ...r, kind: 'REJECTED' })),
        ...preview.conflicts.map((r) => ({ rowNumber: r.rowNumber, outletCode: r.outletCode, kind: 'CONFLICT', reasons: r.reasons })),
      ].sort((a, b) => a.rowNumber - b.rowNumber)
    : [];
  const resultNotApplied: NotApplied[] = result
    ? [
        ...result.rejected.map((r) => ({ ...r, kind: 'REJECTED' })),
        ...result.conflicts.map((r) => ({ rowNumber: r.rowNumber, outletCode: r.outletCode, kind: 'CONFLICT', reasons: r.reasons })),
      ].sort((a, b) => a.rowNumber - b.rowNumber)
    : [];

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-semibold text-gray-900">Outlet list</h1>
        <p className="text-sm text-gray-600 mt-1">
          Upload the outlets of a campaign. A name in the list is locked for reps; a mobile in the list is the only number the
          outlet&apos;s OTP can go to, so each mobile can belong to one outlet only — rows that share a mobile (with another
          row of the file or with an outlet already in the campaign) are rejected. Outlets not in the list can still redeem —
          they are marked &quot;not in list&quot;.
        </p>
      </div>

      {campaignsError && <ErrorBox>Couldn&apos;t load the campaigns: {campaignsError}</ErrorBox>}

      <Card>
        <CardHeader>
          <CardTitle>Upload</CardTitle>
          <CardDescription>Preview first — nothing changes until you confirm.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {campaigns && campaigns.length === 0 && (
            <p className="text-sm text-gray-600">
              {clientAdmin
                ? 'No campaigns yet — your Gifsy account manager sets campaigns up. Once one exists you can upload its outlets here.'
                : 'No campaigns yet — create one under Setup → Campaigns first.'}
            </p>
          )}
          {campaigns && campaigns.length > 0 && (
            <Select
              label="Campaign"
              placeholder="Choose a campaign"
              options={campaigns.map((c) => ({ value: c.id, label: c.code ? `${c.name} (${c.code})` : c.name }))}
              value={campaignId}
              onValueChange={onCampaign}
            />
          )}
          {campaign && (
            <>
              <a
                href={scratchOutletsApi.templateUrl(campaign.id)}
                className="inline-flex items-center gap-1.5 text-sm font-medium text-[var(--brand-primary)] hover:underline"
              >
                <Download className="w-4 h-4" aria-hidden="true" />
                Download template
              </a>
              <div className="flex flex-col sm:flex-row sm:items-end gap-3">
                <div className="flex-1">
                  <label htmlFor="scratch-outlet-file" className="text-sm font-medium text-gray-700">
                    Outlet list file (.xlsx)
                  </label>
                  <input
                    key={fileKey}
                    id="scratch-outlet-file"
                    type="file"
                    accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                    className="mt-1.5 block w-full text-sm text-gray-700 file:mr-3 file:rounded-md file:border-0 file:bg-gray-100 file:px-3 file:py-1.5"
                    onChange={(e) => {
                      setFile(e.target.files?.[0] ?? null);
                      resetUpload();
                    }}
                  />
                </div>
                <Button variant="primary" onClick={() => void doPreview()} disabled={!file || busy !== null} loading={busy === 'preview'}>
                  <FileSpreadsheet className="w-4 h-4 mr-1.5" aria-hidden="true" />
                  Preview
                </Button>
              </div>
            </>
          )}
          {error && <ErrorBox>{error}</ErrorBox>}
        </CardContent>
      </Card>

      {preview && (
        <Card>
          <CardHeader>
            <CardTitle>Preview — {preview.fileName}</CardTitle>
            <CardDescription>
              {preview.rowsInFile} rows in the file{preview.blankRows ? ` (${preview.blankRows} blank, ignored)` : ''}.
              {preview.formatHint ? ` Outlet-ID format: ${preview.formatHint}.` : ' No outlet-ID format set for this campaign.'}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-5">
            <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2">
              <Count label="New" value={preview.counts.new} tone="success" testId="count-new" />
              <Count label="Updated" value={preview.counts.update} testId="count-update" />
              <Count label="Unchanged" value={preview.counts.unchanged} testId="count-unchanged" />
              <Count label="Rejected" value={preview.counts.rejected} tone="danger" testId="count-rejected" />
              <Count label="Conflicts" value={preview.counts.conflict} tone="danger" testId="count-conflict" />
              <Count label="With warnings" value={preview.counts.warnings} tone="warning" testId="count-warnings" />
              <Count label="KYC-linked" value={preview.counts.kycLinked} testId="count-kyc" />
            </div>

            <MobileChangesNotice rows={preview.mobileChanges ?? []} testId="preview-mobile-changes" />

            {previewNotApplied.length > 0 && (
              <section className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-red-800">
                    {previewNotApplied.length} row{previewNotApplied.length === 1 ? '' : 's'} will NOT be applied
                  </h3>
                  <Button size="sm" variant="outline" onClick={() => downloadNotApplied(previewNotApplied, `not-applied-${preview.campaign.code}.xlsx`)}>
                    Download
                  </Button>
                </div>
                <NotAppliedTable rows={previewNotApplied} />
              </section>
            )}

            {preview.warnings.length > 0 && (
              <section className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-amber-800">Applied, but check these ({preview.warnings.length})</h3>
                  {preview.warnings.length > ON_SCREEN_ROW_CAP && (
                    <Button size="sm" variant="outline" onClick={() => downloadWarnings(preview.warnings, `warnings-${preview.campaign.code}.xlsx`)}>
                      Download
                    </Button>
                  )}
                </div>
                <RowsTable rows={preview.warnings} capWhat="rows with warnings" mapping={preview.mappingEnabled} />
              </section>
            )}

            {preview.updateRows.total > 0 && (
              <section className="space-y-2">
                <h3 className="text-sm font-semibold text-gray-900">
                  Updates ({preview.updateRows.total}){preview.updateRows.truncated ? ` — first ${preview.updateRows.rows.length} shown` : ''}
                </h3>
                <RowsTable rows={preview.updateRows.rows} showChanges mapping={preview.mappingEnabled} />
              </section>
            )}

            {preview.newRows.total > 0 && (
              <section className="space-y-2">
                <h3 className="text-sm font-semibold text-gray-900">
                  New outlets ({preview.newRows.total}){preview.newRows.truncated ? ` — first ${preview.newRows.rows.length} shown` : ''}
                </h3>
                <RowsTable rows={preview.newRows.rows} mapping={preview.mappingEnabled} />
              </section>
            )}

            <div className="flex flex-wrap gap-2 items-center">
              <Button variant="primary" onClick={() => void doConfirm()} disabled={busy !== null || toApply === 0} loading={busy === 'confirm'}>
                <Upload className="w-4 h-4 mr-1.5" aria-hidden="true" />
                Confirm {toApply} outlet{toApply === 1 ? '' : 's'}
              </Button>
              <Button variant="ghost" onClick={resetUpload} disabled={busy !== null}>
                Cancel
              </Button>
              {toApply === 0 && <span className="text-sm text-gray-600">Nothing to add or change.</span>}
            </div>
          </CardContent>
        </Card>
      )}

      {result && (
        <Card>
          <CardContent className="space-y-3 pt-5">
            <p className="flex items-center gap-2 text-sm font-medium text-green-800">
              <CheckCircle2 className="w-4 h-4" aria-hidden="true" />
              {result.repeat ? 'This file was already confirmed: ' : 'Saved: '}
              {result.created} added, {result.updated} updated{result.unchanged != null ? `, ${result.unchanged} unchanged` : ''}.
            </p>
            <MobileChangesNotice rows={result.mobileChanges ?? []} testId="result-mobile-changes" />
            <TdsCarriedOverNotice rows={result.tdsCarriedOver ?? []} />
            {resultNotApplied.length > 0 && (
              <section className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-red-800">
                    {resultNotApplied.length} row{resultNotApplied.length === 1 ? ' was' : 's were'} not applied
                  </h3>
                  <Button size="sm" variant="outline" onClick={() => downloadNotApplied(resultNotApplied, 'not-applied.xlsx')}>
                    Download
                  </Button>
                </div>
                <NotAppliedTable rows={resultNotApplied} />
              </section>
            )}
            {result.warnings.length > 0 && (
              <section className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-amber-800">Applied with warnings ({result.warnings.length})</h3>
                  {result.warnings.length > ON_SCREEN_ROW_CAP && (
                    <Button size="sm" variant="outline" onClick={() => downloadWarnings(result.warnings, 'warnings.xlsx')}>
                      Download
                    </Button>
                  )}
                </div>
                <RowsTable rows={result.warnings} capWhat="rows with warnings" />
              </section>
            )}
          </CardContent>
        </Card>
      )}

      {campaign && (
        <Card>
          <CardHeader>
            <CardTitle>Upload history</CardTitle>
            <CardDescription>Confirmed uploads of {campaign.name}, newest first.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            {uploadsError && <ErrorBox>Couldn&apos;t load the upload history: {uploadsError}</ErrorBox>}
            {!uploads && !uploadsError && <p className="text-sm text-gray-500">Loading…</p>}
            {uploads && uploads.length === 0 && <p className="text-sm text-gray-500">No uploads confirmed yet.</p>}
            {uploads && uploads.length > 0 && (
              <ul className="divide-y text-sm" data-testid="upload-history">
                {uploads.map((u) => (
                  <li key={u.id} className="py-2 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1">
                    <div>
                      <p className="font-medium text-gray-900">{u.fileName}</p>
                      <p className="text-xs text-gray-500">
                        {u.confirmedAt ? new Date(u.confirmedAt).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }) : '—'} · by{' '}
                        <span data-testid="upload-by">
                          {u.uploadedBy ? `${u.uploadedBy.name} (${u.uploadedBy.label})` : 'a user who no longer exists'}
                        </span>
                      </p>
                    </div>
                    <p className="text-xs text-gray-700 tabular-nums">
                      {u.createdCount} added · {u.updatedCount} updated · {u.rejectedCount} not applied
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      )}

      {campaign && (
        <Card>
          <CardHeader>
            <CardTitle>Outlets in {campaign.name}</CardTitle>
            <CardDescription>{list ? `${list.total} outlet${list.total === 1 ? '' : 's'}` : 'Loading…'}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {/* Gifsy action outcome — at the top of the list it acted on; cleared on a campaign change. */}
            {gifsyNote && (
              <p role="status" className="rounded-lg border border-green-200 bg-green-50 px-3 py-2 text-sm font-medium text-green-800" data-testid="gifsy-action-done">
                {gifsyNote}
              </p>
            )}
            <div className="flex flex-col sm:flex-row gap-2">
              <div className="flex-1">
                <Input
                  aria-label="Search outlets"
                  placeholder={list?.mappingEnabled ? 'Search outlet ID, name, mobile, beat or new outlet ref' : 'Search outlet ID, name or mobile'}
                  value={q}
                  onChange={(e) => {
                    setQ(e.target.value);
                    setPage(1);
                  }}
                />
              </div>
              <Select
                className="sm:w-48"
                options={[
                  { value: 'ALL', label: 'All outlets' },
                  { value: 'IN_LIST', label: 'In the list' },
                  { value: 'NOT_IN_LIST', label: 'Not in list' },
                ]}
                value={filter}
                onValueChange={(v) => {
                  setFilter(v as ScratchOutletListFilter);
                  setPage(1);
                }}
              />
            </div>
            {listError && <ErrorBox>Couldn&apos;t load the outlets: {listError}</ErrorBox>}
            {list && list.rows.length > 0 && (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-xs text-gray-500 border-b">
                      <th className="py-1.5 pr-3">Outlet ID</th>
                      <th className="py-1.5 pr-3">Name</th>
                      <th className="py-1.5 pr-3">List mobile</th>
                      {list.mappingEnabled && <th className="py-1.5 pr-3">Beat</th>}
                      {list.mappingEnabled && <th className="py-1.5 pr-3">ISR</th>}
                      <th className="py-1.5 pr-3">Status</th>
                      <th className="py-1.5 pr-3 text-right">Cards</th>
                      {list.mappingEnabled && role === 'GIFSY_ADMIN' && <th className="py-1.5 pr-3">Gifsy</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {list.rows.map((o) => (
                      <tr key={o.id} className="border-b last:border-0">
                        <td className="py-1.5 pr-3 font-mono">
                          {o.noIdYet ? (
                            <span className="font-sans" data-testid="no-id-yet">
                              <span className="text-gray-500">{outletIdLabel('')}</span>
                              {o.newOutletRef && (
                                <span className="block text-xs text-gray-500">
                                  New outlet ref: <span className="font-mono select-all text-gray-800">{o.newOutletRef}</span>
                                </span>
                              )}
                            </span>
                          ) : (
                            o.outletCode
                          )}
                        </td>
                        <td className="py-1.5 pr-3">
                          {o.name ?? <span className="text-gray-400">—</span>}
                          {o.nameLocked && <span className="ml-1 text-xs text-gray-400">(locked)</span>}
                        </td>
                        <td className="py-1.5 pr-3 tabular-nums">{o.listMobile ?? <span className="text-gray-400">—</span>}</td>
                        {list.mappingEnabled && (
                          <td className="py-1.5 pr-3">{[o.beatId, o.beatName].filter(Boolean).join(' · ') || <span className="text-gray-400">—</span>}</td>
                        )}
                        {list.mappingEnabled && <td className="py-1.5 pr-3">{o.isr ?? <span className="text-gray-500">Unmapped</span>}</td>}
                        <td className="py-1.5 pr-3 space-x-1">
                          {!o.inList && <Badge variant="warning">Not in list</Badge>}
                          {o.kycLinked && <Badge variant="info">KYC</Badge>}
                          {o.redeemed && <Badge variant="success">Redeemed</Badge>}
                        </td>
                        <td className="py-1.5 pr-3 text-right tabular-nums">{o.cardsIssued}</td>
                        {list.mappingEnabled && role === 'GIFSY_ADMIN' && (
                          <td className="py-1.5 pr-3 space-y-1">
                            {o.sameShopAs && <span className="block text-xs text-gray-600">Same shop as {o.sameShopAs.outletCode}</span>}
                            {o.noIdYet && !o.sameShopAs && (
                              <Button size="sm" variant="outline" onClick={() => setGifsyAction({ row: o, kind: 'SAME_SHOP' })}>
                                Same shop as…
                              </Button>
                            )}
                            {o.undo && (
                              <Button size="sm" variant="outline" onClick={() => setGifsyAction({ row: o, kind: 'UNDO' })}>
                                {o.undo.kind === 'SAME_SHOP' ? 'Undo same shop' : 'Undo wrong ID'}
                              </Button>
                            )}
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {list && list.rows.length === 0 && <p className="text-sm text-gray-500">No outlets{q || filter !== 'ALL' ? ' match' : ' yet'}.</p>}
            {list && list.total > list.pageSize && (
              <div className="flex items-center gap-2 text-sm">
                <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
                  Previous
                </Button>
                <span className="text-gray-600">
                  Page {list.page} of {Math.ceil(list.total / list.pageSize)}
                </span>
                <Button size="sm" variant="outline" disabled={page >= Math.ceil(list.total / list.pageSize)} onClick={() => setPage((p) => p + 1)}>
                  Next
                </Button>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {campaign && list?.mappingEnabled && <PossibleDuplicates key={campaign.id} campaignId={campaign.id} />}
      {campaign && gifsyAction && (
        <GifsyOutletAction
          campaignId={campaign.id}
          row={gifsyAction.row}
          kind={gifsyAction.kind}
          onClose={() => setGifsyAction(null)}
          onDone={(m) => {
            setGifsyAction(null);
            setGifsyNote(m);
            void loadList();
          }}
        />
      )}
    </div>
  );
}
