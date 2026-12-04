# KYC — Government Registration Document (per-tenant) — FINAL DESIGN

Status: ✅ in prod since `06c6e484` (2026-11-30). Design: FINAL (owner sign-off on all 20 design questions, 2026-11-28; 5 design consequences in §14 pending owner
confirmation). Base: prod `44341503`. This is the single spec the build lanes code against.

Classification: **TENANT-SCOPED behaviour** behind a per-tenant flag (default OFF; Deoleo byte-identical when OFF) +
**owner-APPROVED platform-wide pieces**: (a) 5 additive `KycDocumentType` values (+ one additive index, §14-1),
(b) setting-reading/shared helper code, (c) re-KYC carry-forward copies `metadata` for ALL document types (decision 17).

User-facing name everywhere: **"Government Registration Document"**. Internal naming: `govRegistration*` / `GOVREG_*`.

---

## 0. Owner decisions (2026-11-28)

| # | Decision |
|---|---|
| 1 | Approved: `GOVREG_FSSAI_LICENSE`, `GOVREG_UDYAM_CERTIFICATE`, `GOVREG_TRADE_LICENSE`, `GOVREG_SHOP_ESTABLISHMENT`, `GOVREG_OTHER` (additive). |
| 2 | Others: name required (2–80), number optional. |
| 3 | FSSAI = exactly 14 digits; Udyam = `^UDYAM-[A-Z]{2}-\d{2}-\d{7}$` (upper/trim); Trade / Shop & Est free text 1–50. |
| 4 | Registration number UNIQUE per tenant per (type, number), except within the same parent–child group; server-enforced; error names the outlet. |
| 5 | Non-GST child in a GST-registered group is invoiced on the GROUP/PARENT GSTIN (Lane D, money path, dual audit). |
| 6 | SO-Declaration with flag ON: dropdown shown; PAN and Government Registration Document both OPTIONAL; whatever is provided must be valid. |
| 7 | Flag ON: rejecting GST_DOCUMENT unlocks `gstCertificate` + `gstNumber` + `panNumber`. |
| 8 | Old outlets without PAN: not forced when PAN is locked. |
| 9 | Flag ON overrides `kycGstinRequired`; flag OFF → `kycGstinRequired` exactly as today (two separate settings). |
| 10 | Legacy approved outlets: blanks in exports; re-entry defaults to GST. |
| 11 | Changing the dropdown clears the upload. |
| 12 | Bulk re-KYC template header unchanged. |
| 13 | Flag-ON dump decision headers renamed ("Government Registration Document — …", "PAN Check — …"); bulk-verify parser accepts BOTH old and new names. |
| 14 | Mixed-tenant dump: any in-scope tenant ON → new names for all rows; Deoleo-only scope byte-identical. |
| 15 | "Government Registration Document Type" + "Registration No." added to ALL FOUR exports (outlet-master, kyc-review-dump, kyc-status, kyc-rejected) for flag-ON. |
| 16 | `confirmOff` warning on the console toggle. |
| 17 | Approved platform-wide: carry `metadata` forward on re-KYC for ALL document types. |
| 18 | Registration numbers masked exactly like GSTIN for masked readers. |
| 19 | Spelling: "Trade License", "FSSAI License" (matching the app). |
| 20 | Outlet-master: the two new columns go right after the document column. |

Dropdown defaults to **GST Certificate**; re-entry / resubmit / re-KYC pre-selects the previously submitted type.

---

## 1. Why dedicated enum values (collision analysis)

`TRADE_LICENSE` / `SHOP_ESTABLISHMENT` / `OTHER` cannot be reused for registration documents:
- Re-entry slot rebuild `DOC_TYPE_TO_KEY` (sales/kyc/new/page.tsx:243) maps `SHOP_ESTABLISHMENT` → address slot.
- Re-KYC carry-forward (kyc.service.ts ~2940) keeps "one (latest) per type" → two `SHOP_ESTABLISHMENT` rows (address +
  registration) would lose one (data loss).
- `allowedDocTypes` (api/src/common/rekyc-fields.ts:142) is keyed by type → address and registration flags would cross-unlock.
- Review dump `resolveDumpDocuments` (:6831): address column = `SHOP_ESTABLISHMENT ?? TRADE_LICENSE`; `OTHER` is
  file-name-split into board photo / self-declaration.
- Imported Bajaj documents = `OTHER` + `metadata.label` (kyc-doc-label.ts).
- Outlet-master "Address Proof" column is keyed by `SHOP_ESTABLISHMENT`.

Storage: **no new columns**. Number + name live in `KycDocument.metadata` on the registration document row (`getOne`
spreads every `KycSubmission` scalar, so new columns would change Deoleo's JSON; the number travels with the document
through the existing re-KYC lock and carry-forward).

---

## 2. Data model + migration (Step 0)

### 2.1 Schema
`api/prisma/schema.prisma`: append to `enum KycDocumentType`, AFTER `OTHER`:
`GOVREG_FSSAI_LICENSE`, `GOVREG_UDYAM_CERTIFICATE`, `GOVREG_TRADE_LICENSE`, `GOVREG_SHOP_ESTABLISHMENT`, `GOVREG_OTHER`.

### 2.2 Migration
`api/prisma/migrations/20261128120000_kyc_gov_registration/migration.sql` (idempotent, re-runnable, no backfill):

```sql
-- KYC Government Registration Document (owner-approved 2026-11-28). Additive only. New labels are not used in this
-- migration. The index only holds rows that carry a registration number (none until a tenant turns
-- kycGovRegistrationDoc ON).
SET lock_timeout = '5s';
ALTER TYPE "KycDocumentType" ADD VALUE IF NOT EXISTS 'GOVREG_FSSAI_LICENSE';
ALTER TYPE "KycDocumentType" ADD VALUE IF NOT EXISTS 'GOVREG_UDYAM_CERTIFICATE';
ALTER TYPE "KycDocumentType" ADD VALUE IF NOT EXISTS 'GOVREG_TRADE_LICENSE';
ALTER TYPE "KycDocumentType" ADD VALUE IF NOT EXISTS 'GOVREG_SHOP_ESTABLISHMENT';
ALTER TYPE "KycDocumentType" ADD VALUE IF NOT EXISTS 'GOVREG_OTHER';
CREATE INDEX IF NOT EXISTS "kyc_documents_govreg_number_idx"
  ON "kyc_documents" ("documentType", (("metadata"->>'govRegistrationNumber')))
  WHERE ("metadata" ? 'govRegistrationNumber');
RESET lock_timeout;
```
The index is migration-only (Prisma cannot express it), like the existing partial unique indexes.
Traps (RESUME §8): no `SET LOCAL`; never `prisma migrate dev`; make the worktree's `.prisma` / `@prisma/client` local
before `prisma generate` (node_modules is a shared junction).

