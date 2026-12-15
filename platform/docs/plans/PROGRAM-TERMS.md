# Programme Terms & Conditions (per tenant)

Owner request 2026-12-14 (audit rounds 1 + 2 applied 2026-12-15). Branch `feat/program-terms-link`. Shared code,
**tenant-scoped in effect**: a tenant with NO uploaded document (Deoleo before its upload, Bajaj) renders EXACTLY as
before — the KYC consent row keeps its (inert) "Terms and Conditions of the Programme" button and the partner profile
keeps its `#` "Terms & Conditions" row. Only tenants WITH a document change.

## What it does

- A Gifsy admin uploads the client's programme T&C as a **PDF** (≤ 10 MB) with a **version label** (e.g. `V2`,
  unique per client ignoring case) in **Gifsy console → Clients → <client> → "Programme Terms & Conditions"** (deep
  link `#program-terms`). Upload asks for confirmation ("goes live immediately for all users of <client>; every new
  KYC consent records this version"). The newest upload is current; older versions stay listed with View.
- **Sales KYC** (`/sales/kyc/new`, also re-KYC), tenant WITH a document: the checkbox label text is unchanged (no
  interactive element inside `role="checkbox"`), and a separate **"Read the Terms & Conditions <label> (PDF)"** button
  sits right below it.
- **Partner profile**, tenant WITH a document: the "Terms & Conditions" row becomes a button that opens the PDF.
- **Opening the PDF:** on tap the page opens a blank tab synchronously (no popup blocker), calls
  `POST /api/program-terms/view-url` through the normal API client (which silently refreshes an expired session),
  and points the tab at the returned **signed, 15-minute** URL `/api/help/media?token=…` — the existing public
  tokenized Help-media route (already exempt from the edge session gate; **no proxy change**). The signed URL needs no
  cookie, so it also opens in Safari from an iOS home-screen app. No tab handle → an "Open the PDF" link with the signed
  URL is shown; any failure closes the blank tab and shows "Could not open the Terms & Conditions…" — never raw JSON.
  That fallback link (KYC page + partner profile) is dropped as soon as the offered document id changes and ~14 min
  after minting (also checked when the tab becomes visible again), so it can never open an old version or a dead
  URL — the rep taps Read again for a fresh one.
- **Version changes mid-KYC:** whenever the offered document id changes (a re-read finds a newer upload, or the
  server refuses with 409) AND the rep had agreed (box ticked, or a change notice is already showing), the consent box
  is UNTICKED and the page says "The programme terms were updated to <label> — please open and agree again". A rep who
  never ticked just sees the new link — no notice. On the OTP screen the same notice appears with the Read button and
  an agree checkbox, and **Verify stays disabled until the owner agrees again** — so the same OTP can't pass on the
  old agreement. The same applies when the first document appears (first read, or the page was open before any
  document existed) after the rep already ticked the box ("The programme terms <label> are now available — please
  open and agree again"); unticked → no notice; with no document nothing changes. A FAILED re-read keeps the last
  known document (never hides the link on a weak signal).
- **Upload refusal copy:** any non-PDF is refused (client + server) with "Only PDF files are accepted — please upload
  the terms as a PDF."
- **Consent evidence:** the KYC page sends `programTermsId` (the document it offered; omitted when none) with
  `POST /v1/kyc/consent`. Before the OTP is looked up/claimed, the server reads the tenant's current document; if it
  differs from what the page offered (incl. a document exists but none was offered, or a newer one was uploaded) it
  answers **409 "The programme terms were updated — please reopen the terms, then verify again."** and the OTP is
  NOT consumed (the page re-reads the terms; the rep reopens them and verifies the same code). On a match the
  `ConsentRecord` (type `KYC_TERMS`) records `version` = the label and `consentText` =
  `Programme Terms & Conditions <label> offered at consent (<file name>; document <id>; sha256 <hash>)`. "Offered" is
  deliberate: the server can prove which document was current and offered on the consent page, not that the owner
  opened or read it. No document + nothing shown →
  unchanged (`KYC Terms & Conditions v<KYC_TERMS_VERSION>`).
- The pages re-read `/api/program-terms` on mount and whenever the tab becomes visible (no polling).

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
| `POST /v1/program-terms/view-url` | any signed-in tenant user | `{ url, id, versionLabel, expiresInSec }` — signed URL (JWT `typ: programterms`, `sub` = document id, `c` = tenant, 15 min) for the caller's OWN tenant's current document; 404 when none |
| `GET /v1/help/media?token=<programterms>` | public, token-authorised | HelpMediaService re-reads the document by id AND tenant from the token; streams `application/pdf`, `inline; filename="<Client> Terms <label>.pdf"` (help media itself stays plain `inline`), `Cache-Control: private, no-store`, `nosniff`, Range supported; any failure → bare 404; same per-token limiter as help media |

GIFSY_STAFF cannot manage it (owner-only, like Help & videos). Upload failures: a failed save deletes the stored file
again; if that clean-up also fails, the error response says so (with the object key) — not log-only.
Known gap: the DB unique index on (clientId, versionLabel) is case-sensitive; case-insensitive uniqueness is enforced
by the service (and the console), so only two admins racing "V2"/"v2" at the same instant could slip past.

## Deploy order (important)

1. Ship the code first (all tenants stay exactly as before — no document exists yet).
2. Only AFTER the deploy is live, upload the first document for a tenant.
3. Reps who had the KYC page open from before the deploy must **reload** it: an old page never sends
   `programTermsId`, so once a document exists its consent verify is refused with "The programme terms were
   updated…" (the OTP is not used up — reloading and agreeing again fixes it).

## After deploy — uploading a tenant's PDF

1. Sign in to the Gifsy console as a **Gifsy Admin** (owner role, un-assumed).
2. Clients → open the client (e.g. Deoleo) → expand **Programme Terms & Conditions**.
3. Version label: e.g. `V1` (or the label printed on the document) · choose the PDF · **Upload**.
4. Check "Current: <label>" appears and **View** opens the PDF.
5. On the tenant site: sales KYC consent step shows the link; partner Profile shows "Terms & Conditions".
