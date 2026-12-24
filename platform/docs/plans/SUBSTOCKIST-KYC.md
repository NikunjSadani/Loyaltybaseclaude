# Sub-Stockist KYC policy — API contract

**Status:** API on branch `feat/substockist-kyc`. It is unmerged and not on staging. The rules were reduced after a
client change on 2026-12-24.

**History:** the earlier ASM declaration was REMOVED entirely on 2026-12-24 because the client does not need it. It
had a declaration template, a signature, an approver OTP, a server PDF and a "wait for an ASM" rule. No part of it
remains in the schema or the API.

**Classification:** ⚠️ PLATFORM-WIDE additive schema (owner-approved 2026-12-23). The behaviour is
**TENANT + OUTLET-TYPE SCOPED** and off by default. Until Gifsy turns the switch on for one (client, outlet type)
pair, every tenant and outlet type behaves exactly as today. That includes LIVE Deoleo. It is meant for Bajaj
`SUB_STOCKIST`.

**Audience:** the frontend agent (screens), reviewers, and future sessions.

---

## 1. What changes, in one paragraph

When the switch is ON for an outlet's type, its KYC:
- refuses the SO-Declaration variant;
- may only be submitted by an XSR or an SO;
- requires a PAN, while the GSTIN stays optional;
- requires a GST certificate when a GSTIN is given, and a PAN card upload when it isn't.

**Approval is the tenant's normal process, unchanged:**
- XSR submits → SO → ASM → Gifsy (Bajaj `multiLevelApproval`).
- SO submits → ASM → Gifsy.
- Vacant levels are skipped by the normal live hierarchy (e.g. a vacant ASM → the RSM approves).
- No declaration, no extra OTP, no extra fields at approval. Gifsy's final review is unchanged.

## 2. The switch

| Where | `OutletTypeClientConfig` (one row per client × outlet type) |
|---|---|
| Field | `kycPolicy: 'STANDARD' \| 'SUBSTOCKIST'`. It is the Prisma enum `OutletKycPolicy`, NOT NULL, default `STANDARD`. |
| Read | `GET /v1/gifsy/clients/:slug/outlet-type-configs`: every item also carries `kycPolicy`. |
| Write | `PUT /v1/gifsy/clients/:slug/outlet-type-configs/:code` with `{ "kycPolicy": "SUBSTOCKIST" }` or `{ "kycPolicy": "STANDARD" }`. |
| Who | Reading is as today (any Gifsy operator). **Only a GIFSY_ADMIN can change `kycPolicy`.** A GIFSY_STAFF sending it gets `403 "Only a Gifsy Admin can change the KYC policy."`. |

- An unknown value gets `400 "kycPolicy must be STANDARD or SUBSTOCKIST"`.
- Every change is audit-logged as an `auditLog` row: `entityType: 'OUTLET_TYPE_CLIENT_CONFIG'`, old → new.

## 3. How the frontend knows the policy applies

1. **Before submission (new KYC / re-KYC wizard): on the outlet list the wizard already loads.**
   `GET /v1/sales/outlets` (the rep's assigned outlets — the wizard's outlet picker) carries the policy on each
   Sub-Stockist row. There is **no separate policy endpoint and no extra request** (owner 2026-12-24: no new per-outlet
   call, no new failure mode for STANDARD / live Deoleo).
   ```json
   { "id": "…", "type": "SUB_STOCKIST", …,
     "kycPolicy": "SUBSTOCKIST", "kycCanSubmit": true, "kycCannotSubmitReason": null }
   ```
   - Only rows whose outlet type is `SUBSTOCKIST` for this tenant get the three keys. **Every other row is unchanged —
     no key is added** — so a STANDARD tenant (Deoleo) gets a byte-identical payload. The wizard reads an absent
     `kycPolicy` as STANDARD (also the safe reading for an older API: the server enforces every rule at submit).
   - Server cost: ONE batched `OutletTypeClientConfig` read per list call (`where: { clientId, kycPolicy: SUBSTOCKIST }`,
     skipped for an empty list), plus one read of the caller's hierarchy level **only** when a Sub-Stockist row exists.
     Never a per-row query. A failed config read is logged and leaves the rows unchanged (never a failed list).
   - `kycCanSubmit` is `false`, with `kycCannotSubmitReason: "Only an XSR or SO can submit a Sub-Stockist KYC."`, when
     the caller is not an XSR or SO (same level-rank rule as S1).