### 2.3 Metadata on the registration document row
`{ govRegistrationNumber?: string, govRegistrationName?: string }`, both normalized (§5.2). Never the `label` key
(reserved for imported `OTHER`). GST rows carry no metadata; the GST number is `ChannelPartner.gstNumber`.

---

## 3. Per-tenant setting + console toggle (Step 0)

Pattern: `clients.features` behaviour flag (like `gifsyRejectFastTrack` / `soDeclarationKyc`).
- Key **`kycGovRegistrationDoc`**. ON iff stored value === `true`; absent/false = OFF (default OFF).
- Backend: add to `consoleFeatures()` + `BOOLEAN_FEATURE_KEYS` in `api/src/gifsy/gifsy.service.ts`. `KycService.create`
  reads it from the existing uncached `geoClient.features` (`prisma.client.findUnique`, ~line 1943) — no extra query, no
  fail-open cache.
- Frontend: `FeatureFlags` + `FeatureKey` Omit list (`platform/src/lib/platform/client-config.ts`),
  `default-client-config.ts` (false), `normalizeFeatures` (`platform/src/lib/tenant-features.ts`), `BehaviourFlagKey` +
  `BEHAVIOUR_FLAG_META` (`platform/src/lib/platform/behaviour-flags.ts`). Client detail + new-client wizard render it.
- META:
  - label "Government Registration Document choice in KYC"
  - description "Reps pick the outlet's Government Registration Document: GST Certificate (default), FSSAI License, Trade
    License, Shop & Establishment, Udyam Certificate or Others. The GST number is asked only for a GST Certificate; other
    documents need their registration number. PAN becomes compulsory (SO Declaration: optional). Existing approved
    outlets are not affected."
  - confirmOn: title "Turn on Government Registration Document choice?"; points: "New KYCs and re-KYCs can use FSSAI /
    Trade / Shop & Establishment / Udyam / Others instead of a GST Certificate." · "PAN becomes compulsory (SO
    Declaration: optional)." · "Already-approved outlets are not changed."; confirmLabel "Yes, turn on".
  - confirmOff: title "Turn off Government Registration Document choice for {tenant}?"; points: "New KYCs and re-KYCs go
    back to GST Certificate only; the 'GSTIN required' setting applies again." · "Outlets already approved with a non-GST
    document keep it, but their next re-KYC will need a GST Certificate (and a GSTIN if 'GSTIN required' is on)." ·
    "Exports go back to the GST Certificate column."; confirmLabel "Yes, turn off".
- `kycGstinRequired` stays separate: flag ON → ignored for STANDARD KYC (GST required iff GST Certificate picked); OFF →
  exactly today.

---

## 4. Shared contract (Step 0 — frozen; all lanes import, none edit)

### 4.1 `api/src/common/gov-registration.ts` (pure; mirror `platform/src/lib/gov-registration.ts`, string literals only)
```ts
export const GOV_REGISTRATION_FEATURE = 'kycGovRegistrationDoc';
export type GovRegistrationDocType =
  | 'GST_CERTIFICATE' | 'GOVREG_FSSAI_LICENSE' | 'GOVREG_TRADE_LICENSE'
  | 'GOVREG_SHOP_ESTABLISHMENT' | 'GOVREG_UDYAM_CERTIFICATE' | 'GOVREG_OTHER';
/** Dropdown order (GST first = default). */
export const GOV_REG_DOC_TYPES: readonly GovRegistrationDocType[] = [
  'GST_CERTIFICATE', 'GOVREG_FSSAI_LICENSE', 'GOVREG_TRADE_LICENSE',
  'GOVREG_SHOP_ESTABLISHMENT', 'GOVREG_UDYAM_CERTIFICATE', 'GOVREG_OTHER'] as const;
export const GOV_REG_NON_GST_TYPES: readonly GovRegistrationDocType[];        // the 5 GOVREG_*
export const GOV_REG_NUMBER_REQUIRED: ReadonlySet<GovRegistrationDocType>;    // FSSAI, UDYAM, TRADE, SHOP_EST
export const GOV_REG_LABELS: Record<GovRegistrationDocType, string> = {
  GST_CERTIFICATE: 'GST Certificate', GOVREG_FSSAI_LICENSE: 'FSSAI License',
  GOVREG_TRADE_LICENSE: 'Trade License', GOVREG_SHOP_ESTABLISHMENT: 'Shop & Establishment',
  GOVREG_UDYAM_CERTIFICATE: 'Udyam Certificate', GOVREG_OTHER: 'Others' };
export const GOV_REG_HEADING = 'Government Registration Document';
export const GOV_REG_EXPORT_HEADERS = {
  doc: 'Government Registration Document', type: 'Government Registration Document Type', number: 'Registration No.' } as const;
export const GOV_REG_FIELD_LABELS = { GST_DOCUMENT: 'Government Registration Document', PAN_CHECK: 'PAN Check' } as const;
export const GOV_REG_META_NUMBER = 'govRegistrationNumber';
export const GOV_REG_META_NAME = 'govRegistrationName';
export const PAN_REGEX = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
export const FSSAI_REGEX = /^\d{14}$/;
export const UDYAM_REGEX = /^UDYAM-[A-Z]{2}-\d{2}-\d{7}$/;
export function isGovRegistrationEnabled(features: unknown): boolean;   // features?.[KEY] === true
export function isGovRegType(t: unknown): t is GovRegistrationDocType;
export function isNonGstGovRegType(t: unknown): boolean;
/** trim, collapse inner whitespace, upper-case; '' → null. */
export function normalizeGovRegNumber(raw: string | null | undefined): string | null;
/** Error message (§5.2 wording) or null. `number` already normalized. */
export function govRegNumberError(type: GovRegistrationDocType, number: string | null, required: boolean): string | null;
export function govRegNameError(name: string | null, required: boolean): string | null; // 2–80 after trim
/** "Others — <name>" for GOVREG_OTHER with a name, else GOV_REG_LABELS[type]. */
export function govRegDisplayLabel(type: GovRegistrationDocType, name?: string | null): string;
/** Mask exactly like maskPartnerSensitiveFields: '****' + last 4 (≤4 chars → '****'). */
export function maskGovRegNumber(v: string | null): string | null;
export interface GovRegistrationSummary {
  type: GovRegistrationDocType | null;   // null = legacy (no registration doc + no GSTIN)
  label: string | null;                  // govRegDisplayLabel(type, name)
  number: string | null;                 // GST → effective GSTIN; else metadata number (masked per reader)
  name: string | null;                   // GOVREG_OTHER only
  isGst: boolean;                        // type === 'GST_CERTIFICATE' (legacy with GSTIN → GST)
  inherited: boolean;                    // GST cert carried from the group at create
  invoiceGstinSource: 'OWN' | 'GROUP' | 'NONE';
}
/** Newest doc whose type ∈ GOV_REG_DOC_TYPES; none + GSTIN → GST (number = GSTIN); none + no GSTIN → type null. */
export function govRegistrationFromDocs(
  docs: { documentType: string; metadata?: unknown; createdAt?: Date | string }[],
  gstNumber: string | null,
  opts?: { inherited?: boolean; invoiceGstinSource?: 'OWN' | 'GROUP' | 'NONE' },
): GovRegistrationSummary;
```

