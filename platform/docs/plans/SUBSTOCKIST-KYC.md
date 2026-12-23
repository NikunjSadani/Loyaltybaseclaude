# Sub-Stockist KYC policy + ASM declaration — API contract

**Status:** API built on branch `feat/substockist-kyc`: unmerged, not on staging. Owner-confirmed rules 2026-12-23.
The frontend screens are pending; a separate agent will build them from this contract.
**Classification:** ⚠️ PLATFORM-WIDE additive schema (owner-approved 2026-12-23). The behaviour is
**TENANT + OUTLET-TYPE SCOPED**: it is off by default, so every tenant and outlet type (incl. LIVE Deoleo) behaves
exactly as today until Gifsy turns the switch on for one (client, outlet type) pair. It is meant for Bajaj `SUB_STOCKIST`.
**Audience:** the frontend agent (screens), reviewers, and future sessions.

---

## 1. What changes, in one paragraph

When the switch is ON for an outlet's type, its KYC:
- refuses the SO-Declaration variant;
- may only be submitted by an XSR or an SO;
- requires a PAN, with a GSTIN optional;
- requires a GST certificate when a GSTIN is given, and a PAN card upload when it isn't.

Everything else is today's flow. The approval chain is today's chain (XSR → SO → ASM → Gifsy; SO → ASM → Gifsy;
vacant posts skipped as today). The **ASM-level step** adds one thing: the approver reads a declaration, signs it,
and verifies an OTP sent to their own phone before approving. A signed PDF is stored, and only Gifsy reviewers and
the tenant's CLIENT_ADMINs can see it.

## 2. The switch

| Where | `OutletTypeClientConfig` (one row per client × outlet type) |
|---|---|
| Field | `kycPolicy: 'STANDARD' \| 'SUBSTOCKIST_ASM_DECLARATION'`, Prisma enum `OutletKycPolicy`, NOT NULL, default `STANDARD` |
| Template | `approverDeclarationTemplate: string \| null` (TEXT). The declaration text with `{placeholders}`. NULL means not configured. **Nothing is seeded.** |
| Read | `GET /v1/gifsy/clients/:slug/outlet-type-configs`: every item now also carries `kycPolicy`, `approverDeclarationTemplate` and `approverDeclarationPlaceholders` (a static list of the names in §6) |
| Write | `PUT /v1/gifsy/clients/:slug/outlet-type-configs/:code` accepts the two new optional fields |
| Who | Reading works as today (any Gifsy operator). **Changing `kycPolicy` or `approverDeclarationTemplate` is GIFSY_ADMIN only.** A GIFSY_STAFF sending either field gets `403 "Only a Gifsy Admin can change the KYC policy or the declaration text."` |

Write validation (400s):
- `kycPolicy` not one of the two values → `"kycPolicy must be STANDARD or SUBSTOCKIST_ASM_DECLARATION"`.
- `approverDeclarationTemplate`: a string or `null`. `''` or whitespace is stored as NULL (not configured).
  The maximum is 8000 characters: `"The declaration text is too long (max 8000 characters)."`.
  An unknown placeholder is refused: `"Unknown placeholder(s) in the declaration text: {foo}. Allowed: {approverName}, …"`.
- Every change to either field writes an `auditLog` row (`entityType: 'OUTLET_TYPE_CLIENT_CONFIG'`, with the old and new values).

The switch can be ON while the template is still NULL. Submission works; the ASM-level approval is refused until a
template exists (§5.4).

## 3. How the frontend knows the policy applies

