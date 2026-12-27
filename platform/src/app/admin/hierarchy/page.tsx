'use client';

import React, { useState, useMemo, useRef, useCallback, useEffect } from 'react';
import {
  Users, Download, Upload, Search, AlertTriangle, CheckCircle,
  XCircle, FileSpreadsheet, BookOpen, ArrowLeft, Info, ChevronDown,
  ChevronRight, Shield, UserCheck, UserX, SquarePen, Loader2, X,
} from 'lucide-react';
import Link from 'next/link';
import {
  EditUserModal,
  type AdminUser,
  type EmployeeOptions,
} from '@/components/admin/EditUserModal';
import * as XLSX from 'xlsx';
import { aoaToSheetSafe } from '@/lib/xlsx-safe';
import {
  validateEmployeeUpload,
  hierarchyConfigForTenant,
  displayLabelForTenant,
  generateGuideHtml,
  validateHierarchyChainHeaders,
  parseHierarchyChainRows,
  generateHierarchyChainErrorReport,
  generateHierarchyRowErrorReport,
  getHierarchyChainTemplateData,
  getHierarchyChainHeaders,
  buildHierarchyChainExportRows,
  VACANT_NO_PHONE_WARNING,
  VACANT_NAME_WARNING,
  VACANT_NAME_PHONE_WARNING,
  isVacantDisplayName,
} from '@/lib/employee-hierarchy';

/** "******1234" → "••••••34" style: only the last 2 digits of a phone are shown in the upload preview. */
function maskPhoneTail(phone: string | null | undefined): string {
  const p = String(phone ?? '').trim();
  if (!p) return '';
  return `${'•'.repeat(Math.max(0, p.length - 2))}${p.slice(-2)}`;
}
import { useClientConfig } from '@/lib/platform/client-config-context';
import { SCRATCH_PORTAL_HOME, useScratchOnlyAdminPage } from '@/lib/scratch-landing';
import { WHEEL_PORTAL_PATH, useWheelOnlyAdminPage } from '@/lib/wheel-landing';
import { useAuthClientId } from '@/lib/platform/use-auth-tenant';
import { isSideLevel } from '@/lib/zonal';
import { ZonalPanel, type ZnmOption } from './_components/zonal-panel';
import type {
  TenantHierarchyLevel,
  HierarchyEmployee,
  HierarchyZonalPanel,
  EmployeeUploadValidationResult,
  EmployeeRowValidationResult,
  HierarchyChainParseResult,
} from '@/types';

// ─── Sub-components ───────────────────────────────────────────────────────────

function StatCard({
  label, value, testId, accent = false,
}: { label: string; value: number; testId: string; accent?: boolean }) {
  return (
    <div className={`bg-white rounded-xl border px-4 py-3 flex flex-col gap-0.5 ${accent ? 'border-red-200' : 'border-gray-200'}`}>
      <p data-testid={testId} className={`text-2xl font-bold ${accent ? 'text-red-600' : 'text-gray-900'}`}>
        {value}
      </p>
      <p className="text-xs text-gray-500">{label}</p>
    </div>
  );
}

function StatusBadge({ status }: { status: HierarchyEmployee['status'] }) {
  return (
    <span
      data-testid="status-badge"
      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold ${
        status === 'ACTIVE'
          ? 'bg-emerald-100 text-emerald-700'
          : 'bg-amber-100 text-amber-700'
      }`}
    >
      {status === 'ACTIVE'
        ? <UserCheck className="h-2.5 w-2.5" />
        : <UserX className="h-2.5 w-2.5" />
      }
      {/* One word everywhere for a PLACEHOLDER position: "Vacant". */}
      {status === 'ACTIVE' ? 'Active' : status === 'PLACEHOLDER' ? 'Vacant' : status}
    </span>
  );
}

function RoleBadge({ role }: { role: string }) {
  return (
    <span className="inline-block bg-blue-50 text-blue-700 text-[10px] font-bold px-1.5 py-0.5 rounded">
      {role}
    </span>
  );
}

function ValidationRowItem({ row }: { row: EmployeeRowValidationResult }) {
  const [expanded, setExpanded] = useState(false);
  const isOk = row.status === 'OK';
  const isWarn = row.status === 'WARNING';

  return (
    <div
      className={`border rounded-lg text-sm overflow-hidden ${
        isOk ? 'border-emerald-200' : isWarn ? 'border-amber-200' : 'border-red-200'
      }`}
    >
      <button
        type="button"
        onClick={() => setExpanded(v => !v)}
        className={`w-full flex items-center gap-3 px-3 py-2.5 text-left ${
          isOk ? 'bg-emerald-50' : isWarn ? 'bg-amber-50' : 'bg-red-50'
        }`}
      >
        <span className="w-14 text-xs text-gray-500 flex-shrink-0">Row {row.rowNum}</span>
        {isOk
          ? <CheckCircle className="h-4 w-4 text-emerald-600 flex-shrink-0" />
          : isWarn
            ? <Info className="h-4 w-4 text-amber-600 flex-shrink-0" />
            : <XCircle className="h-4 w-4 text-red-600 flex-shrink-0" />
        }
        <span className="font-mono text-xs font-semibold flex-1 truncate">{row.employeeId || '(blank)'}</span>
        <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded flex-shrink-0 ${
          row.action === 'CREATE'
            ? 'bg-blue-100 text-blue-700'
            : row.action === 'UPDATE_INFO'
              ? 'bg-purple-100 text-purple-700'
              : row.action === 'UPDATE_HIERARCHY'
                ? 'bg-orange-100 text-orange-700'
                : 'bg-gray-100 text-gray-500'
        }`}>
          {row.action}
        </span>
        {(row.errors.length > 0 || row.warnings.length > 0) && (
          expanded ? <ChevronDown className="h-3.5 w-3.5 text-gray-400 flex-shrink-0" />
                   : <ChevronRight className="h-3.5 w-3.5 text-gray-400 flex-shrink-0" />
        )}
      </button>
      {expanded && (row.errors.length > 0 || row.warnings.length > 0) && (
        <div className="px-3 py-2.5 border-t border-current/10 space-y-1">
          {row.errors.map((e, i) => (
            <p key={i} className="text-xs text-red-700 flex gap-2">
              <span className="mt-0.5 flex-shrink-0">✕</span>{e}
            </p>
          ))}
          {row.warnings.map((w, i) => (
            <p key={i} className="text-xs text-amber-700 flex gap-2">
              <span className="mt-0.5 flex-shrink-0">!</span>{w}
            </p>
          ))}
        </div>
      )}
    </div>
  );
}