### 4.2 `api/src/kyc/gov-registration-scope.ts` (Step 0; DB helpers shared by B + C)
```ts
/** Same semantics as KycService.fastTrackInScope: record tenant → its flag; tenant-pinned caller → its tenant;
 *  un-assumed GIFSY → true iff ANY tenant has the flag. Read ERROR → warn + false (never invents columns). */
export async function govRegistrationInScope(prisma, tenant: TenantService, user: JwtPayload, recordClientId?: string | null): Promise<boolean>;
/** clientId → flag, ONE query. */
export async function loadGovRegistrationFlags(prisma, clientIds: string[]): Promise<Map<string, boolean>>;
/** submissionId → registration docs (types ∈ GOV_REG_DOC_TYPES, newest first, with metadata), ONE query. */
export async function loadGovRegistrationDocs(prisma, submissionIds: string[]): Promise<Map<string, { documentType: string; metadata: unknown; createdAt: Date }[]>>;
```

### 4.3 `api/src/common/group-gstin.ts` (Step 0; used by B and D)
```ts
/** The group's invoicing GSTIN: (1) the PARENT partner (isParent, onboardedAt != null, deletedAt null) with a valid
 *  gstNumber; else (2) the APPROVED grouped sibling (isParent false, deletedAt null, some APPROVED kycSubmission,
 *  outlets some {parentId, deletedAt null}) with a valid gstNumber, ordered [createdAt asc, id asc] (stable).
 *  Null when none. pan = gstin.slice(2, 12). Tenant-scoped by clientId. */
export async function resolveGroupGstin(db, clientId: string, parentId: string):
  Promise<{ gstin: string; pan: string; sourcePartnerId: string } | null>;
```

### 4.4 API payload (`POST /v1/kyc`, `CreateKycDto`)
```ts
govRegistration?: { type: GovRegistrationDocType; number?: string; name?: string }
```
`GovRegistrationDto`: `@IsIn(GOV_REG_DOC_TYPES)` type; `@IsOptional() @IsString() @MaxLength(80)` number and name (format
checks in the service). The document rides in `documents[]` as `{ type: <same value>, fileKey, fileUrl, … }`;
`KycDocumentDto` unchanged; the server writes metadata from `govRegistration` onto that row.

### 4.5 Response additions (ONLY when the record's tenant has the flag ON; OFF JSON byte-identical)
| Surface | Key | Notes |
|---|---|---|
| `GET /kyc/:id` | `submission.govRegistration: GovRegistrationSummary` | number masked for masked readers (§8.4) |
| `GET /kyc/:id` | `documents[].metadata.govRegistrationNumber` | masked for masked readers |
| `GET /kyc/review-queue` | each entry `govRegistration` | per row, by that row's tenant (`loadGovRegistrationFlags`) |
| `GET /sales/outlets` | `existingKyc.govRegistration: { type, number, name } \| null` | full values; the re-entry pre-fill source (`GET /kyc/:id` masks for reps) |

### 4.6 Export-row type additions (Step 0; type-only lines in `api/src/kyc/kyc-review-dump.ts`)
`KycReviewDumpEntry.govRegistration?: GovRegistrationSummary | null` and `RejectedKycRow.govRegistration?: GovRegistrationSummary | null`.

---

## 5. Server rules — `KycService.create` (Lane B)

`E(f)` = existing `canProvide(f)` (editable this submission: new KYC, blanket re-KYC, or flag `f` set). The
`gstCertificate` flag governs type + number + name + document.

### 5.1 Flag OFF (every tenant incl. Deoleo)
Unchanged. A body carrying `govRegistration`, or any `documents[].type` ∈ `GOV_REG_NON_GST_TYPES` → 400 "This document
type is not enabled for this tenant."

### 5.2 Flag ON — STANDARD variant (all checks BEFORE any write)
1. **Editability.** `!E(gstCertificate)` → ignore incoming `govRegistration` and any incoming registration document; the
   prior registration document (+ metadata) is carried forward (§6.3); effective type = carried doc's type; legacy → none
   required. Else `govRegistration` required → 400 "Choose the Government Registration Document type."
2. **Document.** Exactly one document with type ∈ `GOV_REG_DOC_TYPES`, equal to `govRegistration.type`. Missing → 400
   "Upload the Government Registration Document (<label>)."; mismatched → 400 "The uploaded document does not match the
   selected type (<label>)."; more than one → 400 "Only one Government Registration Document can be uploaded."
   Exception: GST with `groupCarryGstCert` set (group inheritance, §7) needs no upload.