2. **On a submission (detail `GET /v1/kyc/:id`):** `submission.kycPolicy` is the policy **stored on the submission at
   create**. It is never re-read from the config, so a later switch flip never changes an in-flight KYC.

## 4. Submission rules

These are server-enforced on create, resubmit and re-KYC, which all go through `POST /v1/kyc`.

The rules apply when the policy resolves to `SUBSTOCKIST` **at the PARTNER level** (audit F3): the outlet's own
`(clientId, outletTypeId)` config has `kycPolicy = SUBSTOCKIST`, **or any live outlet of the same partner** is of such a
type. An owner's KYC is one record whichever outlet it is filed through, so filing via a sibling retailer outlet can't
dodge the rules (the `/sales/outlets` rows apply the same partner rule, batched). The policy is resolved at create
**uncached** and stored as `KycSubmission.kycPolicy`. Every check runs before any write.

| # | Rule | Error (all `400`) |
|---|---|---|
| S1 | Submitter must be an **XSR or SO**. The check uses the caller's own live `SalesUser` hierarchy level code: it must have rank 1 or 2 on the canonical ladder `XSR=1, SO=2, ASM=3, RSM=4, ZNM=5, NSM=6` (`levelRank()` in `kyc-live-approver.ts`); a tenant-specific code that isn't on the ladder (e.g. `ISR`) falls back to the level's numeric position `SalesHierarchyLevel.level` 1 or 2 (audit F6). Refused: ASM and above, CLIENT_ADMIN, Gifsy, outlet-owner self-enrolment, non-sales callers. It runs **before** Bajaj's existing manager gate. | `"Only an XSR or SO can submit a Sub-Stockist KYC."` |
| S2 | `kycVariant: 'SO_DECLARATION'` is refused. | `"The SO Declaration flow is not available for Sub-Stockist KYC."` |
| S3 | PAN is required whenever it is editable this submission: always on first submit; on a field-flagged re-KYC, when PAN is flagged **or when the PAN on file is EMPTY / INVALID** (audit F4 — it is then opened like a nothing-on-file text field, reported in `existingKyc.onFileTextIssues.panNumber`, and demanded). A valid locked PAN is never demanded, so the re-KYC cannot deadlock. | `"PAN is required for a Sub-Stockist KYC."` |
| S4 | PAN format `^[A-Z]{5}[0-9]{4}[A-Z]$` after trim and upper-casing. This is the same `PAN_REGEX` as standard KYC. | `"PAN must be 5 letters, 4 digits and 1 letter (e.g. ABCDE1234F)."` |
| S5 | GSTIN is optional. When one is given: it must pass the DTO's 15-character GSTIN format check (unchanged), and the PAN must equal characters 3–12 of the GSTIN. | `"gstNumber must be a valid 15-character GSTIN"` / `"PAN must match the PAN inside the GSTIN (ABCDE1234F)."` |
| S6 | The tenant's "GSTIN compulsory" setting (`kycGstinRequired`) is **not applied**. | — |
| S7 | GSTIN given → a **GST certificate** must be on the submission. It can be uploaded now, or carried over from the group or, on a re-KYC, from the prior KYC — **except** when the GSTIN is flagged and CHANGED: then only a NEW upload counts (the prior file, carried or re-sent, does not) (audit F2). The PAN card upload is optional. | `"GST certificate upload is required when a GSTIN is entered."` |
| S8 | No GSTIN → a **PAN card** must be on the submission, uploaded now or carried over from the prior KYC on a re-KYC — **except** when the PAN is flagged (or opened) and CHANGED: then only a NEW upload counts (audit F2). |
| S9 | A GST certificate / PAN card entry must carry a **real file**: a storage key under `kyc/<clientId>/` or a real `data:` URL. A type-only or junk entry is refused (audit F1). | `"The PAN card upload has no file — upload it again."` (or GST certificate) | `"PAN card upload is required when there is no GSTIN."` |