// ─── Downloads ────────────────────────────────────────────────────────────────

function downloadTemplate(config: TenantHierarchyLevel[]) {
  const { headers, exampleRows, dosAndDontsRows } = getHierarchyChainTemplateData(config);

  const wb = XLSX.utils.book_new();

  // ── Sheet 1: Dos & Don'ts ── opens first so users read it before data entry
  const ddSheet = aoaToSheetSafe(dosAndDontsRows);
  ddSheet['!cols'] = [
    { wch: 32 },   // Col A — label
    { wch: 90 },   // Col B — explanation
  ];
  XLSX.utils.book_append_sheet(wb, ddSheet, 'Dos & Don\'ts');

  // ── Sheet 2: Hierarchy Chain ── 18-column data entry sheet (leaf → root)
  const dataRows = [headers, ...exampleRows];
  const dataSheet = aoaToSheetSafe(dataRows);
  dataSheet['!cols'] = headers.map(h => ({
    wch: h.endsWith('Phone') ? 16 : h.endsWith('Name') ? 24 : 18,
  }));
  XLSX.utils.book_append_sheet(wb, dataSheet, 'Hierarchy Chain');

  const buffer = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
  const blob   = new Blob(
    [buffer],
    { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
  );
  const url  = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'Employee_Hierarchy_Chain_Template.xlsx';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

/** Rows with a linked login to edit: filled positions (edit / mark vacant) and vacant ones (fill). */
function canEditRow(emp: HierarchyEmployee): boolean {
  return (emp.status === 'ACTIVE' && emp.name != null) || emp.status === 'PLACEHOLDER';
}

/** Export the CURRENTLY stored hierarchy as the same 18-column chain workbook the upload
 *  accepts — so the admin can view what's saved and download → edit → re-upload. */
function downloadCurrentHierarchy(employees: HierarchyEmployee[], config: TenantHierarchyLevel[]) {
  const headers  = getHierarchyChainHeaders(config);
  const dataRows = buildHierarchyChainExportRows(employees, config);

  const wb    = XLSX.utils.book_new();
  const sheet = aoaToSheetSafe([headers, ...dataRows]);
  sheet['!cols'] = headers.map(h => ({
    wch: h.endsWith('Phone') ? 16 : h.endsWith('Name') ? 24 : 18,
  }));
  XLSX.utils.book_append_sheet(wb, sheet, 'Hierarchy Chain');

  const buffer = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
  const blob   = new Blob(
    [buffer],
    { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
  );
  const url  = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'Employee_Hierarchy_Current.xlsx';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

function triggerXlsxDownload(bytes: Uint8Array, filename: string) {
  const blob = new Blob([bytes.buffer as ArrayBuffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  const url  = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href     = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

function downloadErrorReport(
  rawRows: Record<string, string>[],
  parseResult: HierarchyChainParseResult,
  config: TenantHierarchyLevel[],
) {
  triggerXlsxDownload(generateHierarchyChainErrorReport(rawRows, parseResult, config), 'Hierarchy_Error_Report.xlsx');
}

function downloadRowErrorReport(
  rawRows: Record<string, string>[],
  validation: EmployeeUploadValidationResult,
  config: TenantHierarchyLevel[],
) {
  triggerXlsxDownload(generateHierarchyRowErrorReport(rawRows, validation, config), 'Hierarchy_Error_Report.xlsx');
}

function downloadGuide(config: TenantHierarchyLevel[]) {
  const html  = generateGuideHtml(config);
  const blob  = new Blob([html], { type: 'text/html;charset=utf-8' });
  const url   = URL.createObjectURL(blob);
  const link  = document.createElement('a');
  link.href = url;
  link.download = 'Employee_Hierarchy_Operations_Guide.html';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default function HierarchyPage() {
  // Per-tenant hierarchy config (Bajaj renames the display labels + column headers; every
  // other tenant — Deoleo included — is byte-identical).
  //
  // AUTHORITATIVE tenant source: the SSR host-slug (useClientConfig) silently degrades to the
  // neutral 'default' config for DB-provisioned tenants whenever the `x-tenant-slug` header is
  // absent (no live Next middleware sets it) — which made Bajaj's ISR/SM/ZH column headers fall
  // back to the Deoleo (XSR) template on staging. Derive the real tenant from the authenticated
  // session instead (/auth/me → clientId; also correct for a GIFSY operator assumed into a
  // tenant, where clientId is the assumed tenant), falling back to the SSR slug until it resolves.
  const clientConfig = useClientConfig();
  const scratchOnly = useScratchOnlyAdminPage();
  const wheelOnly = useWheelOnlyAdminPage();
  const slug = useAuthClientId() ?? clientConfig.slug;
  const config = useMemo(() => hierarchyConfigForTenant(slug), [slug]);

  const [employees, setEmployees] = useState<HierarchyEmployee[]>([]);
  // ZTMSE (owner 2026-12-10): the zonal admin panel — only when the API sends it (role on, or the client has
  // scratch cards or Spin the Wheel). Zonal admins are never chain rows: never in `employees`, the export or the upload.
  const [zonal, setZonal] = useState<HierarchyZonalPanel | null>(null);
  const [search, setSearch] = useState('');
  // Phase 1: chain parse result (cross-row conflicts, missing IDs, etc.)
  const [chainResult, setChainResult] = useState<HierarchyChainParseResult | null>(null);
  // Phase 2: employee-level validation (outlet guards, circular deps, etc.)
  const [validation, setValidation] = useState<EmployeeUploadValidationResult | null>(null);
  // Raw rows kept for error-report download
  const [rawRows, setRawRows] = useState<Record<string, string>[]>([]);
  const [isDragOver, setIsDragOver] = useState(false);
  const [parseError, setParseError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [vacantWarning, setVacantWarning] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  // ── Edit-employee (reuses the shared /admin/users EditUserModal) ─────────────
  // The Hierarchy row only holds a denormalized snapshot (employee CODE, not the login
  // CUID), so on edit we fetch the full user by code and open the SAME modal + endpoints
  // the User Accounts page uses — one editor, one set of session-revocation warnings.
  const [editUser, setEditUser] = useState<AdminUser | null>(null);
  // Level/manager dropdown sources for the modal — fetched once and cached (like /admin/users).
  const [employeeOptions, setEmployeeOptions] = useState<EmployeeOptions | null>(null);
  // The row whose full record is being fetched (drives the per-row spinner / disabled state).
  const [loadingEditCode, setLoadingEditCode] = useState<string | null>(null);
  const [editError, setEditError] = useState<string | null>(null);

  // ── Load from API ──────────────────────────────────────────────────────────
  // Resolves true when the list was (re)loaded, false when it could not be — callers that just
  // saved a change must say so instead of showing a stale list as if it were current.
  const loadEmployees = useCallback((): Promise<boolean> => {
    return fetch('/api/admin/hierarchy-config')
      .then((r) => r.json())
      .then((j) => {
        if (j?.success) {
          setEmployees(((j.data.employees ?? []) as HierarchyEmployee[]).filter((e) => !isSideLevel(e?.roleCode)));
          setZonal((j.data.zonal as HierarchyZonalPanel | undefined) ?? null);
          return true;
        }
        return false;
      })
      .catch(() => false);
  }, []);

  useEffect(() => { loadEmployees(); }, [loadEmployees]);

  function showEditError(msg: string) {
    setEditError(msg);
    setTimeout(() => setEditError(null), 4000);
  }

  // Fetch the full user record for a hierarchy row, then open the shared edit modal.
  // ACTIVE, named positions (edit / mark vacant) and VACANT positions (fill with a new person).
  const openEditForEmployee = useCallback(async (emp: HierarchyEmployee) => {
    if (!canEditRow(emp)) return;
    setEditError(null);
    setLoadingEditCode(emp.id);
    try {
      // Level/manager dropdown sources — fetch once, then reuse from state.
      let opts = employeeOptions;
      if (!opts) {
        const optRes = await fetch('/api/admin/sales-users/options');
        if (optRes.ok) {
          const oj = await optRes.json().catch(() => null);
          if (oj?.success && oj.data) {
            opts = oj.data as EmployeeOptions;
            setEmployeeOptions(opts);
          }
        }
      }

      // Exact lookup by employeeCode via the dedicated endpoint — gated on the SAME
      // sales_org:manage_hierarchy permission the edit needs (so no separate users:read),
      // and pagination-free (a `?search=` page could push the exact row off page 1).
      const res = await fetch(`/api/admin/sales-users/by-code/${encodeURIComponent(emp.id)}`);
      const j = await res.json().catch(() => null);
      const match: AdminUser | null = res.ok && j?.success && j.data?.user ? j.data.user : null;
      if (!match) {
        showEditError("Couldn't load this employee to edit.");
        return;
      }
      setEditUser(match);
    } catch {
      showEditError("Couldn't load this employee to edit.");
    } finally {
      setLoadingEditCode(null);
    }
  }, [employeeOptions]);

  // Persist to the backend and CONFIRM the write succeeded before the caller shows success.
  // Resolves only on a confirmed PUT (HTTP ok AND no { success:false } body). On failure it
  // reverts the optimistic list to `prev` and throws with a real message — the swallowed
  // fire-and-forget here is exactly what hid the "shows N then 0 after refresh" round-trip bug.
  const persistEmployees = useCallback(async (list: HierarchyEmployee[]) => {
    const prev = employees;
    setEmployees(list); // optimistic
    let res: Response;
    try {
      res = await fetch('/api/admin/hierarchy-config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ employees: list }),
      });
    } catch (err) {
      setEmployees(prev); // revert — nothing was saved
      throw new Error(
        `Could not reach the server to save the hierarchy: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    let json: { success?: boolean; error?: string; message?: string; data?: { vacantWarning?: string } } = {};
    try { json = await res.json(); } catch { /* non-JSON body — fall through to status check */ }

    if (!res.ok || json.success === false) {
      setEmployees(prev); // revert — the relational write rolled back, so don't show ghost rows
      throw new Error(
        json.error || json.message || `Save failed (HTTP ${res.status}). Please try again.`,
      );
    }
    // Vacant logins (2026-12-22): the server's loud note about rows it saved as VACANT (no phone / named "Vacant").
    // Re-read the list so those rows show as Vacant now (the server overlays the live vacancy), not as typed.
    const warning = json.data?.vacantWarning ?? null;
    setVacantWarning(warning);
    if (warning) void loadEmployees();
  }, [employees, loadEmployees]);

  // ── Stats ──────────────────────────────────────────────────────────────────
  const totalCount       = employees.length;
  const activeCount      = employees.filter(e => e.status === 'ACTIVE').length;
  const placeholderCount = employees.filter(e => e.status === 'PLACEHOLDER').length;

  // ── Logins this save will CLOSE (2026-12-22) ───────────────────────────────
  // The save re-sends the WHOLE list (saved positions + this file), and the server vacates every row whose name is
  // "Vacant…" (hierarchy-persistence vacantRowReason). So an EXISTING ACTIVE position whose resulting name is vacant —
  // renamed in this file, or already named so in the saved list — gets its login closed + signed out, phone dropped.
  const closingLogins = useMemo(() => {
    if (!chainResult || !validation?.canProceed) return [] as Array<{ id: string; name: string; phone: string }>;
    const uploadById = new Map(chainResult.employeeRows.map((r) => [r.employeeId.trim(), r]));
    return employees
      .filter((e) => e.status === 'ACTIVE')
      .map((e) => {
        const row = uploadById.get(e.id);
        const nextName = row ? row.employeeName.trim() : (e.name ?? '');
        return { e, nextName };
      })
      .filter(({ nextName }) => isVacantDisplayName(nextName))
      .map(({ e }) => ({ id: e.id, name: e.name ?? '', phone: maskPhoneTail(e.mobile) }));
  }, [chainResult, validation, employees]);
  const [ackClosing, setAckClosing] = useState(false);
  useEffect(() => { setAckClosing(false); }, [chainResult]);

  // ── Filtered employee list ─────────────────────────────────────────────────
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return employees;
    return employees.filter(e =>
      e.id.toLowerCase().includes(q) ||
      (e.name  ?? '').toLowerCase().includes(q) ||
      (e.mobile ?? '').includes(q),
    );
  }, [employees, search]);

  // ── File parsing ───────────────────────────────────────────────────────────
  const processFile = useCallback((file: File) => {
    setParseError(null);
    setChainResult(null);
    setValidation(null);
    setRawRows([]);
    setSuccessMsg(null);

    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const data     = e.target?.result;
        // SheetJS `type:'array'` expects a Uint8Array, NOT a raw ArrayBuffer. FileReader's
        // readAsArrayBuffer yields an ArrayBuffer — the dev build tolerates it but the PRODUCTION
        // browser bundle cannot read `.length` off it and throws (surfaced as "not a valid .xlsx"
        // on a perfectly valid file). Narrow to ArrayBuffer + convert to Uint8Array explicitly.
        if (!(data instanceof ArrayBuffer)) {
          setParseError('Could not read the file — it appears empty or unreadable. Re-download the template and try again.');
          return;
        }
        const workbook = XLSX.read(new Uint8Array(data), { type: 'array' });
        // Read the first sheet that contains data (skip Dos & Don'ts if present)
        const sheetName = workbook.SheetNames.find(
          n => n !== 'Dos & Don\'ts',
        ) ?? workbook.SheetNames[0];
        const sheet   = workbook.Sheets[sheetName];
        const rows    = XLSX.utils.sheet_to_json<Record<string, string>>(sheet, { defval: '' });

        if (rows.length === 0) {
          setParseError('The uploaded file has no data rows.');
          return;
        }

        // Pass 1: validate the 18-column chain headers
        const headers   = Object.keys(rows[0]);
        const headerErr = validateHierarchyChainHeaders(headers, config);
        if (headerErr) {
          setChainResult({
            headerError: headerErr,
            chainErrors: [],
            employeeRows: [],
            hasErrors: true,
          });
          return;
        }

        // Pass 2: parse + cross-row conflict detection
        const cr = parseHierarchyChainRows(rows, config);
        setChainResult(cr);
        setRawRows(rows);

        if (cr.hasErrors) return; // show chain errors + download button; stop here

        // Pass 3: employee-level validation (outlet guards, circular deps, etc.)
        const empResult = validateEmployeeUpload(cr.employeeRows, employees, config, {
          zonal: zonal?.enabled
            ? {
                label: zonal.label,
                people: zonal.rows.map((r) => ({ code: r.code, mobile: r.mobile })),
                removedCodes: zonal.removedCodes ?? [],
              }
            : undefined,
        });
        setValidation(empResult);
      } catch (err) {
        // Surface the real cause instead of a blanket "not a valid file" — the catch wraps the
        // XLSX read AND the parse/validate passes, so a genuine parse bug must not masquerade as a
        // bad upload (this swallowing hid the real round-trip defect during UAT).
        const detail = err instanceof Error ? err.message : String(err);
        console.error('[hierarchy upload] parse failed:', err);
        setParseError(`Could not read the file: ${detail}. Ensure it is a valid Excel (.xlsx) file from the template.`);
      }
    };
    reader.readAsArrayBuffer(file);
  }, [employees, config, zonal]);

  // ZNM picker for the zonal panel: the chain's ZNM positions (vacant ones included — the zone still exists).
  const znmOptions = useMemo<ZnmOption[]>(
    () =>
      employees
        .filter((e) => (e.roleCode ?? '').toUpperCase() === 'ZNM')
        .map((e) => ({ code: e.id, name: e.name, vacant: e.status === 'PLACEHOLDER' }))
        .sort((a, b) => a.code.localeCompare(b.code)),
    [employees],
  );

  const onFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) processFile(file);
    // Reset input so the same file can be re-uploaded after fixing
    e.target.value = '';
  };

  const onDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragOver(false);
    const file = e.dataTransfer.files[0];
    if (file) processFile(file);
  };

  // ── Confirm upload ─────────────────────────────────────────────────────────
  const confirmUpload = async () => {
    if (!validation?.canProceed || !chainResult) return;
    setConfirming(true);
    setParseError(null);

    // Use the already-deduplicated employeeRows from the chain parse result
    const uploadRows = chainResult.employeeRows;
    const updatedMap = new Map<string, HierarchyEmployee>(
      employees.map(e => [e.id, e]),
    );

    for (const row of uploadRows) {
      const id      = row.employeeId.trim();
      const roleL   = config.find(l => l.roleCode.toUpperCase() === row.hierarchy.toUpperCase());
      const isLeaf  = roleL?.isLeaf ?? false;
      const isRoot  = roleL?.isRoot ?? false;
      const status: HierarchyEmployee['status'] =
        row.employeeName.trim() || row.employeePhone.trim() ? 'ACTIVE' : 'PLACEHOLDER';

      const existing = updatedMap.get(id);
      const newEmp: HierarchyEmployee = {
        id,
        tenantId:   'deoleo',
        roleCode:   roleL?.roleCode ?? row.hierarchy.trim().toUpperCase(),
        roleLabel:  roleL?.roleLabel ?? row.hierarchy.trim().toUpperCase(),
        reportsToId: isRoot ? null : (row.reportingManagerEmployeeId.trim() || null),
        hierarchyPath: existing?.hierarchyPath ?? `/${id}/`, // simplified for demo
        name:    row.employeeName.trim()  || null,
        mobile:  row.employeePhone.trim() || null,
        status,
        hasOutlets:   existing?.hasOutlets    ?? isLeaf,
        hasSubReports: existing?.hasSubReports ?? false,
      };
      updatedMap.set(id, newEmp);
    }

    const newList = Array.from(updatedMap.values());

    try {
      // Only declare success AFTER a confirmed round-trip — a rolled-back relational write
      // (the P2002 level-collision bug) returns an error here and must NOT show the banner.
      await persistEmployees(newList);
    } catch (err) {
      setParseError(
        `Upload could not be saved: ${err instanceof Error ? err.message : String(err)}`,
      );
      setConfirming(false);
      return; // keep the validation panel up so the user can retry; no success banner
    }

    const { creates, updates } = validation.summary;
    setSuccessMsg(
      `Upload confirmed: ${creates} employee${creates !== 1 ? 's' : ''} created, ` +
      `${updates} updated.`,
    );
    setValidation(null);
    setChainResult(null);
    setRawRows([]);
    setConfirming(false);
  };

  // ── Render ─────────────────────────────────────────────────────────────────
  return (
    <div className="space-y-5 fade-in">
      {/* Header */}
      <div className="flex items-center gap-3">
        {/* Scratch-only tenant (owner 2026-12-07): the admin layout shows this page without the loyalty menus, so the
            arrow goes back to the scratch portal (wheel-only: the wheel portal); everyone else keeps /admin/dashboard. */}
        <Link
          href={scratchOnly ? SCRATCH_PORTAL_HOME : wheelOnly ? WHEEL_PORTAL_PATH : '/admin/dashboard'}
          aria-label={scratchOnly ? 'Back to scratch cards' : wheelOnly ? 'Back to Spin the Wheel' : undefined}
          data-testid="hierarchy-back"
          className="p-2 rounded-lg hover:bg-gray-100 transition-colors"
        >
          <ArrowLeft className="h-4 w-4 text-gray-600" />
        </Link>
        <div className="flex-1">
          <h1 className="text-lg font-bold text-gray-900 flex items-center gap-2">
            <Users className="h-5 w-5 text-[var(--brand-primary)]" />
            Employee Hierarchy
          </h1>
          <p className="text-xs text-gray-500">
            Manage sales team structure · Bulk upload via Excel
          </p>
        </div>
        <div className="flex gap-2">
          <button
            data-testid="download-guide"
            onClick={() => downloadGuide(config)}
            className="flex items-center gap-1.5 px-3 py-2 rounded-lg border border-gray-200 bg-white text-gray-700 text-xs font-semibold hover:bg-gray-50 transition-colors"
          >
            <BookOpen className="h-3.5 w-3.5" />
            Download Guide
          </button>
          <button
            data-testid="download-current"
            onClick={() => downloadCurrentHierarchy(employees, config)}
            disabled={employees.length === 0}
            title={employees.length === 0 ? 'No hierarchy saved yet' : 'Download the currently saved hierarchy as Excel'}
            className="flex items-center gap-1.5 px-3 py-2 rounded-lg border border-gray-200 bg-white text-gray-700 text-xs font-semibold hover:bg-gray-50 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Download className="h-3.5 w-3.5" />
            Download Current
          </button>
          <button
            data-testid="download-template"
            onClick={() => downloadTemplate(config)}
            className="flex items-center gap-1.5 px-3 py-2 rounded-lg border border-[var(--brand-primary)] bg-[var(--brand-primary)] text-white text-xs font-semibold hover:opacity-90 transition-opacity"
          >
            <FileSpreadsheet className="h-3.5 w-3.5" />
            Download Template
          </button>
        </div>
      </div>

      {/* Stats */}
      <div className="grid grid-cols-3 gap-3">
        <StatCard label="Total Positions"  value={totalCount}       testId="stat-total" />
        <StatCard label="Active"           value={activeCount}      testId="stat-active" />
        <StatCard label="Vacant positions" value={placeholderCount} testId="stat-placeholder" accent />
      </div>

      {zonal && (
        <ZonalPanel
          zonal={zonal}
          znmOptions={znmOptions}
          znmLabel={displayLabelForTenant(slug, 'ZNM')}
          onReload={loadEmployees}
          editingCode={loadingEditCode}
          onEdit={(code) => {
            const row = zonal.rows.find((r) => r.code === code);
            if (!row) return;
            void openEditForEmployee({
              id: row.code,
              tenantId: slug,
              roleCode: 'ZONAL',
              roleLabel: zonal.label,
              reportsToId: row.nsmCode,
              hierarchyPath: `/${row.code}/`,
              name: row.name,
              mobile: row.mobile,
              status: row.status === 'VACANT' ? 'PLACEHOLDER' : 'ACTIVE',
              hasOutlets: false,
              hasSubReports: false,
            });
          }}
        />
      )}

      {/* Vacant logins (2026-12-22): positions the save treated as VACANT although the file named a person / gave a
          phone — shown LOUDLY (amber, stays until dismissed), never folded into the green success line. */}
      {vacantWarning && (
        <div role="status" data-testid="hierarchy-vacant-warning" className="flex items-start gap-2 bg-amber-50 border border-amber-300 rounded-xl px-4 py-3">
          <AlertTriangle className="h-4 w-4 text-amber-600 flex-shrink-0 mt-0.5" />
          <p className="text-sm text-amber-900 font-medium">{vacantWarning}</p>
          <button
            onClick={() => setVacantWarning(null)}
            aria-label="Dismiss vacant positions notice"
            className="ml-auto p-1 rounded hover:bg-amber-100 text-amber-700"
          >
            <XCircle className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Success banner */}
      {successMsg && (
        <div className="flex items-center gap-2 bg-emerald-50 border border-emerald-200 rounded-xl px-4 py-3">
          <CheckCircle className="h-4 w-4 text-emerald-600 flex-shrink-0" />
          <p className="text-sm text-emerald-800 font-medium">{successMsg}</p>
          <button
            onClick={() => setSuccessMsg(null)}
            className="ml-auto p-1 rounded hover:bg-emerald-100 text-emerald-600"
          >
            <XCircle className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Upload section */}
      <div className="bg-white rounded-xl border border-gray-200 overflow-hidden">
        <div className="px-4 py-3 border-b border-gray-100 flex items-center gap-2">
          <Upload className="h-4 w-4 text-gray-500" />
          <p className="text-sm font-semibold text-gray-800">Upload Employee Hierarchy</p>
        </div>

        {/* Drag & drop area */}
        <div
          onDragOver={(e) => { e.preventDefault(); setIsDragOver(true); }}
          onDragLeave={() => setIsDragOver(false)}
          onDrop={onDrop}
          onClick={() => fileRef.current?.click()}
          className={`mx-4 my-4 border-2 border-dashed rounded-xl p-8 text-center cursor-pointer transition-colors ${
            isDragOver ? 'border-[var(--brand-primary)] bg-red-50' : 'border-gray-200 hover:border-gray-300'
          }`}
        >
          <FileSpreadsheet className="h-8 w-8 text-gray-300 mx-auto mb-3" />
          <p className="text-sm font-medium text-gray-600">
            Drag & drop your Excel file here, or click to browse
          </p>
          <p className="text-xs text-gray-400 mt-1">
            .xlsx only — CSV is not supported · Always use the provided template
          </p>
          <input
            data-testid="hierarchy-upload-input"
            ref={fileRef}
            type="file"
            accept=".xlsx"
            className="hidden"
            onChange={onFileChange}
          />
        </div>

        {/* Parse error */}
        {parseError && (
          <div className="mx-4 mb-4 flex items-center gap-2 bg-red-50 border border-red-200 rounded-lg px-3 py-2.5">
            <AlertTriangle className="h-4 w-4 text-red-600 flex-shrink-0" />
            <p className="text-sm text-red-700">{parseError}</p>
          </div>
        )}

        {/* ── Chain parse results (Phase 1 + 2) ────────────────────────────── */}
        {(chainResult || validation) && (
          <div data-testid="validation-panel" className="mx-4 mb-4 space-y-3">

            {/* Header error */}
            {chainResult?.headerError && (
              <div className="bg-red-50 border border-red-200 rounded-xl p-4">
                <div className="flex items-center gap-2 mb-2">
                  <Shield className="h-4 w-4 text-red-600" />
                  <p className="text-sm font-semibold text-red-800">Header Error — Upload Rejected</p>
                </div>
                <p className="text-sm text-red-700">{chainResult.headerError}</p>
                <p className="text-xs text-red-600 mt-2">
                  Download the template to get the correct 18-column layout, then re-upload.
                </p>
              </div>
            )}

            {/* Chain-level errors (cross-row conflicts, missing IDs, etc.) */}
            {chainResult && !chainResult.headerError && chainResult.hasErrors && (
              <div className="bg-red-50 border border-red-200 rounded-xl p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <XCircle className="h-4 w-4 text-red-600" />
                    <p className="text-sm font-semibold text-red-800">
                      {chainResult.chainErrors.length} issue{chainResult.chainErrors.length !== 1 ? 's' : ''} found — fix and re-upload
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => downloadErrorReport(rawRows, chainResult, config)}
                    className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-red-300 bg-white text-red-700 text-xs font-semibold hover:bg-red-50 transition-colors flex-shrink-0"
                  >
                    <Download className="h-3.5 w-3.5" />
                    Download Error Report
                  </button>
                </div>
                <p className="text-xs text-red-600">
                  The error report is an Excel file with your original data and a Remarks column
                  explaining each issue in plain English. Fix all errors and re-upload.
                </p>
                <div className="space-y-1.5 max-h-64 overflow-y-auto pr-1">
                  {chainResult.chainErrors.map((err, i) => (
                    <div key={i} className="bg-white border border-red-200 rounded-lg px-3 py-2 text-xs text-red-700 space-y-0.5">
                      <div className="flex items-center gap-2">
                        <span className="font-bold uppercase text-[10px] bg-red-100 text-red-600 px-1.5 py-0.5 rounded flex-shrink-0">
                          {err.type.replace(/_/g, ' ')}
                        </span>
                        {err.employeeId && (
                          <span className="font-mono font-semibold text-gray-700">{err.employeeId}</span>
                        )}
                        <span className="text-gray-400 text-[10px]">
                          row{err.rowNums.length > 1 ? 's' : ''} {err.rowNums.join(', ')}
                        </span>
                      </div>
                      <p className="text-red-600">{err.message}</p>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Employee-level validation (Phase 3 — only shown when chain is clean) */}
            {validation && (
              <>
                <div className={`rounded-xl p-4 border ${
                  validation.hasErrors
                    ? 'bg-red-50 border-red-200'
                    : 'bg-emerald-50 border-emerald-200'
                }`}>
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      {validation.hasErrors
                        ? <XCircle className="h-4 w-4 text-red-600" />
                        : <CheckCircle className="h-4 w-4 text-emerald-600" />
                      }
                      <p className={`text-sm font-semibold ${
                        validation.hasErrors ? 'text-red-800' : 'text-emerald-800'
                      }`}>
                        {validation.hasErrors
                          ? `${validation.summary.errors} row${validation.summary.errors !== 1 ? 's' : ''} with errors — fix and re-upload`
                          : 'All rows valid — ready to confirm'
                        }
                      </p>
                    </div>
                    <div className="flex items-center gap-3">
                      {validation.hasErrors && rawRows.length > 0 && (
                        <button
                          type="button"
                          onClick={() => downloadRowErrorReport(rawRows, validation, config)}
                          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-red-300 bg-white text-red-700 text-xs font-semibold hover:bg-red-50 transition-colors flex-shrink-0"
                        >
                          <Download className="h-3.5 w-3.5" />
                          Download Error Report
                        </button>
                      )}
                      <div className="flex gap-3 text-xs text-gray-500">
                        <span>{validation.summary.total} employees</span>
                        <span className="text-blue-600 font-medium">+{validation.summary.creates} new</span>
                        <span className="text-purple-600 font-medium">~{validation.summary.updates} updates</span>
                      </div>
                    </div>
                  </div>
                  {validation.hasErrors && (
                    <p className="text-xs text-red-600 mt-2">
                      The error report is an Excel file with your original rows and a Remarks column
                      explaining every issue. Fix all flagged rows and re-upload the same file.
                    </p>
                  )}
                </div>

                {/* Vacant logins (2026-12-22): rows the server will save as VACANT — said up front, with the codes. */}
                {(() => {
                  const vacantRows = validation.rows.filter((r) =>
                    r.warnings.some((w) => w === VACANT_NAME_WARNING || w === VACANT_NAME_PHONE_WARNING),
                  );
                  const noPhoneRows = validation.rows.filter((r) => r.warnings.includes(VACANT_NO_PHONE_WARNING));
                  if (vacantRows.length === 0 && noPhoneRows.length === 0) return null;
                  return (
                    <div role="status" data-testid="hierarchy-vacant-preview" className="flex items-start gap-2 bg-amber-50 border border-amber-300 rounded-xl px-3 py-2.5">
                      <AlertTriangle className="h-4 w-4 text-amber-600 flex-shrink-0 mt-0.5" />
                      <div className="text-xs text-amber-900 space-y-1">
                        {vacantRows.length > 0 && (
                          <p>
                            <span className="font-semibold">
                              {vacantRows.length} position{vacantRows.length !== 1 ? 's' : ''} named &ldquo;Vacant&rdquo; will be saved as VACANT
                            </span>
                            : {vacantRows.map((r) => r.employeeId).join(', ')}. KYC approvals for their team go to the next manager up.
                          </p>
                        )}
                        {noPhoneRows.length > 0 && (
                          <p>
                            <span className="font-semibold">
                              {noPhoneRows.length} employee{noPhoneRows.length !== 1 ? 's have' : ' has'} no phone
                            </span>{' '}
                            — they can&apos;t log in or approve until a phone is added: {noPhoneRows.map((r) => r.employeeId).join(', ')}.
                          </p>
                        )}
                        <p>Open a row to see why.</p>
                      </div>
                    </div>
                  );
                })()}

                {/* Row results */}
                <div className="space-y-1.5 max-h-64 overflow-y-auto pr-1">
                  {validation.rows.map(row => (
                    <ValidationRowItem key={`${row.rowNum}-${row.employeeId}`} row={row} />
                  ))}
                </div>

                {/* Logins this save will CLOSE (2026-12-22): an existing ACTIVE login whose name is "Vacant…" (in this file,
                    or already in the saved list — every save re-sends the whole list) becomes a vacant position. Named,
                    with a masked phone, and the admin must tick the box before Confirm. */}
                {validation.canProceed && closingLogins.length > 0 && (
                  <div role="status" data-testid="hierarchy-closing-logins" className="rounded-xl border border-red-200 bg-red-50 px-3 py-2.5 text-xs text-red-900 space-y-1.5">
                    <p className="font-semibold">
                      {closingLogins.length} active login{closingLogins.length !== 1 ? 's' : ''} will be closed because the name is &ldquo;Vacant&rdquo;
                      — the phone will NOT be saved; their login will be closed and signed out:
                    </p>
                    <ul className="list-disc pl-5">
                      {closingLogins.map((l) => (
                        <li key={l.id}>{l.id} · {l.name || '(no name)'} · {l.phone || 'no phone'}</li>
                      ))}
                    </ul>
                    <label className="flex items-center gap-2 font-semibold">
                      <input
                        type="checkbox"
                        data-testid="hierarchy-closing-ack"
                        checked={ackClosing}
                        onChange={(e) => setAckClosing(e.target.checked)}
                      />
                      I understand these logins will be closed and signed out
                    </label>
                  </div>
                )}

                {/* Confirm button */}
                {validation.canProceed && (
                  <button
                    data-testid="confirm-upload-btn"
                    onClick={confirmUpload}
                    disabled={confirming || (closingLogins.length > 0 && !ackClosing)}
                    className="w-full py-2.5 rounded-xl bg-[var(--brand-primary)] text-white text-sm font-semibold hover:opacity-90 disabled:opacity-50 transition-opacity"
                  >
                    {confirming ? 'Applying changes…' : `Confirm Upload (${validation.summary.creates + validation.summary.updates} changes)`}
                  </button>
                )}
              </>
            )}
          </div>
        )}
      </div>

      {/* Search + Employee list */}
      <div className="bg-white rounded-xl border border-gray-200 overflow-hidden">
        <div className="px-4 py-3 border-b border-gray-100 flex items-center gap-3">
          <Search className="h-4 w-4 text-gray-400" />
          <input
            data-testid="employee-search"
            type="text"
            placeholder="Search by Employee ID, Name, or Phone…"
            value={search}
            onChange={e => setSearch(e.target.value)}
            className="flex-1 text-sm outline-none bg-transparent placeholder-gray-400"
          />
          {search && (
            <button onClick={() => setSearch('')} className="text-gray-400 hover:text-gray-600">
              <XCircle className="h-4 w-4" />
            </button>
          )}
          <span className="text-xs text-gray-400 flex-shrink-0">{filtered.length} of {totalCount}</span>
        </div>

        {filtered.length === 0 ? (
          <div className="px-4 py-8 text-center">
            <Users className="h-8 w-8 text-gray-200 mx-auto mb-2" />
            <p className="text-sm text-gray-400">No employees match &ldquo;{search}&rdquo;</p>
          </div>
        ) : (
          <div className="divide-y divide-gray-50">
            {filtered.map(emp => (
              <div
                key={emp.id}
                data-testid="employee-row"
                className="px-4 py-3 hover:bg-gray-50 transition-colors"
              >
                <div className="flex items-start gap-3">
                  {/* Role badge + ID */}
                  <div className="flex-shrink-0 w-16">
                    <RoleBadge role={displayLabelForTenant(slug, emp.roleCode)} />
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-mono text-sm font-semibold text-gray-900">{emp.id}</span>
                      <StatusBadge status={emp.status} />
                      {emp.hasOutlets && (
                        <span className="text-[10px] bg-violet-50 text-violet-700 px-1.5 py-0.5 rounded font-medium">
                          has outlets
                        </span>
                      )}
                      {emp.hasSubReports && (
                        <span className="text-[10px] bg-sky-50 text-sky-700 px-1.5 py-0.5 rounded font-medium">
                          has sub-reports
                        </span>
                      )}
                    </div>
                    <p className="text-sm text-gray-700 mt-0.5">
                      {emp.name ?? <span className="text-gray-400 italic">Vacant position</span>}
                    </p>
                    <p className="text-xs text-gray-400 mt-0.5 font-mono">{emp.hierarchyPath}</p>
                  </div>
                  <div className="text-right flex-shrink-0">
                    <p className="text-xs text-gray-500">{emp.mobile ?? '—'}</p>
                    <p className="text-[10px] text-gray-400 mt-0.5">
                      {emp.reportsToId ? `→ ${emp.reportsToId}` : 'Root'}
                    </p>
                  </div>
                  {/* Edit — filled positions (edit, or clear name + phone to mark vacant) and
                      VACANT positions (fill with a new person). Reuses the shared edit modal. */}
                  {canEditRow(emp) && (
                    <button
                      data-testid={`hierarchy-edit-${emp.id}`}
                      onClick={() => openEditForEmployee(emp)}
                      disabled={loadingEditCode === emp.id}
                      aria-label={emp.status === 'PLACEHOLDER' ? `Fill vacant position ${emp.id}` : `Edit ${emp.name}`}
                      title={emp.status === 'PLACEHOLDER' ? 'Fill vacant position' : 'Edit employee'}
                      className="flex-shrink-0 self-center p-1.5 rounded-lg text-gray-400 hover:text-[var(--brand-primary)] hover:bg-gray-100 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      {loadingEditCode === emp.id
                        ? <Loader2 className="h-4 w-4 animate-spin" />
                        : <SquarePen className="h-4 w-4" />}
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Reference — hierarchy levels */}
      <div className="bg-white rounded-xl border border-gray-200 overflow-hidden">
        <button
          type="button"
          className="w-full px-4 py-3 flex items-center justify-between text-sm font-semibold text-gray-700 hover:bg-gray-50 transition-colors"
          onClick={(e) => {
            const el = (e.currentTarget.nextSibling as HTMLElement);
            el.style.display = el.style.display === 'none' ? '' : 'none';
          }}
        >
          <span className="flex items-center gap-2">
            <Info className="h-4 w-4 text-gray-400" />
            Hierarchy Level Reference
          </span>
          <ChevronDown className="h-4 w-4 text-gray-400" />
        </button>
        <div style={{ display: 'none' }} className="border-t border-gray-100">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-gray-50 border-b border-gray-100">
                <th className="text-left px-4 py-2 text-xs font-semibold text-gray-500">Level</th>
                <th className="text-left px-4 py-2 text-xs font-semibold text-gray-500">Role</th>
                <th className="text-left px-4 py-2 text-xs font-semibold text-gray-500">Owns Outlets</th>
                <th className="text-left px-4 py-2 text-xs font-semibold text-gray-500">Root</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-50">
              {[...config].reverse().map(l => (
                <tr key={l.level} className="hover:bg-gray-50">
                  <td className="px-4 py-2 text-gray-500 text-xs">{l.level}</td>
                  <td className="px-4 py-2 font-mono font-bold text-gray-900">{l.displayLabel ?? l.roleCode}</td>
                  <td className="px-4 py-2 text-xs">{l.isLeaf ? '✓ Yes' : '—'}</td>
                  <td className="px-4 py-2 text-xs">{l.isRoot ? '✓ Yes' : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Edit-employee modal — the shared /admin/users editor, opened with the fetched user.
          On save: re-fetch the hierarchy snapshot (name / level / reports-to may have changed)
          and show the page's success banner. */}
      {editUser && (
        <EditUserModal
          user={editUser}
          roles={[]}
          employeeOptions={employeeOptions}
          onClose={() => setEditUser(null)}
          onSaved={(r) => {
            // A save that committed with a problem shows as a WARNING (the dialog stays open with
            // "Retry sign-out"); otherwise a specific success message.
            if (r?.warning) showEditError(r.warning);
            else setSuccessMsg(r?.message ?? 'Employee updated.');
            void loadEmployees().then((ok) => {
              if (!ok) showEditError('Saved, but the list could not be refreshed — reload the page to see the change.');
            });
          }}
        />
      )}

      {/* Edit-load error toast (no silent failure). */}
      {editError && (
        <div className="fixed bottom-6 right-6 z-[70] flex items-center gap-2 bg-red-600 text-white text-sm font-medium px-4 py-2.5 rounded-xl shadow-lg">
          <AlertTriangle className="w-4 h-4 flex-shrink-0" />
          <span>{editError}</span>
          <button onClick={() => setEditError(null)} className="ml-1 opacity-80 hover:opacity-100" aria-label="Dismiss">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
    </div>
  );
}