3. **GST Certificate.** When `E(gstNumber)`: GSTIN required + existing regex (existing messages). Effective PAN =
   `gstin[2..12]`; payload PAN non-blank and ≠ derived → 400 "PAN must match the PAN inside the GSTIN (<derived>)."; blank
   → set to derived. `number`/`name` ignored.
4. **FSSAI / Udyam / Trade / Shop & Est.** `number = normalizeGovRegNumber(...)`, required: FSSAI → "FSSAI License number
   must be exactly 14 digits."; Udyam → "Udyam number must look like UDYAM-XX-00-0000000."; Trade/Shop & Est (1–50) →
   "<label> number is required (up to 50 characters)." Non-blank `gstNumber` → 400 "GST number is only for a GST
   Certificate — clear it or choose GST Certificate." No expiry (`expiresAt` null).
5. **Others.** `name` required, 2–80 after trim → "Document name is required (2–80 characters)."; `number` optional (if
   given 1–50, normalized). GST rule as in 4.
6. **PAN.** When `E(panNumber)`: required + `PAN_REGEX` after `normalizeIdentityValue('pan')` → "PAN is required." / "PAN
   must be 5 letters, 4 digits and 1 letter (e.g. ABCDE1234F)." PAN locked and stored blank → not demanded (decision 8).
7. The `kycGstinRequired` check (~line 2269) is SKIPPED (rule 3 replaces it).
8. **GST ↔ non-GST switch on re-KYC** (prior effective GST-ness differs): requires `E(gstNumber)`, else 400 "Changing
   between a GST Certificate and another document needs the GST details reopened — ask the reviewer to reject the
   Government Registration Document."
9. **Registration uniqueness** (§5.3) for any non-null number.
10. **Classification default (non-GST type).** New partner: `gstRegistrationType = groupClassification?.gstRegistrationType
    ?? 'UNREGISTERED'`; `entityType` unchanged rule. Re-KYC: stage in `proposedPartner` `gstNumber: null` (explicit clear,
    §6.1) when the stored GSTIN is non-blank, and `gstRegistrationType: 'UNREGISTERED'` UNLESS the outlet is grouped and
    `resolveGroupGstin` is non-null (group lock governs; invoiced on the group GSTIN, §9). GST type → nothing staged.
11. **Metadata.** Write `{govRegistrationNumber, govRegistrationName}` (omit absent keys) onto the created registration
    document row.

### 5.3 Registration-number uniqueness (decision 4) — `api/src/kyc/gov-registration-uniqueness.ts` (Lane B, new)
- Scope: (tenant, documentType, normalized number). GST not covered here (already has its partial unique index).
- Holder: a partner whose LATEST `KycSubmission` (createdAt desc, any status) has a doc of that type with
  `metadata->>'govRegistrationNumber' = number`, `partner.clientId = tenant`, `partner.deletedAt IS NULL` (mirrors PAN;
  the 48h stale-draft cleanup frees abandoned drafts).
