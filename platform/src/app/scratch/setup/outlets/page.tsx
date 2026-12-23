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
 * Layout (owner 2026-12-23): Confirm sits at the top of the preview; below it every group of rows is ONE closed line with
 * its count (problems first, in red / amber) that opens on click; long tables scroll in their own box. Upload history and
 * possible duplicates are closed lines too. A failed read is always shown, open or closed.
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
import { CollapsibleSection, ScrollBox } from './collapsible-section';

type NotApplied = { rowNumber: number; outletCode: string; kind?: string; reasons: string[] };

export const SEARCH_DEBOUNCE_MS = 300;

function saveXlsx(buf: ArrayBuffer, name: string) {
  const url = URL.createObjectURL(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function downloadNotApplied(rows: NotApplied[], name: string) {
  saveXlsx(buildNotAppliedWorkbook(rows), name);
}

function downloadSheet(sheet: string, rows: (string | number)[][], name: string) {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, aoaToSheetSafe(rows), sheet);
  saveXlsx(XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer, name);
}

function ErrorBox({ children }: { children: React.ReactNode }) {
  return (
    <div role="alert" className="flex gap-2 items-start rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
      <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
      <div>{children}</div>
    </div>
  );
}

function DownloadButton({ what, onClick }: { what: string; onClick: () => void }) {
  return (
    <Button size="sm" variant="outline" className="min-h-[44px] shrink-0" aria-label={`Download ${what}`} onClick={onClick}>
      Download
    </Button>
  );
}

/** Rows not applied — one red line whose count shows even while closed (owner rule: no silent pass-through). */
function NotAppliedSection({ rows, title, fileName }: { rows: NotApplied[]; title: string; fileName: string }) {
  if (!rows.length) return null;
  const conflicts = rows.filter((r) => r.kind === 'CONFLICT').length;
  return (
    <CollapsibleSection
      tone="danger"
      testId="not-applied"
      title={title}
      hint={`${rows.length - conflicts} rejected · ${conflicts} conflict${conflicts === 1 ? '' : 's'}`}
      action={<DownloadButton what="rows not applied" onClick={() => downloadNotApplied(rows, fileName)} />}
    >
      <NotAppliedTable rows={rows} />
    </CollapsibleSection>
  );
}

/**
 * Rows to check. The API lists rows with a real warning AND rows that only carry the routine "already redeemed — mobile
 * kept" note; both are counted apart and real warnings come first, so a few never drown among thousands of notes.
 */
function WarningsSection({ rows, fileName, testId, mapping }: { rows: ScratchOutletPreviewRow[]; fileName: string; testId: string; mapping?: boolean }) {
  if (!rows.length) return null;
  const real = rows.filter((r) => r.warnings.length > 0);
  const noteOnly = rows.filter((r) => r.warnings.length === 0);
  const sorted = [...real, ...noteOnly];
  return (
    <CollapsibleSection
      tone="warning"
      testId={testId}
      title={`${rows.length} row${rows.length === 1 ? '' : 's'} to check`}
      hint={`${real.length} with a warning${noteOnly.length ? ` · ${noteOnly.length} already redeemed, mobile kept` : ''}`}
      action={<DownloadButton what="rows to check" onClick={() => downloadWarnings(sorted, fileName)} />}
    >
      <RowsTable rows={sorted} label="Rows to check" capWhat="rows to check" mapping={mapping} />
    </CollapsibleSection>
  );
}

/** Rows drawn on screen per table — a 10k-row bad file must not render 10k rows; the Download has them all. */
const ON_SCREEN_ROW_CAP = 200;
/** The API returns at most this many uploads — at the cap the total is unknown, so never state it as the count. */
const UPLOADS_API_CAP = 50;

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
    <div className="space-y-1">
      <CapNote shown={rows.length} total={all.length} what="mobile changes" />
      <ScrollBox label="Outlets with a new mobile">
        <table className="w-full text-sm">
          <thead className="sticky top-0 bg-white shadow-[inset_0_-1px_0_#e5e7eb]">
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
      </ScrollBox>
    </div>
  );
}

function MobileChangesNotice({ rows, testId, fileName }: { rows: ScratchOutletMobileChange[]; testId: string; fileName: string }) {
  if (!rows.length) return null;
  const one = rows.length === 1;
  return (
    <CollapsibleSection
      testId={testId}
      tone="warning"
      title={`${rows.length} outlet${one ? ' gets' : 's get'} a new mobile`}
      hint={`The OTP for ${one ? 'its' : 'their'} next redemption goes to the new number.`}
      action={
        <DownloadButton
          what="new mobiles"
          onClick={() =>
            downloadSheet('New mobiles', [['Row in file', 'Outlet ID', 'Name', 'Old mobile', 'New mobile'], ...rows.map((r) => [r.rowNumber, r.outletCode, r.name ?? '', r.from ?? '', r.to])], fileName)
          }
        />
      }
    >
      <MobileChangesTable rows={rows} />
    </CollapsibleSection>
  );
}

