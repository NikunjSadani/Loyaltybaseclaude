# Programme Terms & Conditions (per tenant)

Owner request 2026-12-14. Branch `feat/program-terms-link`. Shared code, **tenant-scoped in effect**: a tenant with
no uploaded document behaves exactly as before, except that the dead "Terms and Conditions of the Programme" button
on the sales KYC consent is now plain text and the dead `#` "Terms & Conditions" item on the partner profile is
hidden.

## What it does

- A Gifsy admin uploads the client's programme T&C as a **PDF** (≤ 10 MB) with a **version label** (e.g. `V2`) in
  **Gifsy console → Clients → <client> → "Programme Terms & Conditions"** (deep link `#program-terms`). The newest
  upload is the current document. Older versions are kept (listed under "Earlier versions", each with View).
- **Sales KYC** (`/sales/kyc/new`, also used for re-KYC): "I agree to the **Terms and Conditions of the
  Programme**" — the phrase is a link that opens the PDF in a new tab. Tapping the link never ticks/unticks the
  checkbox. No document → plain text.
- **Partner profile**: "Terms & Conditions" opens the PDF in a new tab; hidden when the tenant has no document.
- **Consent evidence**: when the outlet owner's consent OTP is verified (`POST /v1/kyc/consent`), the
  `ConsentRecord` (type `KYC_TERMS`) records `version` = the current version label and `consentText` =
  `Programme Terms & Conditions <label> (<file name>; document <id>; sha256 <hash>)` — the exact document live at
  consent time. No document → unchanged (`KYC Terms & Conditions v<KYC_TERMS_VERSION>`).

## Storage

Table `program_terms_documents` (model `ProgramTermsDocument`, migration
`20261214100000_program_terms_documents`, additive only): `clientId`, `versionLabel` (unique per tenant), `fileKey`
(`program-terms/<slug>/YYYY-MM/<uuid>-<name>.pdf` in the uploads bucket), `originalName`, `sizeBytes`, `sha256`,
`uploadedById`, `uploadedAt`. Append-only; current = newest `uploadedAt`. Each upload writes an `AuditLog`
(`entityType` `ProgramTermsDocument`) in the same transaction. There is no delete/withdraw: to fix a wrong file,
upload a corrected version with a new label.

## API (`api/src/program-terms/`)

| Route | Who | What |
|---|---|---|
| `GET /v1/gifsy/clients/:slug/program-terms` | GIFSY_ADMIN (tenancy:read) | `{ current, history }` |
| `POST /v1/gifsy/clients/:slug/program-terms` | GIFSY_ADMIN (tenancy:write) | multipart `file` + `versionLabel`. PDF checked by magic bytes; 400 non-PDF / empty / too big / bad label; 409 duplicate label |
| `GET /v1/gifsy/clients/:slug/program-terms/:id/file` | GIFSY_ADMIN (tenancy:read) | any stored version of the PATH tenant, inline |
| `GET /v1/program-terms` | any signed-in tenant user | `{ terms: { versionLabel, uploadedAt, url } \| null }` for the caller's OWN tenant (JWT) |
| `GET /v1/program-terms/file` | any signed-in tenant user | current PDF of the caller's OWN tenant, `application/pdf`, `inline`, `Cache-Control: private, no-store`, `nosniff`; 404 when none |

Not public: the link is a same-origin `/api/...` URL authenticated by the session cookie. GIFSY_STAFF cannot manage
it (owner-only, like Help & videos).

**Session freshness:** the edge proxy 401s a top-level `/api/*` navigation once the ~60 min access cookie has lapsed
(it only refreshes XHRs and page loads). `useProgramTerms()` (`platform/src/lib/program-terms.ts`) therefore re-reads
`/api/program-terms` every 10 min while the tab is visible, which keeps the cookie fresh on a long KYC form.

## After deploy — uploading a tenant's PDF

1. Sign in to the Gifsy console as a **Gifsy Admin** (owner role, un-assumed).
2. Clients → open the client (e.g. Deoleo) → expand **Programme Terms & Conditions**.
3. Version label: e.g. `V1` (or the label printed on the document) · choose the PDF · **Upload**.
4. Check "Current: <label>" appears and **View** opens the PDF.
5. On the tenant site: sales KYC consent step shows the link; partner Profile shows "Terms & Conditions".