- Allowed: holder = this outlet's own partner; or holder in the SAME group (`holder.groupId IS NOT NULL AND
  holder.groupId = effectiveGroupId`; `effectiveGroupId` = outlet's `parentId`, null on a group departure — same
  `isDeparture` rule as PAN).
- Race-proofing: inside the create `$transaction`, `pg_advisory_xact_lock(hashtextextended('GOVREG|'||clientId||'|'||type||'|'||number, 0))`,
  then the check (raw SQL via the §2.2 index), then create the registration `KycDocument` row INSIDE the same
  transaction (only this row moves into the tx; other documents stay as is).
- Error (400): "Registration No. <number> (<label>) is already used by outlet <outletCode> (<outletName>). Each outlet
  needs its own registration unless they are in the same group." (holder's primary outlet: isPrimary desc, createdAt asc).

### 5.4 Flag ON — SO-Declaration variant (decision 6)
Dropdown shown (default GST). Everything OPTIONAL, but what is provided must be valid: `govRegistration` may be absent;
if present an uploaded registration doc must match its type, a provided number must pass the type's format, a provided
Others name must be 2–80. GST type: GSTIN optional; if typed → valid; PAN derived as rule 3. Non-GST type with a typed
GSTIN → rule-4 error. PAN optional; if typed → `PAN_REGEX`. Uniqueness applies to any provided number. Classification:
existing SO default unchanged; non-GST type with a PAN → rule-10 default. Fast-track and ASM-signature rules untouched.

---

## 6. Re-KYC, approval and classification (Lane B unless noted)

### 6.1 Clearing a GSTIN
`proposedPartner.gstNumber === null` (key present) means CLEAR (legacy proposals never contain null). `applyBridgeOutcome`
(~5822) applies null when the key is present and null; also applies a staged `gstRegistrationType` in the same
`channelPartner.update`, BEFORE `assertClassificationSet` / `ensureGroupClassification`. `overlayProposedIdentity` and the
proposed-changes diff render a clear as "<old> → —".

### 6.2 Re-KYC flag mapping (decision 7)
At both call sites (`reKyc` :5198 and field-reject commit :6208), record tenant flag ON: `GST_DOCUMENT → ['gstCertificate',
'gstNumber', 'panNumber']`; OFF → `['gstCertificate']` (unchanged).

### 6.3 Carry-forward copies metadata (decision 17, ALL types)
Re-KYC per-outlet carry (~2955) adds `metadata: d.metadata ?? undefined`. Group carry-forward: `CarryForwardDoc` gains
`metadata`; `resolveGroupCarryForwardDocs` selects it (`api/src/common/partner-group.helper.ts`). Bajaj imported `OTHER`
docs keep `metadata.label` on re-KYC.

### 6.4 Allowed doc types (Lane C, `api/src/common/rekyc-fields.ts`)
`allowedDocTypes`: `gstCertificate` flagged → ALL of `GOV_REG_DOC_TYPES`. Inert for OFF tenants (§5.1 rejects `GOVREG_*`).
Carry-forward then excludes all six types when flagged.

### 6.5 `gstDetails` guard (flag ON)
`effGst` = proposed `gstNumber` when the key is present (null = cleared), else the live partner's.
- blank AND (ungrouped OR `resolveGroupGstin` null) → `gstRegistrationType` must be `UNREGISTERED`; else 400 "This outlet
  has no GSTIN — GST Registration Type must be Unregistered."
- blank AND grouped AND `resolveGroupGstin` non-null → existing group-lock rule only (invoiced on the group GSTIN, §9).
- present → any type.

### 6.6 Approval gate addition (flag ON) — §14-4 pending confirmation
After the classification gate: own effective GSTIN present AND `gstRegistrationType === 'UNREGISTERED'` → 400 "This outlet
has a GSTIN — set GST Registration Type to Regular or Composition before approving."

### 6.7 Read surfaces (B)
- `getOne`: `govRegistration` (§4.5) from the submission's docs + effective GSTIN (proposedPartner overlay first);
  `inherited` = GST cert whose fileKey equals the group source's; `invoiceGstinSource` OWN / GROUP (§6.5 grouped case) / NONE.
- `reviewQueue`: same key per row (one `loadGovRegistrationFlags` + one `loadGovRegistrationDocs`).
- `reviewDumpPage` / `rejectedExportPage`: populate `govRegistration` per entry/row when `govRegistrationInScope(user)`.
- `resolveDumpDocuments`: `gstCertificateUrl` = `GST_CERTIFICATE ?? newest GOVREG_*` (identical for OFF tenants).
- `sales.service.ts` `existingKyc.govRegistration` (flag ON only): `{type, number, name}` from the latest submission's
  registration doc; else `{type:'GST_CERTIFICATE', number: gstNumber, name:null}` when a GSTIN exists; else null. Full
  values (like `gstNumber` there).

---

## 7. Parent–child groups
- Child with the same GSTIN as the group: inherits the group GST cert exactly as today (no upload; GST_DOCUMENT
  auto-approved GROUP_INHERITED).
- Child with its own different GSTIN: existing "GST certificate is required — … differs from the group" throw; its
  GSTIN's PAN must equal the group PAN (`checkPanMatchesGroup`).
- Non-GST child: PAN locked to `groupPan` when one exists (else typed and must equal group PAN); uploads its own
  registration document; GST_VALIDATION never inherited → reviewer does the PAN check; classification = group lock when
  one exists; invoiced on the group GSTIN (§9). No group classification → UNREGISTERED default.
- Registration number may be shared within the group (§5.3).
- **Owner decision 2026-11-28 (flag ON):** a child with its OWN valid GSTIN may be set to Regular/Composition even when
  the group lock is Unregistered (its own GSTIN wins). When such a child is approved and the parent has no GSTIN, that
  GSTIN becomes the GROUP's GSTIN: the group classification lock moves to that registration type and later non-GST
  children are invoiced on it. The lock follows the same GSTIN `resolveGroupGstin` returns (parent first, else the
  earliest approved sibling with a valid GSTIN). Already-approved siblings are never rewritten silently.
- **Owner decision 2026-11-29 ("Update children too")**: `POST /kyc/parents/:id/gst-registration-type` also moves every
  child of the group with NO valid GSTIN of its own and the OTHER Regular/Composition type to the parent's new type — same
  transaction (under the group-classification lock), one `CHANNEL_PARTNER` audit row per child, and the response lists
  them (`updatedChildren`: outlet code + name + old → new + `kycApproved`); the Owner Groups screen shows that list in an
  alert box. Dual audit 2026-11-29: the children come from ONE shared selection (`api/src/common/group-children.ts`,
  also behind the Owner Groups `gstAttention` line on `GET /admin/parents`): live members only (resolveGroupGstin's
  filter); "own GSTIN" = ANY non-blank value (the invoice resolver's test) — a malformed one is listed, never changed;
  PAN ≠ the group GSTIN's PAN, Unregistered and no-type children are listed, never changed (`invalidGstinChildren`,
  `panMismatchChildren`, `unregisteredChildren`, `noTypeChildren`). The parent's type is re-read INSIDE the
  transaction after the group lock; `gstDetails` takes the same lock first (flag ON, grouped). The response's
  `headline` (no lists) is the UI status line; `message` keeps the lists for API callers. Labels: Regular /
  Composition Scheme / Unregistered everywhere. The member-set-type refusal stays.
  The `gstAttention` line also lists "Out of sync — still on the old type" (no own GSTIN, PAN matches, Regular /
  Composition ≠ the group's current type — stale from before the sync); a "Re-apply parent type" button (shown only
  then) re-saves the CURRENT type, which re-syncs them. Matching the resolver, liveness is the PARTNER's `isActive`
  (an outlet's own `deactivatedAt` is not read). Flag-OFF tenants run none of this (Deoleo byte-identical). Children whose KYC is not approved yet are updated too and flagged `kycApproved: false` (re-KYC proposals never
  stage Regular/Composition for a child of a GSTIN group). Same type again → no parent write. Already-issued invoices are
  untouched; the D1b month freeze keeps an outlet already invoiced on the group GSTIN this month on that month's type.

---

## 8. Frontend

### 8.1 Capture form — Lane A (`platform/src/app/sales/kyc/new/page.tsx` + new `platform/src/components/kyc/gov-registration-picker.tsx`)
Flag source: `features.kycGovRegistrationDoc` from `useTenantFeatures('/api/sales/me')`; while loading → OFF UI (server
authoritative).
- **OFF**: byte-identical; re-entry reverse map must NOT map `GOVREG_*` into `businessDoc` (skip them).
- **ON**: card heading "Government Registration Document"; dropdown (`GOV_REG_DOC_TYPES` order, `GOV_REG_LABELS`), default
  "GST Certificate".
  - GST Certificate: today's flow (GST compulsory, PAN auto from GSTIN read-only; group PAN lock wins; `gstCertInherited`
    waiver unchanged).
  - FSSAI / Udyam / Trade / Shop & Est: GST field hidden + `form.gstNumber` cleared; "Registration No." compulsory with
    inline `govRegNumberError`; PAN typed, compulsory, `PAN_REGEX` (locked to `groupPan` when present).
  - Others: "Document name" compulsory (2–80) + optional "Registration No.".
  - Upload `documentType` = the selected type; changing the dropdown clears `docs.businessDoc` (decision 11).
  - Re-entry/resubmit/re-KYC: pre-select `existingKyc.govRegistration.type` else GST; pre-fill number/name; slot rebuild
    maps every `GOV_REG_DOC_TYPES` doc → `businessDoc`; dropdown/number/name/upload locked when
    `!isWizardFieldEditable(flags, 'businessDoc')`; when `gstNumber` locked, offer only types of the same GST-ness.
  - Checklist (`basicMissing`): "GST Certificate" → "Government Registration Document"; plus GST number (GST only),
    "Registration No." / format, "Document name", "PAN" / "A valid PAN". Checklist ↔ gate parity; locked fields never demanded.
  - `gstinRequired` = flag ON ? (GST selected && !SO) : today's expression.
  - Payload: `govRegistration: { type, number?, name? }` + the doc in `documents[]` with `type` = selected type.
- **SO variant + ON**: dropdown shown; no asterisks; optional-but-valid inline checks (§5.4).

### 8.2 Review screens — Lane C (driven by the server's `govRegistration` key)
When present:
- GST_DOCUMENT label "Government Registration Document"; subline `label · number` ("Others — name · number"); "Inherited
  from group" when `inherited`.
- GST_VALIDATION label "PAN Check" when `isGst === false` (incl. legacy type null); else "GST Validation".
- Admin detail "Tax & Registration": add a "Government Registration Document" row; registration-type select: non-GST and
  `invoiceGstinSource !== 'GROUP'` → pre-set + locked UNREGISTERED; GROUP case → existing lock + note "Invoices use the
  group's GSTIN".
- Document labels for the new types via `platform/src/lib/kyc-doc-label.ts` (Others shows its name) on admin detail,
  sales detail `DOC_LABELS`, approvals page, kyc-reviewer.
- Re-KYC badges: `platform/src/lib/rekyc-fields.ts` `flaggedDocTypes` expands `gstCertificate` to all six types.
- Key absent (OFF) → today's rendering.

### 8.3 Console
Behaviour-flags section renders the flag with `confirmOn` / `confirmOff` (§3) — Step 0 META only.

### 8.4 Masking (decision 18)
Masked readers (`!canSeeFullKycPii(role) && submission.userId !== user.sub`): `govRegistration.number` and
`documents[].metadata.govRegistrationNumber` → `maskGovRegNumber`. Others name not masked. Exports and `existingKyc`
follow GSTIN's current behaviour.

---

## 9. Invoicing — non-GST child of a GST-registered group (Lane D, money path, DUAL audit)

### 9.1 Today
Invoices are per outlet from the outlet's own partner: `generateForPeriodIn` (invoices.service.ts :150–240) and
`generateForBatch` (:538–620) skip `REGULAR && !gstNumber` and call `computeGST(base, partner.gstRegistrationType,
partner.gstNumber)`. `computeGST` charges GST only for REGULAR with a GSTIN; intra/inter-state from the GSTIN's first 2
digits vs `TECH_GIFSY.stateCode` ('19'). TDS invoices `createTdsInvoice` (:693) use `PartnerTaxInfo` from credits.service.ts
(`tdsInvoiceOwner` :1516, `recordGrossUpOnPaid` :1603, bank-file plan :3764). Cancellation re-issue (`payout-cancel.ts`
:475) recomputes from `snapshot.gstRegistrationType` + `snapshot.retailerGstin`. No group fallback today.

### 9.2 Resolver `api/src/invoices/invoice-gst-identity.ts`
```ts
export interface InvoiceGstIdentity {
  gstNumber: string | null; gstRegistrationType: string | null;
  gstinSource: 'OWN' | 'GROUP' | 'NONE'; gstinSourcePartnerId: string | null; }