function downloadWarnings(rows: ScratchOutletPreviewRow[], name: string) {
  downloadSheet(
    'Warnings',
    [['Row in file', 'Outlet ID', 'Name', 'Warning'], ...rows.map((r) => [r.rowNumber, r.outletCode, r.name ?? '', [...r.kept, ...r.warnings].join(' · ')])],
    name,
  );
}

function NotAppliedTable({ rows: all }: { rows: NotApplied[] }) {
  const rows = all.slice(0, ON_SCREEN_ROW_CAP);
  return (
    <div className="space-y-1">
      <CapNote shown={rows.length} total={all.length} what="rows not applied" />
      <ScrollBox label="Rows not applied">
        <table className="w-full text-sm">
          <thead className="sticky top-0 bg-white shadow-[inset_0_-1px_0_#e5e7eb]">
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
      </ScrollBox>
    </div>
  );
}

function RowsTable({ rows: all, label, showChanges, capWhat, mapping }: { rows: ScratchOutletPreviewRow[]; label: string; showChanges?: boolean; capWhat?: string; mapping?: boolean }) {
  const rows = capWhat ? all.slice(0, ON_SCREEN_ROW_CAP) : all;
  return (
    <div className="space-y-1">
      {capWhat && <CapNote shown={rows.length} total={all.length} what={capWhat} />}
      <ScrollBox label={label}>
        <table className="w-full text-sm">
          <thead className="sticky top-0 bg-white shadow-[inset_0_-1px_0_#e5e7eb]">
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
      </ScrollBox>
    </div>
  );
}

const rupees = (paise: string) => `₹${(Number(paise) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}`;

