/**
 * employee-hierarchy.ts
 *
 * Core validation and processing for the employee hierarchy bulk upload.
 * Pure functions — no DOM, no Prisma, safe for use in tests and API routes.
 *
 * Design:
 *  • Two-pass validation: Pass 1 (headers) → Pass 2 (rows).
 *  • All row errors accumulate — the user sees every problem at once.
 *  • Tenant hierarchy config replaces every hardcoded role name.
 *  • Employee IDs are position/territory codes, not person identifiers.
 *  • A manager can be defined anywhere in the same upload file (two-pass safe).
 */

import * as XLSX from 'xlsx';
import { aoaToSheetSafe } from '@/lib/xlsx-safe';
import { isSideLevel } from '@/lib/zonal';
import type {
  TenantHierarchyLevel,
  HierarchyEmployee,
  EmployeeUploadRow,
  EmployeeRowValidationResult,
  EmployeeUploadValidationResult,
  HierarchyChainRowError,
  HierarchyChainParseResult,
} from '@/types';

// ─── Re-export types for convenience ─────────────────────────────────────────

export type {
  TenantHierarchyLevel,
  HierarchyEmployee,
  EmployeeUploadRow,
  HierarchyChainRowError,
  HierarchyChainParseResult,
};

// ─── Required columns (user-specified order) ─────────────────────────────────

export const REQUIRED_HEADERS = [
  'Hierarchy',
  'Employee ID',
  'Employee Name',
  'Employee Phone Number',
  'Reporting Manager Hierarchy',
  'Reporting Manager Employee ID',
] as const;

// ─── Deoleo hierarchy config (tenant default) ─────────────────────────────────
// XSR < SO < ASM < RSM < ZNM < NSM

export const DEOLEO_HIERARCHY: TenantHierarchyLevel[] = [
  { tenantId: 'deoleo', level: 1, roleCode: 'XSR', roleLabel: 'XSR', isLeaf: true,  isRoot: false },
  { tenantId: 'deoleo', level: 2, roleCode: 'SO',  roleLabel: 'SO',  isLeaf: false, isRoot: false },
  { tenantId: 'deoleo', level: 3, roleCode: 'ASM', roleLabel: 'ASM', isLeaf: false, isRoot: false },
  { tenantId: 'deoleo', level: 4, roleCode: 'RSM', roleLabel: 'RSM', isLeaf: false, isRoot: false },
  { tenantId: 'deoleo', level: 5, roleCode: 'ZNM', roleLabel: 'ZNM', isLeaf: false, isRoot: false },
  { tenantId: 'deoleo', level: 6, roleCode: 'NSM', roleLabel: 'NSM', isLeaf: false, isRoot: true  },
];

// ─── Bajaj hierarchy config (nomenclature rename — codes UNCHANGED) ────────────
// Internal role codes stay XSR/SO/ASM/RSM/ZNM/NSM (the machine identifiers); only the
// display labels + column headers are Bajaj-specific. See docs/plans/BAJAJ-HIERARCHY-RENAME.md.
//   code  display  idHeader
//   XSR → ISR      ISR Code
//   SO  → SO       SO HQ
//   ASM → ASM      ASM HQ
//   RSM → SM       SM HQ
//   ZNM → ZH       ZH HQ
//   NSM → NSM      NSM HQ

export const BAJAJ_HIERARCHY: TenantHierarchyLevel[] = [
  { tenantId: 'bajaj', level: 1, roleCode: 'XSR', roleLabel: 'XSR', isLeaf: true,  isRoot: false, displayLabel: 'ISR', idHeader: 'ISR Code' },
  { tenantId: 'bajaj', level: 2, roleCode: 'SO',  roleLabel: 'SO',  isLeaf: false, isRoot: false, displayLabel: 'SO',  idHeader: 'SO HQ'    },
  { tenantId: 'bajaj', level: 3, roleCode: 'ASM', roleLabel: 'ASM', isLeaf: false, isRoot: false, displayLabel: 'ASM', idHeader: 'ASM HQ'   },
  { tenantId: 'bajaj', level: 4, roleCode: 'RSM', roleLabel: 'RSM', isLeaf: false, isRoot: false, displayLabel: 'SM',  idHeader: 'SM HQ'    },
  { tenantId: 'bajaj', level: 5, roleCode: 'ZNM', roleLabel: 'ZNM', isLeaf: false, isRoot: false, displayLabel: 'ZH',  idHeader: 'ZH HQ'    },
  { tenantId: 'bajaj', level: 6, roleCode: 'NSM', roleLabel: 'NSM', isLeaf: false, isRoot: true,  displayLabel: 'NSM', idHeader: 'NSM HQ'   },
];

/**
 * Resolve the hierarchy config for a tenant slug. Bajaj gets the renamed-label config;
 * every other tenant (Deoleo included) gets DEOLEO_HIERARCHY — byte-identical behavior.
 */
export function hierarchyConfigForTenant(slug: string): TenantHierarchyLevel[] {
  return (slug ?? '').trim().toLowerCase() === 'bajaj' ? BAJAJ_HIERARCHY : DEOLEO_HIERARCHY;
}

// ─── Per-level header / label helpers ─────────────────────────────────────────
// A level's columns derive from these so Deoleo (no displayLabel/idHeader) stays
// byte-identical while Bajaj renders its renamed headers.

/** ID-column header: `level.idHeader ?? `${roleCode} ID``. */
function levelIdHeader(l: TenantHierarchyLevel): string {
  return l.idHeader ?? `${l.roleCode} ID`;
}
/** Name-column header: `${displayLabel ?? roleCode} Name`. */
function levelNameHeader(l: TenantHierarchyLevel): string {
  return `${l.displayLabel ?? l.roleCode} Name`;
}
/** Phone-column header (FE uses "Phone", not "Phone Number"): `${displayLabel ?? roleCode} Phone`. */
function levelPhoneHeader(l: TenantHierarchyLevel): string {
  return `${l.displayLabel ?? l.roleCode} Phone`;
}
/** Display label used in guidance text / badges: `displayLabel ?? roleCode`. */
function levelLabel(l: TenantHierarchyLevel): string {
  return l.displayLabel ?? l.roleCode;
}
/** Legacy (code-based) headers — accepted on READ for backward-compat with existing uploads. */
function legacyIdHeader(l: TenantHierarchyLevel): string    { return `${l.roleCode} ID`; }
function legacyNameHeader(l: TenantHierarchyLevel): string  { return `${l.roleCode} Name`; }
function legacyPhoneHeader(l: TenantHierarchyLevel): string { return `${l.roleCode} Phone`; }

/**
 * Per-level column readers (leaf→root). Each entry carries the CANONICAL output header
 * for the level's ID/Name/Phone plus a reader that accepts the new header OR the legacy
 * `${roleCode} …` header (backward-compat). Shared by header generation, parsing and the
 * error-report sheet so all three agree on the column set. Deoleo: new === legacy ⇒
 * byte-identical.
 */
function chainColumnReaders(
  config: TenantHierarchyLevel[],
): { header: string; read: (raw: Record<string, unknown>) => string }[] {
  const sorted = [...config].sort((a, b) => a.level - b.level);
  return sorted.flatMap(l => [
    { header: levelIdHeader(l),    read: (raw: Record<string, unknown>) => String(raw[levelIdHeader(l)]    ?? raw[legacyIdHeader(l)]    ?? '') },
    { header: levelNameHeader(l),  read: (raw: Record<string, unknown>) => String(raw[levelNameHeader(l)]  ?? raw[legacyNameHeader(l)]  ?? '') },
    { header: levelPhoneHeader(l), read: (raw: Record<string, unknown>) => String(raw[levelPhoneHeader(l)] ?? raw[legacyPhoneHeader(l)] ?? '') },
  ]);
}

// ─── Exported helpers for sibling FE streams (outlet / sales) ──────────────────

/** The leaf level's ID-column header for a tenant ("ISR Code" bajaj / "XSR ID" deoleo). */
export function leafIdHeaderForTenant(slug: string): string {
  const config = hierarchyConfigForTenant(slug);
  const leaf = config.find(l => l.isLeaf) ?? config[0];
  return levelIdHeader(leaf);
}

/** The display label for an internal role code under a tenant (falls back to the code). */
export function displayLabelForTenant(slug: string, code: string): string {
  const config = hierarchyConfigForTenant(slug);
  const n = (code ?? '').trim().toUpperCase();
  const level = config.find(l => l.roleCode.toUpperCase() === n);
  return level ? levelLabel(level) : code;
}

// ─── Mock employee store (localStorage-backed for demo) ───────────────────────

const STORE_KEY = 'hierarchy_employees_v1';