1. **Before submission (new KYC / re-KYC wizard):** `GET /v1/kyc/policy?outletId=<outlet id>` (permission
   `kyc:initiate`, tenant-scoped; another tenant's outlet or an unknown id → 404).
   ```json
   { "outletId": "…", "outletTypeCode": "SUB_STOCKIST", "kycPolicy": "SUBSTOCKIST_ASM_DECLARATION",
     "rules": { "soDeclarationAllowed": false, "panRequired": true, "gstinRequired": false,
                "gstCertificateRequiredWithGstin": true, "panCardRequiredWithoutGstin": true,
                "submitterLevels": ["XSR", "SO"], "approverDeclarationAtAsmStep": true },
     "canSubmit": true, "cannotSubmitReason": null }
   ```
   For `STANDARD`, `rules` is `null`. `canSubmit` is `false` with
   `cannotSubmitReason: "Only an XSR or SO can submit a Sub-Stockist KYC."` when the caller is not an XSR or SO.
2. **On a submission (detail `GET /v1/kyc/:id`):** `submission.kycPolicy` is the policy **stored on the submission
   at create**. It is never re-read from the config, so turning the switch on or off later never changes an
   in-flight KYC. `submission.approverDeclaration` is described in §5.6.

## 4. Submission rules (server-enforced on create, resubmit and re-KYC: all go through `POST /v1/kyc`)

They apply when the outlet's `(clientId, outletTypeId)` config has `kycPolicy = SUBSTOCKIST_ASM_DECLARATION`. The
policy is resolved at create **uncached** and stored as `KycSubmission.kycPolicy`. Every check runs before any write.

| # | Rule | Error (all `400` unless noted) |
|---|---|---|
| S1 | Submitter must be an **XSR or SO**: the caller's own live `SalesUser` must have a hierarchy level code of rank 1 or 2 on the canonical ladder `XSR=1, SO=2, ASM=3, RSM=4, ZNM=5, NSM=6` (`levelRank()` in `kyc-live-approver.ts`, the same ranking the live-hierarchy approval uses). Anyone else is refused: ASM and above, CLIENT_ADMIN, Gifsy, outlet-owner self-enrolment, and non-sales callers. This runs **before** Bajaj's existing manager gate, so the caller sees this message. | `"Only an XSR or SO can submit a Sub-Stockist KYC."` |
| S2 | `kycVariant: 'SO_DECLARATION'` is refused | `"The SO Declaration flow is not available for Sub-Stockist KYC."` |
| S3 | PAN is required when PAN is editable this submission (first submit; on a field-flagged re-KYC only when PAN is flagged or opened). A locked PAN is never demanded, which would deadlock the re-KYC. | `"PAN is required for a Sub-Stockist KYC."` |
| S4 | PAN format `^[A-Z]{5}[0-9]{4}[A-Z]$` after trim and upper-case (the same `PAN_REGEX` as standard KYC) | `"PAN must be 5 letters, 4 digits and 1 letter (e.g. ABCDE1234F)."` |
| S5 | GSTIN optional. When given: the DTO's 15-char GSTIN format (unchanged), and the PAN must equal GSTIN chars 3–12 (the standard rule from the registration-document flow) | `"gstNumber must be a valid 15-character GSTIN"` / `"PAN must match the PAN inside the GSTIN (ABCDE1234F)."` |
| S6 | The tenant's "GSTIN compulsory" setting (`kycGstinRequired`) is **not applied** to these KYCs, because GSTIN is optional by owner rule | — |
| S7 | GSTIN given → a **GST certificate** must be on the submission: uploaded now, or carried from the group or from the prior KYC on a re-KYC. PAN card upload is optional. | `"GST certificate upload is required when a GSTIN is entered."` |
| S8 | No GSTIN → a **PAN card** must be on the submission: uploaded now, or carried from the prior KYC on a re-KYC | `"PAN card upload is required when there is no GSTIN."` |
| S9 | `documents[]` may never carry `ASM_DECLARATION` (this applies to every tenant and policy; that document is only created by the approval step) | `"The ASM declaration can only be attached at approval."` |
| S10 | GIFSY-reject fast-track (`gifsyRejectFastTrack`, Bajaj) is **not applied** to these KYCs. A resubmission after a Gifsy rejection goes back through the managers, so the ASM-level declaration is always signed again. This matches the existing SO-Declaration exclusion. | — |

Unchanged from today: bank/UPI and the cancelled cheque, photos, address, owner signature, owner consent OTP,
geo-fence, location gate, group/uniqueness, the registration-document flow (`kycGovRegistrationDoc`) when that
flag is on (its rules still apply on top), and the re-KYC locks.

Document upload is unchanged: `POST /v1/kyc/documents` (multipart `file` + `documentType`) → `{ fileKey, … }`, then
the key goes in `documents[]` on create. Document types: `PAN_CARD`, `GST_CERTIFICATE` (existing). A wizard should
show the PAN card as required when the GSTIN field is empty, and the GST certificate as required when it is filled.

**Verification grid (Gifsy):** unchanged, all 7 fields (`requiredFieldKeys` returns the 7 keys for this policy). The
reviewer reads `GST_DOCUMENT` as "GST certificate, or the PAN card when there is no GSTIN".

## 5. The ASM-level declaration

### 5.1 Which step carries it (verified against today's code)
Today's chain (`kyc.service.ts firstApprove`, ~L5111-5125; `kyc-live-approver.ts`):
- **Multi-level tenants (Bajaj `multiLevelApproval`):** `POST /v1/kyc/:id/first-approve` is called **once per
  manager step**. An approval at the SO level (`PENDING_SO_APPROVAL`) climbs to the next active manager's
  level (`resolveNextActiveManagerLevel` → `PENDING_ASM_APPROVAL`, or `PENDING_RSM_APPROVAL` if the ASM is vacant).
  Any other step goes to `PENDING_GIFSY`.
- **Single-stage tenants:** one manager step, then `PENDING_GIFSY`.
- The actor is always the **live approver** (`assertLiveApprover`): vacant, deleted or inactive posts are skipped.

**Rule:** the declaration is required on the manager step whose approval moves the KYC to **`PENDING_GIFSY`**. In
practice:

| Case | SO step | ASM-level step |
|---|---|---|
| XSR submits | SO approves exactly as today: no declaration, no OTP | ASM reads, signs and OTP-verifies, then approves → Gifsy |
| SO submits | — | ASM declaration → Gifsy |
| ASM vacant | SO as today | the live approver at that step (e.g. RSM) signs; their own name and level fill the placeholders |
| SO vacant, XSR submits | skipped (live hierarchy) | ASM declaration → Gifsy |
| No active ASM or above (owner decision 2026-12-23: **wait for an ASM**) | the SO approves as today, but the KYC does **not** go to Gifsy: it moves to `PENDING_ASM_APPROVAL` and **waits** | nobody can act yet → loud "no approver" state (below). As soon as an ASM-or-above login is active in the rep's chain, it becomes the live approver and signs as normal |
| SO submits, no active ASM or above | — | same: waits at the manager stage with the loud state |

**The SO never signs.** The declaration step's approver must be at ASM level or above (level rank ≥ 3). If the SO's
approval would otherwise end the manager stage, the KYC waits for an ASM instead. For a Sub-Stockist KYC this also
holds on a single-stage tenant: the policy always forces the multi-level climb.

**Waiting state (no silent pass-through).** This reuses the live-hierarchy "no active manager" mechanism:
- the KYC detail and each list row carry `noActiveApprover: true`, `canAct: false`, `awaitingApprover: null`, and
  `awaitingMessage: "Waiting for an ASM — no active ASM or above for this outlet."`;
- STANDARD KYCs keep the existing no-approver text;
- the admin KYC list filter `?noActiveApprover=true` and the banner count include these KYCs;
- `POST first-approve` by anyone at this point → the existing `403` (nobody is the live approver).

The detail endpoint tells the frontend whether the caller's step needs the declaration
(`approverDeclaration.requiredAtThisStep`).

### 5.2 `GET /v1/kyc/:id/approver-declaration`
Permission `kyc:approve`; roles are the same as first-approve. The caller must be the submission's **live approver**,
otherwise `403 "Only the submitting rep’s reporting manager can approve this KYC."` (the existing message).
The KYC must be at a field-approval status (else `409 "This KYC is not waiting for a manager approval."`).
```json
{
  "kycPolicy": "SUBSTOCKIST_ASM_DECLARATION",
  "requiredAtThisStep": true,
  "configured": true,
  "message": null,
  "text": "I, Ravi Kumar (Area Sales Manager, EMP0042), declare that …",
  "textHash": "sha256-hex",
  "fields": { "approverName": "Ravi Kumar", "approverRole": "Area Sales Manager", "approverEmployeeCode": "EMP0042",
              "outletName": "…", "outletCode": "…", "outletAddress": "…", "ownerName": "…", "pan": "ABCDE1234F",
              "gstin": "N/A", "submittedByName": "…", "submittedAt": "23-Dec-2026 14:05", "date": "23-Dec-2026" },
  "approver": { "name": "Ravi Kumar", "levelName": "Area Sales Manager", "employeeCode": "EMP0042",
                "phoneMasked": "******3210", "hasPhone": true }
}
```
- STANDARD submission → `{ "kycPolicy": "STANDARD", "requiredAtThisStep": false }`.
- SS submission at the SO step → `requiredAtThisStep: false`, with no text. The SO approves as today.
- Template missing → `configured: false`, `text: null`,
  `message: "Declaration text not set — ask Gifsy to configure it"`. The frontend shows that message and disables Approve.
- The text is rendered **server-side** from live data at that moment (§6). `textHash` is the SHA-256 of the exact
  text. The client must send it back on approve (§5.4), which proves the approver signed exactly what they read.

### 5.3 `POST /v1/kyc/:id/approver-declaration/otp`
Body: none. Same access rules as 5.2, and only when `requiredAtThisStep && configured`.
- The OTP goes to the **caller's own registered phone** (`User.phone` of the approver, last 10 digits). It is never
  a body value. No usable phone → `400 "Your profile has no mobile number — ask your admin to add it."`.
- Purpose `KYC_APPROVER_DECLARATION` (new `OtpPurpose` value), with `referenceId` = the submission id. 6 digits,
  10 min expiry, 3 attempts.
- Each send supersedes the earlier unverified OTPs for this (phone, submission).
- Caps: 5 sends per hour per (phone, submission), and 15 sends per hour per phone across the tenant →
  `429 "Too many OTPs sent to this number. Please try again later."`. The caps are skipped when FIXED_OTP is active
  (staging/dev only, as for every other OTP).
- MSG91 SMS template: the **global** `MSG91_OTP_TEMPLATE_ID`. No per-tenant template key was added (§8).
- Response: `{ "success": true, "expiresIn": 600, "phoneMasked": "******3210" }`.
- Not required at this step → `400 "No declaration is needed at this approval step."`. Template missing →
  `400 "Declaration text not set — ask Gifsy to configure it"`.

### 5.4 `POST /v1/kyc/:id/first-approve` (extended)
```json
{ "remarks": "optional",
  "approverSignatureFileKey": "kyc/bajaj/…png",
  "declarationTextHash": "sha256-hex from 5.2",
  "declarationOtp": "123456" }
```
**The server builds the PDF (owner decision 2026-12-23).** The client sends **no PDF**: `approverDeclarationPdfFileKey`
is refused with `400 "The declaration PDF is built by the server — do not send approverDeclarationPdfFileKey."`.
The signature must be a PNG or JPEG uploaded via `POST /v1/kyc/documents` (`documentType: SIGNATURE`). Any other
type, or an unreadable file, gets `400 "The signature must be a PNG or JPEG image."`.

The three declaration fields are required **only** when the step needs the declaration. Every other step (including
all STANDARD and SO_DECLARATION steps) ignores them, so those requests behave exactly as today. Checks, in order
(all before any write):
1. The template is configured → else `400 "Declaration text not set — ask Gifsy to configure it"`.
2. The signature key is present and inside `kyc/<clientId>/` →
   `400 "Sign the declaration and verify the OTP sent to your mobile to approve."` /
   `400 "Invalid declaration document reference"`.
3. `declarationTextHash` equals a fresh server re-render → else
   `409 "The declaration text changed — reload it, then sign and verify again."`. This catches a template edit,
   a data change, or the `{date}` rolling over at IST midnight.
4. OTP: the newest unexpired, unverified `KYC_APPROVER_DECLARATION` OTP for (approver phone, submission). The attempt
   is claimed atomically, with the same messages as consent:
   - `400 "OTP not found or expired"`;
   - `400 "Invalid OTP. N attempt(s) remaining."`;
   - `429 "OTP locked due to too many attempts. Request a new OTP."`.

   (This codebase's OTP error is an HTTP 400, the same as for the consent OTP.)

   The OTP is marked used inside the approval transaction.

5. The server renders the PDF (pdf-lib) from the snapshot and the signature image, and uploads it to storage under
   `kyc/<clientId>/…`. A render or upload failure → `503`, and nothing is written.

Then, in the same guarded transaction as today's approval:
- write `KycSubmission.approverDeclaration` (the immutable snapshot, §5.5);
- create a `KycDocument` of type **`ASM_DECLARATION`**: the **server-built** PDF, `mimeType application/pdf`,
  `fileName asm-declaration.pdf`;
- move the status → `PENDING_GIFSY`;
- add history and audit rows (`metadata.approverDeclaration: true`).

The response is unchanged: `{ message, nextStatus, submissionId }`.

**Self-approval:** a submitter is never their own approver. The live approver is always someone above the submitter
in the chain, so an SO who submits gets the next live manager (ASM, or RSM if the ASM is vacant).

### 5.5 Stored snapshot (`KycSubmission.approverDeclaration`, JSONB, written once)
```json
{ "text": "…rendered…", "textHash": "…", "template": "…raw template at signing…", "fields": { /* §6 values */ },
  "approverUserId": "…", "approverSalesUserId": "…", "approverName": "…", "approverLevelName": "…",
  "approverLevelCode": "ASM", "approverEmployeeCode": "…", "otpPhoneMasked": "******3210",
  "otpVerifiedAt": "ISO", "signedAt": "ISO", "signatureKey": "kyc/…", "pdfKey": "kyc/…", "pdfDocumentId": "…" }
```
It is written only inside the guarded status transition, so it can be written once per submission. Nothing re-renders
it later: template edits never change a signed declaration.

### 5.6 Detail `GET /v1/kyc/:id`: `submission.approverDeclaration`
- STANDARD: `null` (the column's own value, so a STANDARD detail has exactly the same keys as before).
- SS, everyone who can open the KYC:
  ```json
  { "required": true, "signed": false, "requiredAtThisStep": false,
    "signedAt": null, "approverName": null, "approverLevelName": null }
  ```
  `requiredAtThisStep` is true only for the live approver at the declaration step.
- SS, **Gifsy operators and the tenant's CLIENT_ADMIN only**: also `text`, `otpVerifiedAt`,
  `signatureViewUrl` (signed URL of the signature image) and `pdfDocumentId`. The PDF itself is in `documents[]`
  as type `ASM_DECLARATION`, with a `viewUrl`.
- Everyone else, including the approver who signed, the SO/XSR and the outlet owner: no `ASM_DECLARATION` entry in
  `documents[]` (no view token is ever minted for them) and none of the restricted keys.

The same filter applies to `GET /v1/kyc`: the list's `documents` summary drops `ASM_DECLARATION` for non-admins. Each
row's `approverDeclaration` is `{ signed, signedAt }` for a Sub-Stockist KYC and `null` otherwise; the raw snapshot
never ships in the list. The re-KYC document carry-forward never copies an `ASM_DECLARATION` to a new submission.

### 5.7 Gifsy final review
Unchanged flow. The reviewer sees the `ASM_DECLARATION` PDF in the documents and the declaration block (5.6).
As a safety net, Gifsy approval of an SS submission with no signed declaration (only reachable via the raw PATCH
status writer) is refused: `409 "This Sub-Stockist KYC has no signed ASM declaration — send it back to the manager."`.

## 6. Placeholders (rendered server-side; unknown placeholders are refused on save)

| Placeholder | Value |
|---|---|
| `{approverName}` | the live approver's user name |
| `{approverRole}` | the approver's hierarchy level **name** (e.g. "Area Sales Manager", "Regional Sales Manager") |
| `{approverEmployeeCode}` | `SalesUser.employeeCode` |
| `{outletName}` | `Outlet.name` |
| `{outletCode}` | `Outlet.outletCode` |
| `{outletAddress}` | the submitted address: the staged re-KYC address if any, else the outlet's `addressLine1, city, state, pincode` |
| `{ownerName}` | the owner name on this KYC (staged re-KYC value first) |
| `{pan}` | the PAN on this KYC (unmasked; the approver already sees it unmasked) |
| `{gstin}` | the GSTIN on this KYC, or `N/A` |
| `{submittedByName}` | the submitting rep's name |
| `{submittedAt}` | consent/routing time (`submittedAt`), IST `dd-MMM-yyyy HH:mm` |
| `{date}` | today, IST `dd-MMM-yyyy` |

Rendering is plain text. Each `{name}` is replaced (all occurrences); line breaks are kept. Missing values render as `—`.

## 7. PDF flow (SERVER-built with pdf-lib; owner decision 2026-12-23. The frontend builds NO PDF: no jsPDF step)

1. The approver opens the KYC → `GET …/approver-declaration` → shows `text` (read-only) plus a signature pad.
2. **Send OTP** → `POST …/approver-declaration/otp` → the OTP input is shown.
3. On **Approve & Sign**:
   - upload the signature PNG via `POST /v1/kyc/documents` (`documentType: SIGNATURE`) → `approverSignatureFileKey`;
   - call `first-approve` with `approverSignatureFileKey`, `declarationTextHash` and `declarationOtp`. **Nothing else.**
4. The server builds the A4 PDF from **its own snapshot**:
   - title, and the tenant/outlet details (outlet name, code, address, owner, PAN, GSTIN);
   - the **exact declaration text**;
   - the signature image;
   - approver name, role (level name) and employee code;
   - the signed time in IST;
   - "OTP verified on the approver's registered mobile ******3210 at <IST time>";
   - the SHA-256 of the text.

   It stores the PDF as the `ASM_DECLARATION` KycDocument; its key is in the snapshot (`pdfKey`, `pdfDocumentId`).
   Only Gifsy and the tenant's CLIENT_ADMIN can open it (§5.6).
5. The SO-Declaration variant's client-side jsPDF flow is unchanged and unrelated.

## 8. OTP / MSG91 configuration the owner must do

- The new DB `OtpPurpose` value `KYC_APPROVER_DECLARATION` needs no MSG91 setup.
- SMS goes out on the **global MSG91 OTP template** (`MSG91_OTP_TEMPLATE_ID`), the same DLT-approved template
  every unconfigured OTP uses today. **Nothing to configure** if that template's wording is generic ("##OTP## is your
  OTP…").
- If Bajaj wants its own wording or sender for this OTP, a per-tenant template key is needed
  (`otpTemplates.kycApproverDeclaration`: settings shape plus the console OTP-templates card). That is a small
  platform-wide settings change, **not built here** and pending the owner's choice.
- WhatsApp: not used for this OTP.
- Staging: FIXED_OTP works as for every OTP.

## 9. Decisions and known limits (reported to the owner)

- **Server-side PDF:** built with `pdf-lib`, an owner-approved runtime dependency in `api/package.json` (§7).
- **No active ASM or above:** the KYC waits at the manager stage with the loud no-approver state; the SO never signs
  (§5.1).
- **In-flight KYCs when the switch flips:** the policy is stored per submission at create (no Sub-Stockist exists on
  the portal yet, so there is no migration). Turning the switch ON affects only new creates and resubmits. Turning
  it OFF does not drop the declaration for KYCs already submitted under it.
- **TDS:** PAN is always present for these, so 194R/194C use the PAN-keyed rate. No TDS change.

## 10. Schema (all additive)

```prisma
enum OutletKycPolicy { STANDARD SUBSTOCKIST_ASM_DECLARATION }
// OtpPurpose      += KYC_APPROVER_DECLARATION   (own migration — ADD VALUE)
// KycDocumentType += ASM_DECLARATION            (own migration — ADD VALUE)
model OutletTypeClientConfig { kycPolicy OutletKycPolicy @default(STANDARD); approverDeclarationTemplate String? @db.Text }
model KycSubmission          { kycPolicy OutletKycPolicy @default(STANDARD); approverDeclaration Json? }
```
Migrations:
- `20261223100000_otp_purpose_kyc_approver_declaration`
- `20261223100100_kyc_document_type_asm_declaration`
- `20261223100200_substockist_kyc_policy`