**Re-KYC: the PAN card slot (S8, `common/rekyc-fields.ts substockistPanCardOpen`).** No re-KYC flag governs the PAN
card. A field-flagged Sub-Stockist re-KYC therefore **opens** the PAN card slot whenever the document rule could
need it:
- the GSTIN, the PAN or the GST certificate is flagged; or
- no PAN card is on file.

When the slot is open, the rep may upload a new PAN card. If they send none, the prior PAN card is carried forward.

**Re-KYC: the GST certificate slot (S7, audit F2).** A flagged GSTIN also **opens** the GST certificate upload (a
changed GSTIN needs its own certificate). When the GSTIN is unchanged and nothing is sent, the prior certificate is
carried forward as before.

**Re-KYC: clearing the GSTIN (audit round 2, F1).** When the GSTIN is editable (flagged, or a blanket re-KYC) and the
rep blanks a GSTIN that is on file, the proposal stages an explicit `gstNumber: null`. Approval applies it (the
partner's GSTIN becomes null), and the reviewer pages show the GSTIN as "Will be removed on approval" (driven by
`submission.kycPolicy`). The old GST certificate is never carried onto a GSTIN-less submission. On every tenant the
clear also stages `gstRegistrationType: UNREGISTERED` unless a group GSTIN governs. The Gifsy classification panel
shows the staged value, so the partner never ends up Regular with no GSTIN and approval is not blocked by it.

**Re-KYC: opened PAN changed with no GSTIN (audit round 2, F5).** If the PAN was opened because it is empty / invalid on
file, and the rep's PAN differs from the stored one with no GSTIN, the PAN card slot opens (server allowed set and
wizard), so the rep can upload the card for the new PAN.

**One keep rule (audit round 2, F2/F3).** S7/S8 and the carry-forward share one predicate (`ssKeepPriorDoc`): a PAN
card / GST certificate in an open slot is carried only when no new one is accepted, the number is unchanged, and (GST
certificate) the certificate itself is not flagged. A flagged certificate with no new upload is refused. The real-file
check (S9) judges only entries that will be stored: a locked-slot entry is ignored, and the on-file document re-sent
under a legacy `kyc/<submissionId>/…` key is carried, not refused.

**Opened PAN (audit round 2, F4).** The wizard declares an opened PAN in `reKycOpenedFields`. If a valid PAN is on file
by submit time, the server refuses with `"PAN is already on file for this outlet and can't be changed in this re-KYC —
go back to the KYC list, reopen the outlet and submit again."`.

**Registration-document tenants (`kycGovRegistrationDoc` ON) — owner decision 2026-12-24.** "No GSTIN → PAN card
only" wins here too. With no GSTIN on the submission (first KYC or re-KYC), no registration document is demanded and
the PAN card is (S8). A registration document the rep does provide is still validated. A re-KYC that clears the GSTIN
stages the clear plus `gstRegistrationType: UNREGISTERED` (unless a group GSTIN governs), the same staging as the
non-GST document rule. STANDARD outlets on these tenants keep the stricter rule.

**Review fixes (2026-12-24).** Each is gated on the Sub-Stockist policy. STANDARD outlets, Deoleo included, are unchanged.