export const MOCK_EMPLOYEES: HierarchyEmployee[] = [
  {
    id: 'NSM-01',   tenantId: 'deoleo', roleCode: 'NSM', roleLabel: 'NSM',
    reportsToId: null,       hierarchyPath: '/NSM-01/',
    name: 'Anand Rao',       mobile: '9900000001', status: 'ACTIVE',
    hasOutlets: false,       hasSubReports: true,
  },
  {
    id: 'ZNM-W1',   tenantId: 'deoleo', roleCode: 'ZNM', roleLabel: 'ZNM',
    reportsToId: 'NSM-01',   hierarchyPath: '/NSM-01/ZNM-W1/',
    name: 'Vikram Singh',    mobile: '9900000002', status: 'ACTIVE',
    hasOutlets: false,       hasSubReports: true,
  },
  {
    id: 'RSM-MH',   tenantId: 'deoleo', roleCode: 'RSM', roleLabel: 'RSM',
    reportsToId: 'ZNM-W1',  hierarchyPath: '/NSM-01/ZNM-W1/RSM-MH/',
    name: 'Suresh Nair',     mobile: '9900000003', status: 'ACTIVE',
    hasOutlets: false,       hasSubReports: true,
  },
  {
    id: 'ASM-MUM',  tenantId: 'deoleo', roleCode: 'ASM', roleLabel: 'ASM',
    reportsToId: 'RSM-MH',  hierarchyPath: '/NSM-01/ZNM-W1/RSM-MH/ASM-MUM/',
    name: 'Priya Mehta',     mobile: '9900000007', status: 'ACTIVE',
    hasOutlets: false,       hasSubReports: true,
  },
  {
    id: 'ASM-PUN',  tenantId: 'deoleo', roleCode: 'ASM', roleLabel: 'ASM',
    reportsToId: 'RSM-MH',  hierarchyPath: '/NSM-01/ZNM-W1/RSM-MH/ASM-PUN/',
    name: 'Anita Desai',     mobile: '9900000008', status: 'ACTIVE',
    hasOutlets: false,       hasSubReports: true,
  },
  {
    id: 'SO-MUM1',  tenantId: 'deoleo', roleCode: 'SO',  roleLabel: 'SO',
    reportsToId: 'ASM-MUM', hierarchyPath: '/NSM-01/ZNM-W1/RSM-MH/ASM-MUM/SO-MUM1/',
    name: 'Rajesh Kumar',    mobile: '9900000028', status: 'ACTIVE',
    hasOutlets: false,       hasSubReports: true,
  },
  {
    id: 'SO-PUN1',  tenantId: 'deoleo', roleCode: 'SO',  roleLabel: 'SO',
    reportsToId: 'ASM-PUN', hierarchyPath: '/NSM-01/ZNM-W1/RSM-MH/ASM-PUN/SO-PUN1/',
    name: 'Ramesh Gupta',    mobile: '9900000029', status: 'ACTIVE',
    hasOutlets: false,       hasSubReports: true,
  },
  {
    id: 'SO-MUM2',  tenantId: 'deoleo', roleCode: 'SO',  roleLabel: 'SO',
    reportsToId: 'ASM-MUM', hierarchyPath: '/NSM-01/ZNM-W1/RSM-MH/ASM-MUM/SO-MUM2/',
    name: null,              mobile: null,         status: 'PLACEHOLDER',
    hasOutlets: false,       hasSubReports: false,
  },
  {
    id: 'ISR-M001', tenantId: 'deoleo', roleCode: 'XSR', roleLabel: 'XSR',
    reportsToId: 'SO-MUM1', hierarchyPath: '/NSM-01/ZNM-W1/RSM-MH/ASM-MUM/SO-MUM1/ISR-M001/',
    name: 'Anil Sharma',     mobile: '9900000041', status: 'ACTIVE',
    hasOutlets: true,        hasSubReports: false,
  },
  {
    id: 'ISR-M002', tenantId: 'deoleo', roleCode: 'XSR', roleLabel: 'XSR',
    reportsToId: 'SO-MUM1', hierarchyPath: '/NSM-01/ZNM-W1/RSM-MH/ASM-MUM/SO-MUM1/ISR-M002/',
    name: null,              mobile: null,         status: 'PLACEHOLDER',
    hasOutlets: false,       hasSubReports: false,
  },
  {
    id: 'ISR-P001', tenantId: 'deoleo', roleCode: 'XSR', roleLabel: 'XSR',
    reportsToId: 'SO-PUN1', hierarchyPath: '/NSM-01/ZNM-W1/RSM-MH/ASM-PUN/SO-PUN1/ISR-P001/',
    name: 'Sanjay Patel',    mobile: '9900000042', status: 'ACTIVE',
    hasOutlets: true,        hasSubReports: false,
  },
];

export function getEmployees(): HierarchyEmployee[] {
  if (typeof window === 'undefined') return MOCK_EMPLOYEES;
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) return JSON.parse(raw) as HierarchyEmployee[];
  } catch { /* ignore */ }
  return MOCK_EMPLOYEES;
}

export function saveEmployees(employees: HierarchyEmployee[]): void {
  if (typeof window === 'undefined') return;
  try { localStorage.setItem(STORE_KEY, JSON.stringify(employees)); }
  catch { /* ignore */ }
}

// ─── Validation helpers ───────────────────────────────────────────────────────

/** Phone is valid if blank OR exactly 10 digits */
export function validatePhone(phone: string): boolean {
  const t = phone.trim();
  if (t === '') return true;
  return /^\d{10}$/.test(t);
}

/** Strip non-digits for comparison */
export function normalisePhone(phone: string): string {
  return phone.trim().replace(/\D/g, '');
}

/**
 * Case-insensitive role lookup in tenant config. Matches the internal role CODE and,
 * when a tenant defines one, its display LABEL alias (e.g. Bajaj ISR→XSR, SM→RSM, ZH→ZNM)
 * so an uploaded "Hierarchy" value using the renamed label still resolves. Deoleo has no
 * displayLabel, so only the code matches — byte-identical.
 */
export function resolveRole(
  roleInput: string,
  config: TenantHierarchyLevel[],
): TenantHierarchyLevel | null {
  const n = roleInput.trim().toUpperCase();
  if (!n) return null;
  return config.find(
    l => l.roleCode.toUpperCase() === n || (l.displayLabel ?? '').toUpperCase() === n,
  ) ?? null;
}

// ─── Pass 1: header validation ────────────────────────────────────────────────

/**
 * Returns null if all required headers are present; otherwise returns an
 * error string naming ALL missing columns at once.
 */
export function validateHeaders(headers: string[]): string | null {
  const normalised = headers.map(h => h.trim());
  const missing = (REQUIRED_HEADERS as readonly string[]).filter(h => !normalised.includes(h));
  if (missing.length === 0) return null;
  return (
    `Missing required column(s): ${missing.join(', ')}. ` +
    `Expected columns: ${REQUIRED_HEADERS.join(', ')}.`
  );
}

// ─── Pass 2: row validation ───────────────────────────────────────────────────

/**
 * Vacant logins (owner-approved PLATFORM-WIDE 2026-12-22): does this name say the position is vacant? The SAME matcher
 * as the server's `isVacantDisplayName` (api/src/admin-core/hierarchy-persistence.ts) — keep the two identical.
 */