/** Mapping switch: 194R register rows that moved with each no-ID outlet given its ID (owner 2026-12-08). */
function TdsCarriedOverNotice({ rows }: { rows: ScratchTdsCarriedOver[] }) {
  if (!rows.length) return null;
  // Every problem inside is counted on the closed line — nothing here may be missed because the line is closed.
  const noPanLinked = rows.filter((r) => r.pan === 'AMBIGUOUS').length;
  const payeeDiffers = rows.filter((r) => (r.payeeDiffers?.length ?? 0) > 0).length;
  const workedOut = rows.filter((r) => (r.alreadyWorkedOut?.rows ?? 0) > 0).length;
  const problems = [
    noPanLinked && `${noPanLinked} with NO PAN linked`,
    payeeDiffers && `${payeeDiffers} with different payee details`,
    workedOut && `${workedOut} with TDS already worked out`,
  ].filter(Boolean);
  return (
    <CollapsibleSection
      testId="tds-carried-over"
      tone={noPanLinked ? 'danger' : problems.length ? 'warning' : 'plain'}
      title={`194R rows moved to the new Outlet IDs — ${rows.length} outlet${rows.length === 1 ? '' : 's'}`}
      hint={problems.length ? `Check: ${problems.join(' · ')}` : 'Nothing to check.'}
    >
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
    </CollapsibleSection>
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
  const hint = busy
    ? 'Checking…'
    : error
      ? 'The check failed.'
      : data
        ? [
            `${data.pairs.length} possible duplicate${data.pairs.length === 1 ? '' : 's'}${data.truncated ? ' shown — there are more' : ''}`,
            data.beatsNotChecked.length > 0 && `${data.beatsNotChecked.length} beat${data.beatsNotChecked.length === 1 ? '' : 's'} not fully compared`,
          ]
            .filter(Boolean)
            .join(' · ')
        : 'Outlets that may have been added twice — not checked yet.';
  const who = (o: ScratchOutletDuplicates['pairs'][number]['a']) => o.outletCode ? `${o.name ?? '—'} (${o.outletCode})` : outletListLabel(o.name, null, `ref ${o.newOutletRef}`);
  return (
    <div className="space-y-2">
    {error && <ErrorBox>Couldn&apos;t check for duplicates: {error}</ErrorBox>}
    <CollapsibleSection title="Possible duplicate outlets" hint={hint}>
      <div className="space-y-2">
        <p className="text-sm text-gray-600">Outlets of the same beat with the same or similar names — for example a shop a rep added again as a new outlet. Nothing is blocked; check these by hand.</p>
        <Button size="sm" variant="outline" onClick={() => void check()} loading={busy} disabled={busy}>
          {data ? 'Check again' : 'Check now'}
        </Button>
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
      </div>
    </CollapsibleSection>
    </div>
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

      {/* Always mounted so a screen reader hears each new outcome; sighted users read the lines below. */}
      <p role="status" className="sr-only" data-testid="upload-announcement">
        {preview
          ? `Preview ready: ${toApply} to apply, ${previewNotApplied.length} not applied, ${preview.warnings.length} to check, ${preview.mobileChanges?.length ?? 0} with a new mobile.`
          : result
            ? `Upload saved. ${resultNotApplied.length} not applied, ${result.warnings.length} to check.`
            : ''}
      </p>

      {preview && (
        <Card key={preview.previewId}>
          <CardHeader>
            <CardTitle>Preview — {preview.fileName}</CardTitle>
            <CardDescription>
              {preview.rowsInFile} rows in the file{preview.blankRows ? ` (${preview.blankRows} blank, ignored)` : ''}.
              {preview.formatHint ? ` Outlet-ID format: ${preview.formatHint}.` : ' No outlet-ID format set for this campaign.'}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="flex flex-wrap gap-2 items-center">
              <Button variant="primary" onClick={() => void doConfirm()} disabled={busy !== null || toApply === 0} loading={busy === 'confirm'}>
                <Upload className="w-4 h-4 mr-1.5" aria-hidden="true" />
                Confirm {toApply} outlet{toApply === 1 ? '' : 's'}
              </Button>
              <Button variant="ghost" onClick={resetUpload} disabled={busy !== null}>
                Cancel
              </Button>
              <span className="text-sm text-gray-600" data-testid="preview-other-counts">
                {toApply === 0 ? 'Nothing to add or change. ' : ''}
                {previewNotApplied.length === 0 ? '0 rows not applied · ' : ''}
                {preview.counts.unchanged} unchanged · {preview.counts.kycLinked} KYC-linked
              </span>
            </div>
            <p className="text-xs text-gray-600">Click a line to see its rows.</p>

            <NotAppliedSection
              rows={previewNotApplied}
              title={`${previewNotApplied.length} row${previewNotApplied.length === 1 ? '' : 's'} will NOT be applied`}
              fileName={`not-applied-${preview.campaign.code}.xlsx`}
            />

            <WarningsSection rows={preview.warnings} testId="preview-warnings" mapping={preview.mappingEnabled} fileName={`warnings-${preview.campaign.code}.xlsx`} />

            <MobileChangesNotice rows={preview.mobileChanges ?? []} testId="preview-mobile-changes" fileName={`new-mobiles-${preview.campaign.code}.xlsx`} />

            {preview.updateRows.total > 0 && (
              <CollapsibleSection
                testId="preview-updates"
                title={`${preview.updateRows.total} update${preview.updateRows.total === 1 ? '' : 's'}`}
                hint={preview.updateRows.truncated ? `First ${preview.updateRows.rows.length} shown` : undefined}
              >
                <RowsTable rows={preview.updateRows.rows} label="Updates" showChanges mapping={preview.mappingEnabled} />
              </CollapsibleSection>
            )}

            {preview.newRows.total > 0 && (
              <CollapsibleSection
                testId="preview-new"
                title={`${preview.newRows.total} new outlet${preview.newRows.total === 1 ? '' : 's'}`}
                hint={preview.newRows.truncated ? `First ${preview.newRows.rows.length} shown` : undefined}
              >
                <RowsTable rows={preview.newRows.rows} label="New outlets" mapping={preview.mappingEnabled} />
              </CollapsibleSection>
            )}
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
            <NotAppliedSection
              rows={resultNotApplied}
              title={`${resultNotApplied.length} row${resultNotApplied.length === 1 ? ' was' : 's were'} not applied`}
              fileName="not-applied.xlsx"
            />
            <TdsCarriedOverNotice rows={result.tdsCarriedOver ?? []} />
            <WarningsSection rows={result.warnings} testId="result-warnings" fileName="warnings.xlsx" />
            <MobileChangesNotice rows={result.mobileChanges ?? []} testId="result-mobile-changes" fileName="new-mobiles.xlsx" />
          </CardContent>
        </Card>
      )}

      {campaign && uploadsError && <ErrorBox>Couldn&apos;t load the upload history: {uploadsError}</ErrorBox>}
      {campaign && (
        <CollapsibleSection
          key={`uploads-${campaign.id}`}
          testId="upload-history-section"
          title="Upload history"
          hint={
            uploads
              ? uploads.length === 0
                ? 'No uploads confirmed yet.'
                : uploads.length >= UPLOADS_API_CAP
                  ? `Latest ${uploads.length} confirmed uploads`
                  : `${uploads.length} confirmed upload${uploads.length === 1 ? '' : 's'}, newest first`
              : uploadsError
                ? "Couldn't be loaded."
                : 'Loading…'
          }
        >
          {(!uploads || uploads.length === 0) && <p className="text-sm text-gray-500">{uploads ? 'No uploads confirmed yet.' : uploadsError ? "The history couldn't be loaded." : 'Loading…'}</p>}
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
        </CollapsibleSection>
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