export async function resolveInvoiceGstIdentity(db, args: {
  clientId: string; featureOn: boolean;
  partner: { gstNumber: string | null; gstRegistrationType: string | null; panNumber: string | null };
  outletParentId: string | null;
}, cache: Map<string, Awaited<ReturnType<typeof resolveGroupGstin>>>): Promise<InvoiceGstIdentity>;
```
Rules in order: (1) `!featureOn` → partner values, OWN (byte-identical); (2) own GSTIN → OWN; (3) no parent → NONE;
(4) `gstRegistrationType` ∉ {REGULAR, COMPOSITE} → NONE; (5) `g = resolveGroupGstin` (memoized per parentId per run), null
→ NONE (REGULAR keeps today's skip); (6) `g.pan !== normalize(partner.panNumber)` → NONE + warn; (7) → `{ gstNumber: g.gstin,
gstRegistrationType: partner.gstRegistrationType, gstinSource: 'GROUP', gstinSourcePartnerId: g.sourcePartnerId }`.

### 9.3 Wiring (D)
- Flag read once per generation run / transaction from `client.features`.
- invoices.service.ts: both generate paths call the resolver per outlet (select adds `parentId`); skip check and
  `computeGST` use resolved values; snapshot `retailerGstin` / `gstRegistrationType` = resolved; ONLY when GROUP add
  `retailerGstinSource: 'GROUP'` + `retailerGstinSourcePartnerId` (absent otherwise → OWN/NONE snapshots byte-identical).
- credits.service.ts: the three `PartnerTaxInfo` builders call the resolver (selects add `parentId`, `panNumber`);
  `createTdsInvoice` gains optional `gstinSource` / `gstinSourcePartnerId` → same snapshot keys.
- payout-cancel: unchanged; verify the re-issued snapshot keeps the source keys.
- Consequences: GST reimbursement follows the resolved GST; intra/inter-state follows the GROUP GSTIN's state code;
  `firmName` stays the outlet's own business name.

### 9.4 Dual audit
Lane D ships only after two independent audits of every §11.4 row.

---

## 10. Exports — flag-ON only (OFF byte-identical)

| Export | Gate | Change |
|---|---|---|
| outlet-master (`exports/kinds/batch1/outlet-master.ts`) | that tenant's flag (like `geoEnabled`) | "GST Certificate" → "Government Registration Document" (link = newest `GOV_REG_DOC_TYPES` doc on the latest **APPROVED** submission); right after it "Government Registration Document Type" (`govRegDisplayLabel`) and "Registration No." (GST → `partner.gstNumber`, else metadata number) — approved values only; plus ONE trailing "Pending re-KYC" column (3 new columns in all). Legacy / never approved → blanks. |
| kyc-review-dump (`kyc-review-dump.ts` + `kyc-dumps.ts`) | `govRegistrationInScope(user)` | Doc header → "Government Registration Document" (same position); field labels GST_DOCUMENT → "Government Registration Document", GST_VALIDATION → "PAN Check" (Decision/Remark headers); two trailing columns after everything. |
| kyc-rejected | `govRegistrationInScope(user)` | Same field-label renames in Verdict/Remark headers and "Rejected Fields"; two trailing columns (§14-2 pending confirmation for the renames). |
| kyc-status (`exports/kinds/batch1/kyc-status.ts` + `reports.service.ts` JSON) | that tenant's flag | THREE trailing columns — approved "Government Registration Document Type" + "Registration No." + "Pending re-KYC"; JSON rows gain the three keys only when ON. Flag ON only, per chunk of ≤ 2,000 outlets (also on the JSON path, whose outlet read is unchanged): one owner-partner-id query + one `DISTINCT ON` latest-approved id query + one documents query. Flag OFF runs the original queries (spec-pinned). |

**Owner decision 2026-11-29 (approved values only)** — outlet-master + kyc-status: the registration document link / Type /
Registration No. come from the partner's latest LIVE-APPROVED submission (APPROVED or RE_KYC_REQUIRED; GST → live GSTIN),
never from a pending re-KYC; a never-approved outlet → blank; no submission at all → the live-GSTIN fallback. One new
trailing column "Pending re-KYC" (flag ON only): blank unless the latest submission is a different, in-progress one, then
"<its document label> (Awaiting <SO|ASM|RSM> Approval)" with the tenant's hierarchy labels (Bajaj RSM → "SM"),
"(Awaiting Gifsy Approval)" or "(Resubmission Required)" — the Profile Status wording. Batched per page: one
`DISTINCT ON` query for the latest approved submission id per partner (never the full history) + one documents query
(`exports/kinds/batch1/gov-reg-approved.ts`). "Latest" and "approved" are both tenant-scoped through the PARTNER for a
flag-ON tenant (dual audit A8). The review dump + rejected export still show the submission itself.

"PAN Check" on GST rows: in a flag-ON dump the GST_VALIDATION decision column is "PAN Check — Decision" for every row; for
GST rows it means what it means today (GSTIN + PAN inside it). On screen GST rows stay "GST Validation". Field key and
values unchanged.

Bulk-verify parser (`api/src/kyc/kyc-bulk-verify.ts`): per field accept `[newLabel, oldLabel]` — GST_DOCUMENT
`['Government Registration Document', 'GST Document']`, GST_VALIDATION `['PAN Check', 'GST Validation']`; both present with
non-blank DIFFERENT decisions → row error "Conflicting decisions for <field> in the old and new columns".

---

## 11. Tests

### 11.1 Lane B
- OFF: create unchanged; `govRegistration` body / `GOVREG_*` doc → 400; `getOne` / `reviewQueue` / `existingKyc` key sets unchanged (snapshot).
- ON STANDARD: 6 types happy path; FSSAI 13/15 digits → 400; Udyam bad pattern → 400, lower-case normalized OK; Trade 51
  chars → 400; Others no name → 400, no number OK; doc/type mismatch, two registration docs, non-GST + GSTIN → 400; GST +
  PAN ≠ GSTIN-PAN → 400; GST + blank PAN → derived; PAN missing/invalid → 400; locked+blank PAN on re-KYC not demanded;
  `kycGstinRequired=true` + FSSAI accepted; metadata normalized.
- Uniqueness: other ungrouped outlet → 400 naming outletCode+name; same group OK; different type same number OK; own
  re-KYC OK; departure validated standalone; concurrent creates serialize (advisory lock); stale draft freed.
- SO + ON: nothing required; invalid provided PAN/number → 400; uniqueness applies.
- Classification: non-GST new partner → UNREGISTERED; grouped → lock values; re-KYC GST→FSSAI stages clear + UNREGISTERED,
  applied only at approval (overlay "→ —"); FSSAI→GST approval blocked while UNREGISTERED; gstDetails REGULAR without
  GSTIN (ungrouped) → 400, grouped with group GSTIN → allowed.
- Re-KYC: GST_DOCUMENT reject ON flags gstCertificate+gstNumber+panNumber, OFF gstCertificate only; switch without
  E(gstNumber) → 400; carried docs keep metadata (GOVREG + Bajaj `OTHER` label).
- Group: same-GSTIN child inherits cert; non-GST child PAN ≠ group PAN → 400; non-GST child uploads own.
- Masking: masked reader sees `****1234`; own submission unmasked.

### 11.2 Lane C
`allowedDocTypes` / `flaggedDocTypes` expansion; outlet-master OFF parity unchanged, ON renamed + 2 columns in position, GST
vs non-GST number source, legacy blanks; dump Deoleo-only scope byte-identical, ON-only and mixed renamed + trailing
columns; rejected same; kyc-status OFF file + JSON unchanged, ON trailing columns + keys; bulk-verify old / new / both-agree
/ both-conflict; UI labels, subline, locked UNREGISTERED select, group note, doc labels for 5 new types, re-KYC badge on a
flagged FSSAI doc, key-absent → today's rendering.

### 11.3 Lane A
OFF: no dropdown, re-entry skips `GOVREG_*`. ON: default GST identical to today; switching type clears upload + GST field;
per-type fields + inline validation; PAN read-only from GSTIN vs typed; group PAN lock wins; re-entry pre-selects prior
type/number/name, legacy → GST; locked re-KYC; same-GST-ness options when gstNumber locked; checklist ↔ gate parity;
payload shape; SO optional-but-valid. CI rules: `findBy`/`waitFor`, no sub-default timeouts.

### 11.4 Lane D (money — dual audit)
1. OFF: snapshots/amounts deep-equal to pre-change (fixtures incl. grouped children). 2. ON non-GST REGULAR child, parent
GSTIN state 19 → intra-state; ≠ 19 → inter-state; snapshot `retailerGstin` = parent's + source keys. 3. Own GSTIN → OWN,
no source keys. 4. UNREGISTERED child → no GST. 5. Group without valid GSTIN → REGULAR skip as today. 6. GSTIN PAN ≠ child
PAN → NONE + warn. 7. Sibling-source determinism + memoization. 8. TDS invoice paths use the resolver. 9. Cancellation
re-issue keeps GROUP GSTIN + source keys; GST reimbursement follows. 10. Regeneration idempotent with GROUP source.

### 11.5 Runtime
Staging end-to-end per role (rep capture each type, SO variant, manager approve, Gifsy review + classification + approve,
re-KYC reject → resubmit, exports, invoice generation on a test group). Owner does OTP logins where needed.

---

## 12. Lanes — disjoint file ownership

**Step 0** (one commit; frozen): `api/prisma/schema.prisma` (enum values only); the migration; `api/src/common/gov-registration.ts`;
`api/src/common/group-gstin.ts`; `api/src/kyc/gov-registration-scope.ts`; `platform/src/lib/gov-registration.ts`;
`api/src/gifsy/gifsy.service.ts` (flag keys); `platform/src/lib/platform/client-config.ts`, `default-client-config.ts`,
`behaviour-flags.ts`; `platform/src/lib/tenant-features.ts`; `api/src/kyc/kyc-review-dump.ts` (ONLY the two type lines,
§4.6); unit tests for the pure helpers.

**Lane A — capture form**: `platform/src/app/sales/kyc/new/page.tsx`; `platform/src/components/kyc/gov-registration-picker.tsx`
(new); tests under `platform/src/app/sales/kyc/new/__tests__/`.

**Lane B — API KYC**: `api/src/kyc/dto/kyc.dto.ts`; `api/src/kyc/kyc.service.ts`; `api/src/kyc/gov-registration-uniqueness.ts`
(new); `api/src/common/partner-group.helper.ts` (`CarryForwardDoc.metadata`); `api/src/sales/sales.service.ts`
(`existingKyc.govRegistration`); specs `api/src/kyc/kyc.gov-registration.spec.ts`, `api/src/kyc/gov-registration-uniqueness.spec.ts` (new).

**Lane C — re-KYC helpers, review UIs, labels, exports**: `api/src/common/rekyc-fields.ts`; `api/src/kyc/kyc-review-dump.ts`
(headers/cells, not the Step-0 lines); `api/src/kyc/kyc-bulk-verify.ts`; `api/src/exports/kinds/batch1/kyc-dumps.ts`,
`outlet-master.ts`, `kyc-status.ts`; `api/src/reports/reports.service.ts` (kyc-status call site only);
`platform/src/lib/rekyc-fields.ts`; `platform/src/lib/kyc-doc-label.ts`; `platform/src/app/sales/kyc/[id]/page.tsx`;
`platform/src/app/admin/kyc/[id]/page.tsx`; `platform/src/app/admin/kyc/approvals/page.tsx`;
`platform/src/components/admin/kyc-reviewer.tsx`; their specs (incl. outlet-master and dump parity specs).

**Lane D — invoicing**: `api/src/invoices/invoice-gst-identity.ts` (new); `api/src/invoices/invoices.service.ts`;
`api/src/credits/credits.service.ts`; specs `invoice-gst-identity.spec.ts` (new) + additions to `invoices.service.spec.ts`
and the credits TDS specs.

**Not changed (verified)**: `platform/src/lib/outlet-upload.ts` (decision 12); `platform/src/components/kyc/kyc-form.tsx`
(unwired demo; server rules cover every caller); `outlet-photo-gallery.tsx`, `lib/outlet-master-export.ts`;
`api/src/invoices/invoice.helpers.ts` (`computeGST` unchanged); `api/src/credits/payout-cancel.ts` (verify only).

**Dependencies**: Step 0 → {A, B, C, D} in parallel. B's re-KYC "no silent drop" test needs C's `allowedDocTypes`; A's
re-entry needs B's `existingKyc.govRegistration`; C's review UIs/dump cells need B's populated `govRegistration`; B and D
both use Step-0 `resolveGroupGstin`. Merge B, C, D, A, then full gates, integration (§11.5), D dual audit.
Docs (coordinator): this file, RESUME.md (§3 + §8 trap: "registration number lives in KycDocument.metadata; GOVREG_* ≠
address-proof types; proposedPartner gstNumber:null = clear"), DOCS-INDEX.md.

---

## 13. Invariants (every lane)
- Flag OFF → identical requests accepted, identical JSON keys, identical files, identical invoice snapshots.
- Existing approved outlets never modified (no backfill, no forced re-KYC).
- Address proof (`shopAddressDoc` → `SHOP_ESTABLISHMENT`) unchanged.
- The server is authoritative for every rule; the frontend only mirrors.

## 14. Design consequences — ALL CONFIRMED by the owner 2026-11-28
1. ✅ Extra additive index on `kyc_documents` for the uniqueness lookup (empty for Deoleo) — platform-wide, approved.
2. ✅ kyc-rejected export gets the same flag-ON label renames as the review dump.
3. ✅ Group-child invoicing GSTIN source: the parent's GSTIN, else the earliest-created approved sibling's; the child's PAN
   must match that GSTIN's PAN; intra/inter-state follows that GSTIN's state. **No match / no group GSTIN → invoiced
   without GST AND FLAGGED LOUDLY** (owner rule "no silent pass-through"): the generation result lists such outlets with
   the reason, and the invoice screen / Daily Ops Digest path that already reports skipped invoices must show them —
   never log-only. Lane D wires this to the existing skip/flag reporting.
4. ✅ New approval block: a flag-ON outlet with a GSTIN cannot be approved while set to Unregistered — AND the reviewer
   must be able to change the GST registration type right there (existing Gifsy "Tax & Registration" gst-details
   control stays editable for this case; Lane C verifies the select is editable whenever the effective GSTIN is present).
5. ✅ Re-entry pre-fill source = `/sales/outlets` `existingKyc` (full number on the rep's own reopened form).