export function isVacantDisplayName(name: string | null | undefined): boolean {
  const n = (name ?? '').trim();
  if (!n) return false;
  return /^\(?\s*vacan(?:t|cy)(?![a-z])/i.test(n) || /^(?:position|post)[\s_-]+vacan(?:t|cy)(?![a-z])/i.test(n);
}

/** Informational: a named person with no phone is saved as today, but can't log in or approve until a phone is added. */
export const VACANT_NO_PHONE_WARNING =
  'No phone number — this person can\'t log in or approve until a phone is added (until then, KYC approvals for their team go to the next manager up).';
export const VACANT_NAME_WARNING =
  'The name says "Vacant" — this position will be saved as VACANT. Enter the person\'s real name to give it to them.';
export const VACANT_NAME_PHONE_WARNING =
  'The name says "Vacant" — this position will be saved as VACANT and the phone in this row will NOT be saved. Enter the person\'s real name to give it to them.';

/**
 * Validate all upload rows against the tenant hierarchy config and existing
 * employee data.  Pure — no side effects.
 *
 * Key rules enforced:
 *  0. (warning) a "Vacant…" name is saved as a VACANT position; a named person with no phone can't log in / approve
 *  1. Employee ID required & unique within upload
 *  2. Employee ID format: alphanumeric + hyphens only
 *  3. Phone 10 digits or blank; unique system-wide
 *  4. Hierarchy (role) must match tenant config
 *  5. Root role (NSM) must have no manager columns
 *  6. Non-root roles must have a manager
 *  7. Manager must exist (in system or same upload)
 *  8. Manager hierarchy must be exactly one level above
 *  9. Reporting Manager Hierarchy column must match manager's actual role
 * 10. Employees with outlets cannot change hierarchy
 * 11. Employees with sub-reports cannot change hierarchy
 * 12. Circular dependency detection
 */
export function validateEmployeeUpload(
  rows: EmployeeUploadRow[],
  existingEmployees: HierarchyEmployee[],
  hierarchyConfig: TenantHierarchyLevel[],
  /**
   * ZTMSE (owner 2026-12-10): the tenant's zonal admins (from GET /admin/hierarchy-config → `zonal`). They are
   * managed in the zonal panel, never in the chain file: a row using a zonal admin's ID, reporting to one, or
   * reusing one's phone is refused here (the backend refuses it too). Omitted → no zonal checks (unchanged).
   */
  opts: {
    zonal?: {
      label: string;
      people: ReadonlyArray<{ code: string; mobile: string | null }>;
      /** IDs of removed zonal admins — never reusable in the chain file. */
      removedCodes?: ReadonlyArray<string>;
    };
  } = {},
): EmployeeUploadValidationResult {
  const zonalLabel = opts.zonal?.label ?? '';
  const zonalCodes = new Set((opts.zonal?.people ?? []).map(p => p.code));
  const removedZonalCodes = new Set(opts.zonal?.removedCodes ?? []);
  const zonalPhones = new Map<string, string>(
    (opts.zonal?.people ?? [])
      .filter(p => p.mobile)
      .map(p => [normalisePhone(p.mobile as string), p.code]),
  );

  // ── Build lookups ──────────────────────────────────────────────────────────
  const existingById = new Map<string, HierarchyEmployee>(
    existingEmployees.map(e => [e.id, e]),
  );

  // Existing phones (normalised) → employee id
  const existingPhones = new Map<string, string>(
    existingEmployees
      .filter(e => e.mobile)
      .map(e => [normalisePhone(e.mobile!), e.id]),
  );

  // Also build a map from the entire upload so managers can be defined anywhere
  const uploadById = new Map<string, EmployeeUploadRow>(
    rows
      .filter(r => r.employeeId.trim() !== '')
      .map(r => [r.employeeId.trim(), r]),
  );

  // Track IDs and phones seen within THIS upload
  const seenIds    = new Map<string, number>(); // id  → first rowNum
  const seenPhones = new Map<string, number>(); // normalised phone → first rowNum

  const results: EmployeeRowValidationResult[] = [];

  for (const row of rows) {
    const employeeId  = row.employeeId.trim();
    const hierarchy   = row.hierarchy.trim();
    const name        = row.employeeName.trim();
    const phone       = row.employeePhone.trim();
    const mgrHierarchy = row.reportingManagerHierarchy.trim();
    const mgrId        = row.reportingManagerEmployeeId.trim();

    const errors: string[] = [];
    const warnings: string[] = [];

    // ── Skip entirely blank rows ───────────────────────────────────────────
    if (!employeeId && !hierarchy && !name && !phone && !mgrId && !mgrHierarchy) {
      continue;
    }

    // ── Employee ID ────────────────────────────────────────────────────────
    // No character-set restriction (owner decision 2026-06-25): Employee IDs may
    // contain spaces, colons, etc. Exports are .xlsx (SheetJS quotes cells), and
    // the ID is only ever used as an exact-match join key — never split/parsed or
    // placed in a URL — so arbitrary strings are safe. Still required + unique.
    if (!employeeId) {
      errors.push('Employee ID is required.');
    } else if (removedZonalCodes.has(employeeId)) {
      errors.push(`"${employeeId}" belonged to a removed ${zonalLabel} — use a new ID.`);
    } else if (zonalCodes.has(employeeId)) {
      errors.push(
        `"${employeeId}" is a ${zonalLabel}. ${zonalLabel}s are managed in the ${zonalLabel} panel on this page, ` +
        `not in the chain file — remove this row.`,
      );
    } else {
      if (seenIds.has(employeeId)) {
        errors.push(
          `Duplicate Employee ID "${employeeId}" — already appears in row ${seenIds.get(employeeId)}.`,
        );
      } else {
        seenIds.set(employeeId, row.rowNum);
      }
    }

    // ── Hierarchy / role ───────────────────────────────────────────────────
    let levelConfig: TenantHierarchyLevel | null = null;
    if (!hierarchy) {
      errors.push('Hierarchy (role) is required.');
    } else {
      levelConfig = resolveRole(hierarchy, hierarchyConfig);
      if (!levelConfig) {
        const valid = hierarchyConfig.map(l => l.roleCode).join(', ');
        errors.push(`"${hierarchy}" is not a valid hierarchy level. Valid levels: ${valid}.`);
      }
    }

    // ── Phone ──────────────────────────────────────────────────────────────
    const normPhone = normalisePhone(phone);
    if (phone !== '' && !validatePhone(phone)) {
      errors.push(
        `Phone "${phone}" must be exactly 10 digits or left blank (no spaces, no +91).`,
      );
    } else if (normPhone !== '' && !isVacantDisplayName(name)) {
      // (A vacant-NAMED row's phone is never saved — the server makes it a vacant position — so it reserves nothing.)
      // Phone uniqueness vs the zonal admins (managed outside the chain)
      const zonalOwner = zonalPhones.get(normPhone);
      if (zonalOwner && zonalOwner !== employeeId) {
        errors.push(`Phone ${phone} is already registered to ${zonalLabel} "${zonalOwner}".`);
      }
      // Phone uniqueness vs existing employees
      const existingOwner = existingPhones.get(normPhone);
      if (existingOwner && existingOwner !== employeeId) {
        errors.push(
          `Phone ${phone} is already registered to employee "${existingOwner}".`,
        );
      }
      // Phone uniqueness within this upload
      if (seenPhones.has(normPhone)) {
        errors.push(
          `Phone ${phone} is duplicated — already used in row ${seenPhones.get(normPhone)}.`,
        );
      } else {
        seenPhones.set(normPhone, row.rowNum);
      }
    }

    // ── Manager rules (only proceed if role resolved cleanly) ─────────────
    if (levelConfig) {
      if (levelConfig.isRoot) {
        // Root (NSM): must NOT have a manager
        if (mgrId) {
          errors.push(
            `${levelConfig.roleCode} is the root level and must not have a ` +
            `Reporting Manager Employee ID.`,
          );
        }
        if (mgrHierarchy) {
          errors.push(
            `${levelConfig.roleCode} is the root level and must not have a ` +
            `Reporting Manager Hierarchy.`,
          );
        }
      } else {
        // Non-root: must HAVE a manager
        if (!mgrId) {
          errors.push(
            `Reporting Manager Employee ID is required for ${levelConfig.roleCode}.`,
          );
        }
        if (!mgrHierarchy) {
          errors.push(
            `Reporting Manager Hierarchy is required for ${levelConfig.roleCode}.`,
          );
        }

        // Manager must exist and be the right level
        if (mgrId && zonalCodes.has(mgrId)) {
          errors.push(
            `"${mgrId}" is a ${zonalLabel} — nobody reports to a ${zonalLabel}. Pick their manager in the reporting chain.`,
          );
        } else if (mgrId) {
          const existingMgr = existingById.get(mgrId);
          const uploadMgr   = uploadById.get(mgrId);

          if (!existingMgr && !uploadMgr) {
            errors.push(
              `Reporting Manager "${mgrId}" not found in the system or in this upload.`,
            );
          } else {
            // Determine manager's role code
            const mgrRoleCode = existingMgr
              ? existingMgr.roleCode
              : resolveRole(uploadMgr!.hierarchy, hierarchyConfig)?.roleCode ?? uploadMgr!.hierarchy.trim().toUpperCase();

            const mgrLevelCfg = resolveRole(mgrRoleCode, hierarchyConfig);

            if (mgrLevelCfg) {
              const expectedLevel = levelConfig.level + 1;
              if (mgrLevelCfg.level !== expectedLevel) {
                const expectedRole = hierarchyConfig.find(l => l.level === expectedLevel);
                errors.push(
                  `${levelConfig.roleCode} must report to ${expectedRole?.roleCode ?? `level ${expectedLevel}`}. ` +
                  `"${mgrId}" is ${mgrLevelCfg.roleCode} (level ${mgrLevelCfg.level}), ` +
                  `but expected level ${expectedLevel}.`,
                );
              }

              // Cross-check: "Reporting Manager Hierarchy" column vs actual role
              if (
                mgrHierarchy &&
                mgrLevelCfg.roleCode.toUpperCase() !== mgrHierarchy.toUpperCase()
              ) {
                errors.push(
                  `Reporting Manager Hierarchy says "${mgrHierarchy}" but ` +
                  `"${mgrId}" is actually ${mgrLevelCfg.roleCode}. Please correct the column.`,
                );
              }
            }

            // Circular dependency check
            if (employeeId && !errors.some(e => e.includes('Circular'))) {
              if (wouldCreateCycle(employeeId, mgrId, existingById, uploadById)) {
                errors.push(
                  `Circular hierarchy detected: setting "${mgrId}" as manager of ` +
                  `"${employeeId}" would create a reporting loop.`,
                );
              }
            }
          }
        }
      }
    }

    // ── Business rules: hierarchy change checks ────────────────────────────
    if (employeeId && levelConfig && errors.length === 0) {
      const existing = existingById.get(employeeId);
      if (existing) {
        const roleChanged    = existing.roleCode.toUpperCase() !== levelConfig.roleCode.toUpperCase();

        // A ROLE/level change for an outlet/sub-report holder is blocked: their
        // outlets and team subtree don't automatically move with a level change,
        // so the operator must reassign/replace first.
        //
        // A PURE reporting-manager change (same role, only reportsToId differs) is
        // a legitimate reporting-line reorg and is allowed even for outlet/sub-report
        // holders: the employee keeps their outlets, their sub-report subtree moves
        // with them, and reporting cycles are already caught by the wouldCreateCycle
        // check above. This matches the backend single-employee edit
        // (admin-core.service.ts updateEmployee), which has no such guard.
        if (roleChanged) {
          if (existing.hasOutlets) {
            errors.push(
              `"${employeeId}" has outlets assigned. ` +
              `Reassign all outlets before changing their hierarchy position.`,
            );
          }
          if (existing.hasSubReports) {
            errors.push(
              `"${employeeId}" has team members reporting to them. ` +
              `Create a replacement employee first, then move "${employeeId}".`,
            );
          }
        }
      }
    }

    // ── Determine action ───────────────────────────────────────────────────
    let action: EmployeeRowValidationResult['action'] = 'SKIP';

    if (errors.length === 0 && employeeId) {
      const existing = existingById.get(employeeId);
      if (!existing) {
        action = 'CREATE';
      } else {
        const roleChanged    = levelConfig
          ? existing.roleCode.toUpperCase() !== levelConfig.roleCode.toUpperCase()
          : false;
        const managerChanged = mgrId !== (existing.reportsToId ?? '');
        action = (roleChanged || managerChanged) ? 'UPDATE_HIERARCHY' : 'UPDATE_INFO';
      }
    }

    // PLACEHOLDER warning
    if (action === 'CREATE' && !name && !phone) {
      warnings.push('No name or phone provided — this will create a PLACEHOLDER position.');
    }
    // Vacant logins (owner 2026-12-22): a "Vacant"-named row is saved as a VACANT position (the server rule,
    // hierarchy-persistence vacantRowReason); a named person with no phone is saved as today but can't log in or
    // approve — say so BEFORE the upload, never silently.
    if (action !== 'SKIP') {
      if (isVacantDisplayName(name)) {
        warnings.push(phone ? VACANT_NAME_PHONE_WARNING : VACANT_NAME_WARNING);
      } else if (name && !phone) {
        warnings.push(VACANT_NO_PHONE_WARNING);
      }
    }

    results.push({
      rowNum: row.rowNum,
      employeeId,
      status: errors.length > 0 ? 'ERROR' : warnings.length > 0 ? 'WARNING' : 'OK',
      errors,
      warnings,
      action,
    });
  }

  // ── Summary ────────────────────────────────────────────────────────────────
  const creates  = results.filter(r => r.action === 'CREATE').length;
  const updates  = results.filter(
    r => r.action === 'UPDATE_INFO' || r.action === 'UPDATE_HIERARCHY',
  ).length;
  const errCount = results.filter(r => r.status === 'ERROR').length;

  return {
    headerError: null,
    rows: results,
    hasErrors: errCount > 0,
    canProceed: errCount === 0 && results.length > 0,
    summary: { total: results.length, creates, updates, errors: errCount },
  };
}

// ─── Circular dependency check ────────────────────────────────────────────────

function wouldCreateCycle(
  employeeId: string,
  proposedManagerId: string,
  existingById: Map<string, HierarchyEmployee>,
  uploadById: Map<string, EmployeeUploadRow>,
  visited = new Set<string>(),
): boolean {
  if (proposedManagerId === employeeId) return true;
  if (visited.has(proposedManagerId)) return false;
  visited.add(proposedManagerId);

  // Find the proposed manager's own manager
  const uploadMgr   = uploadById.get(proposedManagerId);
  const existingMgr = existingById.get(proposedManagerId);

  const nextMgrId = uploadMgr?.reportingManagerEmployeeId.trim()
    || existingMgr?.reportsToId
    || null;

  if (!nextMgrId) return false;
  return wouldCreateCycle(employeeId, nextMgrId, existingById, uploadById, visited);
}

// ─── Hierarchy path computation ───────────────────────────────────────────────

export function computeHierarchyPath(
  employeeId: string,
  reportsToId: string | null,
  existingById: Map<string, HierarchyEmployee>,
): string {
  if (!reportsToId) return `/${employeeId}/`;
  const manager = existingById.get(reportsToId);
  const managerPath = manager ? manager.hierarchyPath : `/${reportsToId}/`;
  return `${managerPath}${employeeId}/`;
}

// ─── Parse Excel rows into EmployeeUploadRow[] ────────────────────────────────

/**
 * Given an array of raw row objects (key = column header, value = cell string),
 * converts them to typed EmployeeUploadRow[]  (row numbers are 1-based).
 */
export function parseUploadRows(
  rawRows: Record<string, string>[],
): EmployeeUploadRow[] {
  return rawRows.map((raw, idx) => ({
    rowNum:                      idx + 2, // row 1 = header
    // String() coerces numeric cells — SheetJS returns NUMBERS for numeric cells (phones,
    // numeric IDs), and `(v ?? '')` keeps a number, so a bare `.trim()` throws "trim is not a
    // function". The Record<string,string> type is a runtime lie; coerce before trimming.
    hierarchy:                   String(raw['Hierarchy']                   ?? '').trim(),
    employeeId:                  String(raw['Employee ID']                 ?? '').trim(),
    employeeName:                String(raw['Employee Name']               ?? '').trim(),
    employeePhone:               String(raw['Employee Phone Number']       ?? '').trim(),
    reportingManagerHierarchy:   String(raw['Reporting Manager Hierarchy'] ?? '').trim(),
    reportingManagerEmployeeId:  String(raw['Reporting Manager Employee ID'] ?? '').trim(),
  }));
}

// ─── Excel template data ──────────────────────────────────────────────────────

export interface TemplateData {
  headers: readonly string[];
  exampleRows: string[][];
  /** Rows for the Dos & Don'ts sheet (sheet 1). Each inner array is one Excel row. */
  dosAndDontsRows: string[][];
}

/**
 * Returns all content needed to build the two-sheet XLSX template.
 *
 * Sheet order:
 *   Sheet 1 — "Dos & Don'ts"   ← opens first; prevents common mistakes
 *   Sheet 2 — "Employee Upload" ← the data entry sheet
 */
export function getTemplateData(config: TenantHierarchyLevel[]): TemplateData {
  // Display labels (Deoleo: label === code ⇒ byte-identical; Bajaj: ISR/SM/ZH…). resolveRole
  // accepts the label as a Hierarchy-column value, so the example rows below use labels too.
  const roles        = config.map(l => levelLabel(l));
  const rolesStr     = roles.join(' / ');
  const leafConfig   = config.find(l => l.isLeaf)  ?? config[0];
  const rootConfig   = config.find(l => l.isRoot)  ?? config[config.length - 1];
  const parentOfLeaf = config.find(l => l.level === leafConfig.level + 1);
  const leafCode     = levelLabel(leafConfig);
  const rootCode     = levelLabel(rootConfig);
  const parentCode   = parentOfLeaf ? levelLabel(parentOfLeaf) : '';

  // ── Build Dos & Don'ts sheet rows ─────────────────────────────────────────
  // Each row: [col-A content, col-B content]
  // Col A = label/symbol, Col B = explanation (wider column)

  const dosAndDontsRows: string[][] = [
    // Title
    ['EMPLOYEE HIERARCHY UPLOAD — DOS & DON\'TS', ''],
    ['Read this sheet before filling the "Employee Upload" sheet.', ''],
    ['', ''],

    // ── Column Reference ──────────────────────────────────────────────────
    ['━━━  COLUMN REFERENCE  ━━━', ''],
    ['Column', 'Rule'],
    [
      'Hierarchy',
      `REQUIRED. Enter one of: ${rolesStr}. Case-insensitive (e.g. "xsr" and "XSR" both work).`,
    ],
    [
      'Employee ID',
      'REQUIRED. A unique position/territory code (e.g. Pune101). ' +
      'Identifies the territory, not the person — the same code can be reused when a person changes. ' +
      'Allowed characters: letters, digits, hyphens (-), underscores (_). NO spaces or commas.',
    ],
    [
      'Employee Name',
      'Optional. Leave blank to create a PLACEHOLDER (vacant position). ' +
      'The hierarchy is maintained even without a person assigned.',
    ],
    [
      'Employee Phone Number',
      'Optional. If provided: exactly 10 digits, NO +91 prefix, NO spaces (e.g. 9876543210). ' +
      'Must be unique across all employees system-wide.',
    ],
    [
      'Reporting Manager Hierarchy',
      `REQUIRED for all levels except ${rootCode}. ` +
      `Must be the role code exactly one level above (e.g. an ${leafCode} must report to ${parentCode || 'the next level'}). ` +
      'This is cross-checked against the manager\'s actual role in the system.',
    ],
    [
      'Reporting Manager Employee ID',
      `REQUIRED for all levels except ${rootCode}. ` +
      `${rootCode} must leave BOTH manager columns completely blank. ` +
      'The manager must exist in the system or appear anywhere in this upload file.',
    ],
    ['', ''],

    // ── DOs ───────────────────────────────────────────────────────────────
    ['━━━  ✓ DOs  ━━━', ''],
    [
      '✓ DO',
      `Start from this template — it always has the correct 6 column headers.`,
    ],
    [
      '✓ DO',
      'Enter data only in the "Employee Upload" sheet. Do NOT rename or delete columns.',
    ],
    [
      '✓ DO',
      `Leave Employee Name and Phone blank if the position is not yet filled. ` +
      'It will be created as a PLACEHOLDER and can be activated later by adding name + phone.',
    ],
    [
      '✓ DO',
      `Leave BOTH Reporting Manager columns blank for ${rootCode} rows only.`,
    ],
    [
      '✓ DO',
      'You can define a manager in a later row of the same file — the system reads the ' +
      'whole file before validating. Order of rows does not matter.',
    ],
    [
      '✓ DO',
      'To edit name or phone for an existing employee: include the same Employee ID with ' +
      'the same Hierarchy and same Reporting Manager. Only name/phone will change.',
    ],
    [
      '✓ DO',
      'To move an employee to a different manager: ensure they have no outlets assigned ' +
      'and no team members reporting to them first.',
    ],
    [
      '✓ DO',
      'To promote an employee (role change): first create a replacement at the old role, ' +
      'then change the original employee\'s Hierarchy and Reporting Manager.',
    ],
    ['', ''],

    // ── DON'Ts ────────────────────────────────────────────────────────────
    ['━━━  ✗ DON\'TS  ━━━', ''],
    [
      '✗ DON\'T',
      'Add +91 or 0 prefix to phone numbers. Enter exactly 10 digits: 9876543210, NOT +919876543210.',
    ],
    [
      '✗ DON\'T',
      'Use spaces, commas, or special characters in Employee ID. Use hyphens instead: Pune-101, NOT "Pune 101".',
    ],
    [
      '✗ DON\'T',
      'Enter the same Employee ID twice in the same file. Duplicates in the upload are rejected.',
    ],
    [
      '✗ DON\'T',
      'Enter the same phone number for two different employees. Phone numbers must be unique.',
    ],
    [
      '✗ DON\'T',
      `Fill the Reporting Manager columns for ${rootCode}. Leave them blank.`,
    ],
    [
      '✗ DON\'T',
      `Skip the Reporting Manager columns for any level other than ${rootCode}. Both are required.`,
    ],
    [
      '✗ DON\'T',
      'Enter a manager whose Hierarchy is not exactly one level above. ' +
      `Example: ${leafCode} MUST report to ${parentCode || 'the next level up'}, not skip a level.`,
    ],
    [
      '✗ DON\'T',
      'Move an employee who still has outlets or sub-reports. Clean the position first.',
    ],
    [
      '✗ DON\'T',
      'Delete or rename the column headers in the "Employee Upload" sheet. ' +
      'If headers are missing or wrong, the entire upload is rejected.',
    ],
    ['', ''],

    // ── Common mistakes ────────────────────────────────────────────────────
    ['━━━  COMMON MISTAKES  ━━━', ''],
    ['Mistake', 'How to fix it'],
    [
      '"Not a valid hierarchy level" error',
      `Check your Hierarchy column. Valid values: ${rolesStr}. No other text is accepted.`,
    ],
    [
      '"Manager not found" error',
      'The Reporting Manager Employee ID does not exist in the system and is not in this file. ' +
      'Check the ID for typos, or add the manager as a row in the same upload.',
    ],
    [
      '"Must report to [X]" error',
      'Your Reporting Manager is the wrong level. Check that the manager is exactly one level above ' +
      'in the hierarchy. Use the Column Reference above for the required level.',
    ],
    [
      '"Reporting Manager Hierarchy says X but employee is actually Y" error',
      'The two manager columns are inconsistent. The Hierarchy column must match the ' +
      'actual role of the employee ID in the other column.',
    ],
    [
      '"Has outlets assigned" or "Has sub-reports" error',
      'You are trying to change the hierarchy of an active position. ' +
      'Reassign outlets and create replacements for sub-reports first, then re-upload.',
    ],
    ['', ''],
    [
      'For step-by-step scenario guides, download the Operations Guide from the portal.',
      '',
    ],
  ];

  return {
    headers: REQUIRED_HEADERS,
    exampleRows: [
      // NSM row — no manager
      [rootCode, `${rootCode}-001`, 'Anand Rao', '9900000001', '', ''],
      // Middle level — parent of leaf
      [
        parentCode,
        `${parentCode || 'SO'}-MUM1`,
        'Rajesh Kumar', '9900000028',
        rootCode,
        `${rootCode}-001`,
      ],
      // Leaf with full details
      [
        leafCode, `${leafCode}-P001`,
        'Anil Sharma', '9900000041',
        parentCode,
        `${parentCode || 'SO'}-MUM1`,
      ],
      // Placeholder — blank name and phone
      [
        leafCode, `${leafCode}-P002`,
        '', '',
        parentCode,
        `${parentCode || 'SO'}-MUM1`,
      ],
    ],
    dosAndDontsRows,
  };
}

// ─── HTML guide document ──────────────────────────────────────────────────────

export function generateGuideHtml(config: TenantHierarchyLevel[]): string {
  // Use display labels throughout (Deoleo: label === code ⇒ byte-identical; Bajaj: ISR/SM/ZH…).
  const roles      = config.map(l => levelLabel(l));
  const leafL      = config.find(l => l.isLeaf);
  const rootL      = config.find(l => l.isRoot);
  const parentL    = config.find(l => l.level === 2);
  const leafCode   = leafL ? levelLabel(leafL) : roles[0];
  const rootCode   = rootL ? levelLabel(rootL) : roles[roles.length - 1];
  const levelStr   = roles.join(' < ');
  const parentCode = parentL ? levelLabel(parentL) : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>Employee Hierarchy — Operations Guide</title>
<style>
  body{font-family:Arial,sans-serif;max-width:900px;margin:40px auto;padding:0 24px;color:#1a1a2e;line-height:1.7}
  h1{color:#c0392b;border-bottom:3px solid #c0392b;padding-bottom:8px}
  h2{color:#1a1a2e;margin-top:36px;border-left:4px solid #c0392b;padding-left:10px}
  h3{color:#444;margin-top:24px}
  table{border-collapse:collapse;width:100%;margin:16px 0;font-size:14px}
  th{background:#1a1a2e;color:#fff;padding:10px 14px;text-align:left}
  td{border:1px solid #ddd;padding:9px 14px;vertical-align:top}
  tr:nth-child(even) td{background:#f9f9f9}
  .box{padding:12px 18px;margin:14px 0;border-radius:4px}
  .ok   {background:#d4edda;border-left:4px solid #28a745}
  .warn {background:#fff3cd;border-left:4px solid #ffc107}
  .err  {background:#f8d7da;border-left:4px solid #dc3545}
  code{background:#f4f4f4;padding:2px 6px;border-radius:3px;font-family:monospace;font-size:13px}
  ol li,ul li{margin-bottom:6px}
  @media print{.no-print{display:none}}
</style>
</head>
<body>
<h1>Employee Hierarchy Management — Operations Guide</h1>
<p class="no-print"><em>Print this page (Ctrl+P / Cmd+P) to save as PDF.</em></p>

<h2>1. Hierarchy Structure</h2>
<p><strong>Level order (lowest → highest): ${levelStr}</strong></p>
<ul>
  <li><strong>${leafCode}</strong> — Field level. Directly tagged to outlets.</li>
${config.filter(l => !l.isLeaf && !l.isRoot)
        .map(l => `  <li><strong>${levelLabel(l)}</strong> — Manages the team below them.</li>`)
        .join('\n')}
  <li><strong>${rootCode}</strong> — Top of the hierarchy. No reporting manager.</li>
</ul>

<h2>2. Upload Column Reference</h2>
<table>
  <tr><th>Column</th><th>Required?</th><th>Rules</th></tr>
  <tr><td>Hierarchy</td><td>Yes</td><td>One of: ${roles.join(', ')}. Case-insensitive.</td></tr>
  <tr><td>Employee ID</td><td>Yes</td><td>Unique position code (e.g. Pune101). Letters, digits, hyphens only. Identifies the territory, not the person.</td></tr>
  <tr><td>Employee Name</td><td>No</td><td>Leave blank for a PLACEHOLDER position.</td></tr>
  <tr><td>Employee Phone Number</td><td>No</td><td>Exactly 10 digits (no +91) or blank. Unique system-wide.</td></tr>
  <tr><td>Reporting Manager Hierarchy</td><td>Yes (except ${rootCode})</td><td>Must be exactly one level above the employee. Cross-checked against manager's actual role.</td></tr>
  <tr><td>Reporting Manager Employee ID</td><td>Yes (except ${rootCode})</td><td>Must exist in the system or appear in this upload file.</td></tr>
</table>

<h2>3. Scenarios Step-by-Step</h2>

<h3>A. Adding a New Employee</h3>
<ol>
  <li>Download the template from the Hierarchy page.</li>
  <li>Fill all 6 columns. Leave Name and Phone blank for a placeholder.</li>
  <li>Upload → review validation results → confirm.</li>
</ol>

<h3>B. Editing Name or Phone Only</h3>
<div class="box ok">Always safe — never triggers a hierarchy recalculation.</div>
<ol>
  <li>Use the same Employee ID, same Hierarchy, same Reporting Manager.</li>
  <li>Update the Name and/or Phone Number columns.</li>
  <li>Upload and confirm. Status changes from PLACEHOLDER → ACTIVE when name+phone are added.</li>
</ol>

<h3>C. Filling a Vacant (Placeholder) Position</h3>
<ol>
  <li>Use the existing Employee ID (it already exists as PLACEHOLDER).</li>
  <li>Add the new person's name and phone number.</li>
  <li>Keep Hierarchy and Reporting Manager unchanged.</li>
  <li>Upload and confirm. No outlets or sub-reports change.</li>
</ol>
<p><strong>Or in the app:</strong> on the Hierarchy page, click "Fill vacant position" on the vacant row, enter the new person's name and 10-digit phone, and save. The new person gets their own new login (the previous holder's history stays on their old, closed record); the position keeps its Employee ID, level, reporting line and outlets.</p>

<h3>D. Moving an Employee to a Different Manager</h3>
<div class="box warn"><strong>Rule:</strong> Employee must have <em>no outlets assigned</em> and <em>no sub-reports</em> before they can be moved.</div>
<ol>
  <li>Ensure position is clean — reassign outlets and replace sub-reports first.</li>
  <li>Upload the row with the same Employee ID and Hierarchy, but the new Reporting Manager ID.</li>
  <li>All ${leafCode}s beneath them will have their hierarchy paths recalculated automatically — you do NOT upload them separately.</li>
</ol>

<h3>E. Promoting an Employee (Role Change, e.g. ${parentCode} → ASM)</h3>
<div class="box err"><strong>Rule:</strong> Cannot change role while the position has outlets or sub-reports. Use the Replacement-First flow.</div>
<ol>
  <li>Create a replacement at the old role level (new Employee ID, or activate a placeholder).</li>
  <li>Reassign all outlets and sub-reports to the replacement.</li>
  <li>Now upload the original Employee ID with the new Hierarchy and correct new Reporting Manager.</li>
</ol>

<h3>F. Employee Resigned — Keeping Position Intact</h3>
<div class="box warn"><strong>Do NOT delete the Employee ID.</strong> Deleting a position breaks outlet assignments.</div>
<ol>
  <li>Upload the same Employee ID with blank Name and blank Phone.</li>
  <li>Position becomes PLACEHOLDER — hierarchy and outlet assignments are preserved.</li>
  <li>When a replacement is found, update the Name and Phone against the same Employee ID.</li>
</ol>
<p><strong>Or in the app (one employee):</strong> on the Hierarchy page, click the edit button on the employee's row, clear BOTH Full name and Phone, save, and confirm. The person is signed out and can no longer log in, their phone number is freed for reuse, their email is removed, and the position keeps its Employee ID, level, reporting line and outlets. Approvals for that position go to the next active manager up. Clearing only one of the two is not allowed, and you cannot mark your own position vacant. If the sign-out could not finish, the dialog shows "Retry sign-out" (the login is already blocked meanwhile).</p>

<h3>G. Entire Sub-team Moves to a New Manager</h3>
<ol>
  <li>Upload only the top-of-sub-team's row with the new Reporting Manager ID.</li>
  <li>The system recalculates ALL descendant hierarchy paths automatically.</li>
  <li>You do not need to upload rows for every subordinate.</li>
</ol>

<h3>H. New Position in a Growing Territory</h3>
<ol>
  <li>Create a new Employee ID (e.g. Pune201 for a new ${leafCode} territory).</li>
  <li>Set the appropriate manager in the Reporting Manager columns.</li>
  <li>Upload. The new position appears immediately in the hierarchy.</li>
</ol>

<h2>4. Validation Rules Quick Reference</h2>
<table>
  <tr><th>Rule</th><th>What happens if violated</th></tr>
  <tr><td>Employee ID must be unique in the upload file</td><td>Row error — duplicate row is rejected</td></tr>
  <tr><td>Employee ID: only letters, digits, hyphens</td><td>Row error</td></tr>
  <tr><td>Phone must be 10 digits or blank</td><td>Row error</td></tr>
  <tr><td>Phone must be unique system-wide</td><td>Row error — shows which employee already has it</td></tr>
  <tr><td>Hierarchy must be a valid level</td><td>Row error — lists valid options</td></tr>
  <tr><td>Reporting manager must exist</td><td>Row error</td></tr>
  <tr><td>Manager must be exactly one level above</td><td>Row error — shows expected level</td></tr>
  <tr><td>Manager Hierarchy column must match manager's actual role</td><td>Row error — cross-checked automatically</td></tr>
  <tr><td>${rootCode} must not have manager columns</td><td>Row error</td></tr>
  <tr><td>Non-${rootCode} must have manager columns</td><td>Row error</td></tr>
  <tr><td>Employee with outlets cannot change hierarchy</td><td>Row error — reassign outlets first</td></tr>
  <tr><td>Employee with sub-reports cannot change hierarchy</td><td>Row error — create replacement first</td></tr>
  <tr><td>No circular reporting chains</td><td>Row error — loop detected automatically</td></tr>
</table>

<h2>5. Two-Pass Validation Explained</h2>
<ol>
  <li><strong>Pass 1 — Column Headers:</strong> If any required column is missing, the entire file is rejected immediately. Fix headers and re-upload.</li>
  <li><strong>Pass 2 — Row Data:</strong> Every row is checked. All errors are shown at once so you can fix everything in one round.</li>
</ol>
<div class="box ok">Tip: The template provided by the system always has the correct headers. Start from the template to avoid Pass 1 failures.</div>

<h2>6. Frequently Asked Edge Cases</h2>
<table>
  <tr><th>Scenario</th><th>What the system does</th></tr>
  <tr><td>Same Employee ID with same role + same manager</td><td>UPDATE_INFO — only name/phone change</td></tr>
  <tr><td>Same Employee ID with different manager</td><td>UPDATE_HIERARCHY — subject to outlet/sub-report checks</td></tr>
  <tr><td>New Employee ID not in system</td><td>CREATE</td></tr>
  <tr><td>Manager defined below current row in same file</td><td>Valid — system reads the whole file first</td></tr>
  <tr><td>Duplicate phone number in same upload</td><td>Error on the second row that uses the phone</td></tr>
  <tr><td>Blank row in the Excel file</td><td>Silently skipped</td></tr>
  <tr><td>A → B → A reporting loop</td><td>Circular dependency error</td></tr>
</table>

<p style="margin-top:48px;color:#999;font-size:12px;border-top:1px solid #eee;padding-top:16px">
  Gifsy Platform · Employee Hierarchy Management Guide · Generated ${new Date().toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' })}
</p>
</body>
</html>`;
}

// ════════════════════════════════════════════════════════════════════════════
// DENORMALIZED 18-COLUMN HIERARCHY CHAIN FORMAT
// ════════════════════════════════════════════════════════════════════════════
//
// Each row = one XSR (leaf employee) plus their complete reporting chain
// up to the root (NSM).  Columns: {ROLE} ID | {ROLE} Name | {ROLE} Phone
// for each level in the hierarchy, leaf-first.
//
// Outlet-master integration note:
//   Outlets are tagged to XSR IDs.  The outlet-master report derives the
//   full hierarchy chain (L1…L6) from the SalesUser table at query time.
//   Uploading a new hierarchy automatically updates those derived columns
//   for all outlets under affected XSRs — no outlet re-upload required.
//
// ─── Column helpers ──────────────────────────────────────────────────────────

/**
 * Returns the 18 column header strings for the given hierarchy config,
 * ordered leaf-first: "{ROLE} ID", "{ROLE} Name", "{ROLE} Phone" × 6 levels.
 */
export function getHierarchyChainHeaders(config: TenantHierarchyLevel[]): string[] {
  // Canonical per-level headers (ID/Name/Phone × levels, leaf-first). Deoleo: `${code} ID/Name/Phone`;
  // Bajaj: the renamed headers (ISR Code / SO HQ / … and ISR Name / SM Phone / …).
  return chainColumnReaders(config).map(c => c.header);
}

/**
 * Reconstruct the denormalized 18-column chain DATA rows from the stored employee
 * snapshot — the inverse of parseHierarchyChainRows, for "Download current hierarchy".
 *
 * Walks every TREE-LEAF (an employee nobody reports to) up via reportsToId to its root,
 * placing each employee's ID / Name / Phone in its role's column-set. For a well-formed
 * ladder (one employee per role per chain — what the upload enforces) every employee is
 * covered and the file round-trips cleanly through parseHierarchyChainRows (a manager
 * shared by several leaves repeats across rows — the same denormalization the upload uses).
 *
 * The 18-column chain shape has ONE slot per role per row, so a malformed snapshot (e.g.
 * two same-role employees in one reporting line, or a role not in the config — neither
 * possible via the app's own upload, but possible via seed/migration data) can't be fully
 * represented. A completeness safety net guarantees every stored employee still appears in
 * AT LEAST one row (placed in its role's columns, or the leaf columns if its role is
 * unknown) rather than being silently dropped — so the admin always sees the full set.
 * Columns follow getHierarchyChainHeaders order. Returns DATA rows only (no header); empty
 * input → [].
 */
export function buildHierarchyChainExportRows(
  employees: HierarchyEmployee[],
  config: TenantHierarchyLevel[],
): string[][] {
  const sorted = [...config].sort((a, b) => a.level - b.level); // leaf→root
  const colByRole = new Map<string, number>();                  // roleCode → first of its 3 cols
  sorted.forEach((l, i) => colByRole.set(l.roleCode.toUpperCase(), i * 3));
  const width = sorted.length * 3;

  // ZTMSE (owner 2026-12-10): side-level positions (zonal admins) are never part of the chain file — not as a row
  // start, not as a link, and not in the safety net below (which would otherwise drop them into the LEAF columns and
  // the next upload would turn them into XSRs). They are managed in the zonal panel.
  employees = employees.filter(e => !isSideLevel(e.roleCode));

  const byId = new Map(employees.map(e => [e.id, e]));
  const isManager = new Set(
    employees.map(e => e.reportsToId).filter((id): id is string => !!id),
  );
  // Tree-leaves = employees nobody reports to. A degenerate snapshot where everyone is a
  // manager (a cycle, or roots-only) would yield no leaves → fall back to every employee
  // so nothing is silently dropped.
  const leaves = employees.filter(e => !isManager.has(e.id));
  const starts = leaves.length > 0 ? leaves : employees;

  const rows: string[][] = [];
  for (const start of starts) {
    const row = new Array<string>(width).fill('');
    const seen = new Set<string>(); // cycle guard
    let cur: HierarchyEmployee | undefined = start;
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      const col = colByRole.get((cur.roleCode ?? '').toUpperCase());
      if (col !== undefined) {
        row[col]     = cur.id;
        row[col + 1] = cur.name   ?? '';
        row[col + 2] = cur.mobile ?? '';
      }
      cur = cur.reportsToId ? byId.get(cur.reportsToId) : undefined;
    }
    rows.push(row);
  }

  // Completeness safety net: scan the ID columns of every emitted row and, for any stored
  // employee that ended up in none (dropped because its role column was overwritten by a
  // same-role ancestor, or its role isn't in the config), append a standalone row so it is
  // never silently lost. No-op for a well-formed ladder (everyone is already present), so
  // the normal-case output and its clean round-trip are unchanged.
  const idCols = sorted.map((_, i) => i * 3);
  const present = new Set<string>();
  for (const row of rows) for (const ic of idCols) if (row[ic]) present.add(row[ic]);
  for (const e of employees) {
    if (present.has(e.id)) continue;
    const row = new Array<string>(width).fill('');
    const col = colByRole.get((e.roleCode ?? '').toUpperCase()) ?? 0; // unknown role → leaf cols, still visible
    row[col]     = e.id;
    row[col + 1] = e.name   ?? '';
    row[col + 2] = e.mobile ?? '';
    rows.push(row);
    present.add(e.id);
  }

  return rows;
}

/**
 * Pass 1 header validation for the chain format.
 * Returns null if all expected columns are present; otherwise an error string
 * that names every missing column.
 *
 * Backward-compat: a column is satisfied by EITHER its canonical per-level header
 * (new) OR the legacy `${roleCode} …` header, so an existing (pre-rename) upload keeps
 * validating under a renamed (Bajaj) config. Deoleo: new === legacy ⇒ byte-identical.
 * The error message always names the CANONICAL header for any missing column.
 */
export function validateHierarchyChainHeaders(
  headers: string[],
  config: TenantHierarchyLevel[],
): string | null {
  const sorted = [...config].sort((a, b) => a.level - b.level);
  const expected = getHierarchyChainHeaders(config);
  const normalised = headers.map(h => h.trim());
  const present = (neu: string, legacy: string) =>
    normalised.includes(neu) || normalised.includes(legacy);

  const missing: string[] = [];
  for (const l of sorted) {
    if (!present(levelIdHeader(l),    legacyIdHeader(l)))    missing.push(levelIdHeader(l));
    if (!present(levelNameHeader(l),  legacyNameHeader(l)))  missing.push(levelNameHeader(l));
    if (!present(levelPhoneHeader(l), legacyPhoneHeader(l))) missing.push(levelPhoneHeader(l));
  }
  if (missing.length === 0) return null;
  return (
    `Missing required column(s): ${missing.join(', ')}. ` +
    `Expected ${expected.length} columns: ${expected.join(', ')}.`
  );
}

// ─── Core parser ──────────────────────────────────────────────────────────────

/**
 * Parse and validate the denormalized 18-column hierarchy chain Excel.
 *
 * Algorithm (two-phase):
 *   Phase 1 — scan all rows: collect employee data, flag MISSING_ID and
 *             SELF_REFERENCE errors immediately, accumulate per-ID data for
 *             cross-row conflict detection.
 *   Phase 2 — cross-row checks: NAME_CONFLICT, PHONE_CONFLICT, LEVEL_CONFLICT,
 *             PARENT_CONFLICT, DUPLICATE_XSR.
 *   Emit     — deduplicated EmployeeUploadRow[] only when hasErrors = false.
 *
 * Every error carries plain-English `message` suitable for the Remarks column
 * of the downloadable error report.
 */
export function parseHierarchyChainRows(
  rawRows: Record<string, string>[],
  config: TenantHierarchyLevel[],
): HierarchyChainParseResult {
  const sorted = [...config].sort((a, b) => a.level - b.level); // leaf→root
  const leafLevel = sorted.find(l => l.isLeaf) ?? sorted[0];
  // Display labels for user-facing messages (Deoleo: label === code ⇒ byte-identical).
  const levelLabels = sorted.map(l => levelLabel(l));

  const chainErrors: HierarchyChainRowError[] = [];

  // Accumulator: employeeId → aggregated data across all rows where it appears
  type EmpEntry = {
    roleCodes:   string[];
    names:       string[];          // all non-blank names seen
    phones:      string[];          // all non-blank phones seen
    reportsToIds: (string | null)[];
    rowNums:     number[];
  };
  const empMap = new Map<string, EmpEntry>();

  // Track leaf IDs for C1 (DUPLICATE_XSR)
  const leafRowNums = new Map<string, number[]>(); // leafId → all rowNums

  // ── Phase 1: row-by-row scan ───────────────────────────────────────────────
  let rowNum = 2; // row 1 = header
  for (const raw of rawRows) {
    // Extract per-level data. Headers are read via the per-level NEW header with a LEGACY
    // `${roleCode} …` fallback so existing (pre-rename) uploads keep parsing under a renamed
    // (Bajaj) config. String() coerces numeric cells (SheetJS returns numbers for numeric
    // IDs/phones) — a bare `(v ?? '').trim()` throws "trim is not a function" on those.
    const levels = sorted.map((l, i) => ({
      cfg:       l,
      id:        String(raw[levelIdHeader(l)]    ?? raw[legacyIdHeader(l)]    ?? '').trim(),
      name:      String(raw[levelNameHeader(l)]  ?? raw[legacyNameHeader(l)]  ?? '').trim(),
      phone:     String(raw[levelPhoneHeader(l)] ?? raw[legacyPhoneHeader(l)] ?? '').trim(),
      parentId:  i + 1 < sorted.length
        ? String(raw[levelIdHeader(sorted[i + 1])] ?? raw[legacyIdHeader(sorted[i + 1])] ?? '').trim()
        : null, // root has no parent
    }));

    // Skip entirely blank rows
    const allBlank = levels.every(l => !l.id && !l.name && !l.phone);
    if (allBlank) { rowNum++; continue; }

    // B-rules: every ID column must be non-blank
    for (const { cfg, id } of levels) {
      if (!id) {
        chainErrors.push({
          type:       'MISSING_ID',
          rowNums:    [rowNum],
          employeeId: '',
          message:
            `Row ${rowNum}: ${levelIdHeader(cfg)} is missing. ` +
            `All levels (${levelLabels.join(' → ')}) must have an ID — ` +
            `the full chain is required for the KYC flow to work.`,
        });
      }
    }

    // C3: same ID value in two level columns of the same row
    const rowIds = levels.map(l => l.id).filter(Boolean);
    const seenInRow = new Set<string>();
    for (const id of rowIds) {
      if (seenInRow.has(id)) {
        chainErrors.push({
          type:       'SELF_REFERENCE',
          rowNums:    [rowNum],
          employeeId: id,
          message:
            `Row ${rowNum}: The same ID "${id}" appears in more than one level column. ` +
            `Each position must have a unique ID across all hierarchy levels.`,
        });
      }
      seenInRow.add(id);
    }

    // C1: track leaf IDs for DUPLICATE_XSR check (done in Phase 2)
    const leafId = levels.find(l => l.cfg.isLeaf)?.id ?? '';
    if (leafId) {
      const existing = leafRowNums.get(leafId) ?? [];
      existing.push(rowNum);
      leafRowNums.set(leafId, existing);
    }

    // Accumulate employee entries
    for (const { cfg, id, name, phone, parentId } of levels) {
      if (!id) continue; // blank IDs already flagged above

      // B4: phone format check (must be blank or exactly 10 digits)
      if (phone && !validatePhone(phone)) {
        chainErrors.push({
          type:       'INVALID_PHONE',
          rowNums:    [rowNum],
          employeeId: id,
          message:
            `Row ${rowNum}: ${levelLabel(cfg)} phone "${phone}" for ID "${id}" is invalid. ` +
            `Phone must be exactly 10 digits with no spaces or +91 prefix. ` +
            `Leave blank if the number is not available.`,
        });
      }

      const reportsToId = parentId || null;

      if (empMap.has(id)) {
        const entry = empMap.get(id)!;
        entry.rowNums.push(rowNum);
        entry.roleCodes.push(cfg.roleCode);
        if (name)  entry.names.push(name);
        if (phone) entry.phones.push(phone);
        entry.reportsToIds.push(reportsToId);
      } else {
        empMap.set(id, {
          roleCodes:    [cfg.roleCode],
          names:        name  ? [name]  : [],
          phones:       phone ? [phone] : [],
          reportsToIds: [reportsToId],
          rowNums:      [rowNum],
        });
      }
    }

    rowNum++;
  }

  // ── Phase 2: cross-row conflict detection ──────────────────────────────────

  // C1: DUPLICATE_XSR
  for (const [id, rows] of leafRowNums) {
    if (rows.length > 1) {
      chainErrors.push({
        type:       'DUPLICATE_XSR',
        rowNums:    rows,
        employeeId: id,
        message:
          `${levelIdHeader(leafLevel)} "${id}" appears in more than one row ` +
          `(rows ${rows.join(', ')}). Each ${levelLabel(leafLevel)} can only appear once per upload.`,
      });
    }
  }

  // A3/A1/A2/A4 — per accumulated employee
  for (const [id, entry] of empMap) {
    const uniqueRoles   = new Set(entry.roleCodes);
    const uniqueNames   = new Set(entry.names);
    const uniquePhones  = new Set(entry.phones);
    // Represent null as a sentinel string so Set works correctly
    const uniqueParents = new Set(entry.reportsToIds.map(r => r ?? '__ROOT__'));

    const dedupedRowNums = [...new Set(entry.rowNums)];

    if (uniqueRoles.size > 1) {
      chainErrors.push({
        type:       'LEVEL_CONFLICT',
        rowNums:    dedupedRowNums,
        employeeId: id,
        message:
          `Employee ID "${id}" has a different role in different rows ` +
          `(${[...uniqueRoles].join(' vs ')}). ` +
          `An employee can only have one role — fix to use the same role in all rows.`,
      });
      continue; // skip further checks for this ID if the role itself conflicts
    }

    if (uniqueNames.size > 1) {
      chainErrors.push({
        type:       'NAME_CONFLICT',
        rowNums:    dedupedRowNums,
        employeeId: id,
        message:
          `Employee ID "${id}" has a different name in different rows ` +
          `(${[...uniqueNames].join(' vs ')}). ` +
          `Fix to use the same name in all rows, or leave blank for a placeholder.`,
      });
    }

    if (uniquePhones.size > 1) {
      chainErrors.push({
        type:       'PHONE_CONFLICT',
        rowNums:    dedupedRowNums,
        employeeId: id,
        message:
          `Employee ID "${id}" has a different phone number in different rows ` +
          `(${[...uniquePhones].join(' vs ')}). ` +
          `Fix to use the same phone in all rows, or leave blank if unknown.`,
      });
    }

    // A5: BLANK_CONFLICT — the same employee ID has a cell filled in some rows but
    // left blank in others. `entry.roleCodes` carries one entry per occurrence, while
    // `entry.names` / `entry.phones` collect only the NON-blank values; so a count that
    // is >0 but < the number of occurrences means at least one row left it blank while
    // another supplied a value. That is contradictory data — reject it rather than
    // silently healing to the first non-blank value. (An all-blank field is a legitimate
    // placeholder and is left alone: 0 non-blank values never trips the `> 0` guard.)
    const occurrences = entry.roleCodes.length;
    if (entry.names.length > 0 && entry.names.length < occurrences) {
      chainErrors.push({
        type:       'BLANK_CONFLICT',
        rowNums:    dedupedRowNums,
        employeeId: id,
        message:
          `Employee ID "${id}" has a name in some rows but a blank name in others ` +
          `(rows ${dedupedRowNums.join(', ')}). ` +
          `Fill the name in every row it appears, or leave it blank in every row.`,
      });
    }
    if (entry.phones.length > 0 && entry.phones.length < occurrences) {
      chainErrors.push({
        type:       'BLANK_CONFLICT',
        rowNums:    dedupedRowNums,
        employeeId: id,
        message:
          `Employee ID "${id}" has a phone number in some rows but a blank phone in others ` +
          `(rows ${dedupedRowNums.join(', ')}). ` +
          `Fill the phone in every row it appears, or leave it blank in every row.`,
      });
    }

    if (uniqueParents.size > 1) {
      const humanParents = [...entry.reportsToIds]
        .map(r => r ?? '(none)')
        .filter((v, i, a) => a.indexOf(v) === i); // dedupe for display
      chainErrors.push({
        type:       'PARENT_CONFLICT',
        rowNums:    dedupedRowNums,
        employeeId: id,
        message:
          `Employee ID "${id}" (${entry.roleCodes[0]}) has a different reporting manager ` +
          `in different rows (${humanParents.join(' vs ')}). ` +
          `Fix to use the same reporting manager in all rows.`,
      });
    }
  }

  // ── Emit EmployeeUploadRow[] (only when no errors) ─────────────────────────
  const employeeRows: EmployeeUploadRow[] = [];

  if (chainErrors.length === 0) {
    for (const [id, entry] of empMap) {
      const roleCode  = entry.roleCodes[0];
      const levelCfg  = sorted.find(l => l.roleCode === roleCode)!;
      const parentCfg = sorted.find(l => l.level === levelCfg.level + 1);

      employeeRows.push({
        rowNum:                     entry.rowNums[0],
        hierarchy:                  roleCode,
        employeeId:                 id,
        employeeName:               entry.names[0]  ?? '',
        employeePhone:              entry.phones[0] ?? '',
        reportingManagerHierarchy:  parentCfg?.roleCode ?? '',
        reportingManagerEmployeeId: entry.reportsToIds[0] ?? '',
      });
    }
  }

  return {
    headerError: null,
    chainErrors,
    employeeRows,
    hasErrors: chainErrors.length > 0,
  };
}

// ─── Error report (Excel with Remarks column) ─────────────────────────────────

/**
 * Generates an Excel error report from a chain parse result.
 *
 * Layout:
 *   Row 1  — the 18 chain column headers + "Remarks"
 *   Row 2… — original data rows; rows with errors have plain-English messages
 *             in the Remarks column (multiple errors joined by " | ").
 *             Rows with no errors have an empty Remarks cell.
 *
 * The client opens this file, fixes the highlighted rows, and re-uploads.
 */
/** Emit the original upload rows + a Remarks column, one row per input row, with
 *  the supplied per-row errors joined into Remarks. Shared by the chain-level and
 *  row-level error reports so both produce the same re-uploadable .xlsx layout. */
function buildHierarchyErrorSheet(
  rawRows: Record<string, string>[],
  errorsByRow: Map<number, string[]>,
  config: TenantHierarchyLevel[],
): Uint8Array {
  const readers      = chainColumnReaders(config);
  const chainHeaders = readers.map(c => c.header);
  const allHeaders   = [...chainHeaders, 'Remarks'];

  const dataRows = rawRows.map((raw, idx) => {
    const rn      = idx + 2; // idx 0 → rowNum 2 (row 1 = header)
    // Read with the new-or-legacy fallback so an error report for a LEGACY (`${code} …`) upload
    // under a renamed (Bajaj) config still carries the original cell values into the re-uploadable
    // sheet (emitted under the canonical headers). Deoleo: new === legacy ⇒ identical.
    const values  = readers.map(c => c.read(raw));
    const remarks = (errorsByRow.get(rn) ?? []).join(' | ');
    return [...values, remarks];
  });

  const wb = XLSX.utils.book_new();
  const ws = aoaToSheetSafe([allHeaders, ...dataRows]);
  ws['!cols'] = allHeaders.map(h => ({ wch: h === 'Remarks' ? 80 : 20 }));
  XLSX.utils.book_append_sheet(wb, ws, 'Hierarchy Chain');

  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

export function generateHierarchyChainErrorReport(
  rawRows: Record<string, string>[],
  parseResult: HierarchyChainParseResult,
  config: TenantHierarchyLevel[],
): Uint8Array {
  // rowNum (1-based, row 1 = header) → error messages[]
  const errorsByRow = new Map<number, string[]>();
  for (const err of parseResult.chainErrors) {
    for (const rn of err.rowNums) {
      const msgs = errorsByRow.get(rn) ?? [];
      msgs.push(err.message);
      errorsByRow.set(rn, msgs);
    }
  }
  return buildHierarchyErrorSheet(rawRows, errorsByRow, config);
}

/** Row-level (Phase-3) error report. The 18-column format is denormalized — one
 *  Excel row carries a whole leaf→root chain — so several employees can map to the
 *  same row; each error is tagged with the employee it belongs to and all errors
 *  for a row are aggregated into that row's Remarks cell. Gives the admin ONE
 *  re-uploadable file with every row error (owner: "resolve it at once"). */
export function generateHierarchyRowErrorReport(
  rawRows: Record<string, string>[],
  validation: EmployeeUploadValidationResult,
  config: TenantHierarchyLevel[],
): Uint8Array {
  const errorsByRow = new Map<number, string[]>();
  for (const r of validation.rows) {
    if (r.errors.length === 0) continue;
    const msgs = errorsByRow.get(r.rowNum) ?? [];
    for (const e of r.errors) msgs.push(r.employeeId ? `[${r.employeeId}] ${e}` : e);
    errorsByRow.set(r.rowNum, msgs);
  }
  return buildHierarchyErrorSheet(rawRows, errorsByRow, config);
}

// ─── 18-column template data ─────────────────────────────────────────────────

/**
 * Returns template headers and example rows for the 18-column chain format.
 * Used by the admin/hierarchy page to generate the downloadable .xlsx template.
 */
export function getHierarchyChainTemplateData(config: TenantHierarchyLevel[]): {
  headers: string[];
  exampleRows: string[][];
  dosAndDontsRows: string[][];
} {
  const sorted   = [...config].sort((a, b) => a.level - b.level);
  const headers  = getHierarchyChainHeaders(config);
  const leaf     = sorted.find(l => l.isLeaf)  ?? sorted[0];
  const root     = sorted.find(l => l.isRoot)  ?? sorted[sorted.length - 1];
  const parent   = sorted.find(l => l.level === leaf.level + 1);
  // Display labels (Deoleo: label === code ⇒ byte-identical; Bajaj: ISR/SM/ZH…).
  const leafLbl    = levelLabel(leaf);
  const rootLbl    = levelLabel(root);
  const parentLbl  = parent ? levelLabel(parent) : '';
  const levelStr   = sorted.map(l => levelLabel(l)).join(' → ');
  const nonLeafStr = sorted.filter(l => !l.isLeaf).map(l => levelLabel(l)).join('/');
  const count      = sorted.length;

  // ── Example rows ──────────────────────────────────────────────────────────
  // All non-leaf levels use generic, config-derived values so the template
  // works for any hierarchy (not just Deoleo's 6-level chain).
  const makeExampleRow = (
    leafId: string, leafName: string, leafPhone: string,
  ): string[] => {
    const row: string[] = [];
    sorted.forEach((l, i) => {
      if (l.isLeaf) {
        row.push(leafId, leafName, leafPhone);
      } else {
        const phone = `990000${String(i + 1).padStart(4, '0')}`;
        row.push(`${levelLabel(l)}-EX${i + 1}`, `${levelLabel(l)} Example`, phone);
      }
    });
    return row;
  };

  const exampleRows: string[][] = [
    makeExampleRow(`${leafLbl}-M001`, 'Anil Sharma',   '9900000041'),
    makeExampleRow(`${leafLbl}-M002`, '',               ''),           // PLACEHOLDER
    makeExampleRow(`${leafLbl}-P001`, 'Deepa Nair',    '9900000042'),
  ];

  // ── Dos & Don'ts sheet ────────────────────────────────────────────────────
  const dosAndDontsRows: string[][] = [
    ['EMPLOYEE HIERARCHY — CHAIN FORMAT  Dos & Don\'ts', ''],
    ['Read this sheet before filling the "Hierarchy Chain" sheet.', ''],
    ['', ''],

    ['━━━  FORMAT OVERVIEW  ━━━', ''],
    ['Each row = one field-level employee + their full reporting chain.', ''],
    [`Column order: ${levelStr} — three columns per level (ID, Name, Phone).`, ''],
    [`The same ${nonLeafStr} will appear in multiple rows (once per ${leafLbl} under them).`, ''],
    ['That is expected and correct — the system deduplicates automatically.', ''],
    ['', ''],

    ['━━━  COLUMN RULES  ━━━', ''],
    ['Column', 'Rule'],
    ['{ROLE} ID',    'REQUIRED for every level. Blank ID = whole file rejected.'],
    ['{ROLE} Name',  'Optional. Leave blank for a PLACEHOLDER (vacant position).'],
    ['{ROLE} Phone', 'Optional. If provided: exactly 10 digits, no +91 prefix.'],
    ['', ''],

    ['━━━  CRITICAL RULES  ━━━', ''],
    ['Rule', 'Why it matters'],
    [`All ${count} ID columns must be filled in every row.`,
     `The KYC flow requires the complete chain from ${leafLbl} all the way to ${rootLbl}.`],
    ['The same manager ID must have the same name/phone in every row it appears.',
     'Any mismatch is a hard error — the system cannot guess which version is correct.'],
    ['The same manager ID must report to the same parent in every row.',
     'Conflicting chains are rejected — the system cannot resolve them automatically.'],
    [`Each ${levelIdHeader(leaf)} must appear in exactly one row.`,
     `Duplicate ${leafLbl} rows are rejected — two chains for the same ${leafLbl} is ambiguous.`],
    ['IDs must be unique across all level columns in the same row.',
     `An ${leafLbl} and their ${parentLbl || 'manager'} cannot share the same ID code.`],
    ['', ''],

    ['━━━  ✓ DOs  ━━━', ''],
    ['✓ DO', 'Export this file directly from your HR system if it supports this format.'],
    ['✓ DO', 'Leave Name and Phone blank for positions that are currently vacant.'],
    ['✓ DO', `Include the ${rootLbl} row even if the ${rootLbl} manages everyone in the file.`],
    ['✓ DO', `Use consistent IDs — the same person must always use the same ${levelIdHeader(root)}.`],
    ['', ''],

    ['━━━  ✗ DON\'TS  ━━━', ''],
    ['✗ DON\'T', 'Leave any ID column blank in a non-blank row.'],
    ['✗ DON\'T', 'Use the same ID for two different people or two different levels.'],
    ['✗ DON\'T', 'Enter inconsistent manager data across rows (e.g. SO-001 under ASM-001 in row 2, but ASM-002 in row 5).'],
    ['✗ DON\'T', `List the same ${leafLbl} in more than one row.`],
    ['✗ DON\'T', 'Mix +91 prefix into phone numbers — use 10 digits only.'],
    ['', ''],

    ['━━━  COMMON MISTAKES  ━━━', ''],
    ['Mistake', 'Fix'],
    [`${rootLbl} row is blank in some rows`, `Every row must have the full chain including ${levelIdHeader(root)}.`],
    [`Same ${rootLbl} ID has different names in different rows`, 'Use the exact same spelling in all rows.'],
    [`Same ${parentLbl || 'manager'} ID has two different ${levelLabel(sorted[2] ?? root)}s across rows`, `An ${parentLbl || 'manager'} can only report to one ${levelLabel(sorted[2] ?? root)} — fix the chain.`],
    [`${leafLbl} appears twice with different managers`, 'Remove the duplicate row or fix the manager.'],
  ];

  return { headers, exampleRows, dosAndDontsRows };
}