- **F1: a non-GST registration document on file is kept.** On a registration-document tenant, a re-KYC with no GSTIN
  and no new registration document carries the one already on file (FSSAI, Shop & Establishment, Trade Licence,
  Others), with its number and name. It is copied the same way as a locked carry. A new upload replaces it. If the
  wizard re-sends the on-file type and number without a file, that is not treated as a new value, so it is carried and
  not refused. A different number typed without a file is refused with the upload message. An old GST certificate is
  never carried onto a submission with no GSTIN.
- **F2: one "no GSTIN" rule.** The wizard's "no GSTIN" is exactly the server's: the effective GSTIN is blank. A locked
  GST number counts as the stored one, even when a non-GST document is picked. An editable one counts as what the
  wizard sends, which is blank when a non-GST document is picked. One helper pair drives this
  (`substockistEffectiveGstin` / `substockistNoGstin` in `platform/src/lib/substockist-kyc.ts`). It sets the
  optional registration document, the PAN card slot and the S7/S8 document rule.
- **F3: the group GSTIN source can't be cleared.** A GSTIN clear is refused when this partner is its group's GSTIN
  source (the shared `resolveGroupGstin` rule) for other linked outlets, unless another member keeps the same GSTIN.
  The refusal reads `"This GST number is shared by N linked outlets in the same group — it can't be removed here. Ask
  Gifsy to ungroup them first."` This applies on every tenant.
- **F4: blanket re-KYC.** A legacy-key PAN card or GST certificate pre-filled by the wizard is recognised against the
  on-file submission, and the prior row is copied. Before this fix it was refused as "has no file".
- **F5: Unregistered is explicit.** When a Sub-Stockist KYC removes the GSTIN (staged `gstNumber: null` +
  `UNREGISTERED`), the Gifsy panel locks the GST Registration Type to Unregistered, with the note "Set to Unregistered
  because the GST number is being removed." `POST /v1/kyc/:id/gst-details` with any other type for that submission
  is refused: `"GST Registration Type is set to Unregistered because the GST number is being removed in this KYC — it
  cannot be changed to Regular or Composition."` The policy is read only when that staging is present.

STANDARD re-KYC is unchanged.

**Unchanged from today:** bank/UPI and the cancelled cheque, photos, address, owner signature, owner consent OTP,
geo-fence, location gate, group/uniqueness rules (plus the F3 group-GSTIN-source refusal above), the re-KYC locks, the GIFSY-reject fast-track and the
registration-document flow for a submission WITH a GSTIN (`kycGovRegistrationDoc`).

**Document upload is unchanged:** `POST /v1/kyc/documents` → `{ fileKey }`, then the key goes in `documents[]` on
create. The two types are `PAN_CARD` and `GST_CERTIFICATE`. The wizard shows the PAN card as required when the GSTIN
is empty, and the GST certificate as required when the GSTIN is filled.

**Verification grid (Gifsy):** unchanged; all 7 fields are required. The reviewer reads `GST_DOCUMENT` as "GST
certificate, or the PAN card when there is no GSTIN".

## 5. Approval

The approval is the tenant's normal approval chain and endpoints (`POST /v1/kyc/:id/first-approve`, Gifsy review).
They are unchanged: no new request fields, no new endpoints, no new statuses.

## 6. Decisions and known limits

- **In-flight KYCs when the switch flips:** the policy is stored per submission at create. No Sub-Stockist exists on
  the portal yet, so nothing needs migrating. The rules apply to new creates and resubmits only.
- **TDS:** PAN is always present for these KYCs, so 194R/194C use the PAN-keyed rate. No TDS change.

## 7. Schema (all additive)

```prisma
enum OutletKycPolicy { STANDARD SUBSTOCKIST }
model OutletTypeClientConfig { kycPolicy OutletKycPolicy @default(STANDARD) }
model KycSubmission          { kycPolicy OutletKycPolicy @default(STANDARD) }
```
Migration: `20261223100200_substockist_kyc_policy`. It creates the enum and adds the two columns. Nothing is seeded.
