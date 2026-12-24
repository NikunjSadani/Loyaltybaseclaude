# Scratch-Card Module — Technical Design (P0.2)

> Companion to `SCRATCH-CARD-MODULE-PLAN.md` (the living plan; its §2 "Decided" table is binding and wins over this
> doc on any conflict). Status: **DRAFT v3, 2026-11-30.** v2 = the owner's answers to OQ-1…OQ-11. **v3 = the
> owner's answers to OQ-12…OQ-14 plus the independent design review (2 blockers, 9 majors, minors) and the owner's
> decisions on it (plan §2 rows from OQ-12 onward: M2a, M2b, B1 ⚠️, M4, M5, M7, M9, D1′ scope, mixed-clients menu,
> shared flags, digest, module switch-off).** Every review finding was re-checked against the code before being
> designed in (file:line references below). Answered questions are listed in §11.1 "Resolved". Nothing here is built.
> Reference app being ported: `C:\Users\nikun\vibrant-fire-canvas\docs\` (FLOWS, ARCHITECTURE, KNOWN-ISSUES — every
> KNOWN-ISSUES item is closed by construction below; IDs like S4/D6 refer to that file).
> Hours = agent wall-clock, as in the plan.

Classification legend: **T** = tenant-scoped (new `scratch_*` tables / new `api/src/scratch` module / new
`platform/src/app/scratch` + `/sc` routes, inert unless the tenant flag is on). **⚠️P** = platform-wide (shared
code/schema/default behaviour). Every ⚠️P item below is one of the owner-approved items — **D25-1/2/3** (portal +
landing + menu hiding incl. the shared flag/type additions; public route + session-guard exclusion; OTP purpose)
and **B1 ⚠️** (the "TDS method pending" state in the shared off-portal register / 194R code, §6A). Anything else
that would be ⚠️P is parked under §11 Open questions instead of being designed in.

---

## 1. Scope

### Phase 1a — pilot core (plan F1, F3, F4, W1–W7, Q1–Q6)
- Tenant: client ID **`pladisindia`** (OQ-1); prod host `pladisindia.gifsy.in`, staging `uat-pladisindia.gifsy.in`.
- Setup by **GIFSY_ADMIN only** (D8, OQ-4): campaign (dates, on/off switch, per-campaign outlet-ID format — OQ-8,
  card-number prefix — OQ-11, OTP template — required), clubs with case bands and per-club cap ≤ 6 (D16),
  message templates + gradient in campaign settings (D20, D23), outlet list upload modelled on the Scheme roster
  (D4–D7).
- **Card creation (M7):** per club, Gifsy enters **denomination + number of cards** (form, or bulk Excel upload of
  rows `club, denomination, count`). The prize pool **is** the created cards — no separate percentage or budget,
  so pool and stock can't differ. The zone-balancing target mix is derived from those counts. Unique card numbers
  (D3, OQ-11). Club identity is locked once it has cards; bands/caps are edited in place.
- Allocate / retrieve down the existing 6-rung hierarchy (XSR…NSM; VSR = XSR) with downline scoping. Retrieval
  lands with the retrieving manager and **walks back the card's original allocation path** (OQ-2′ + OQ-13), so
  counts stay right after hierarchy changes. Cards held by a **removed (soft-deleted) rep** can be retrieved by any
  manager above them and by Gifsy/HO (M3). Allocation and retrieval are **blocked after switch-off/end** (OQ-14; head office + Gifsy only after the end — 2026-12-24).
- Redeem (every hierarchy level **holding allocated cards**, D10 + OQ-3 — no redemption straight from the central
  pool): outlet ID → outlet-mobile OTP (new purpose `SCRATCH_OUTLET`, D21′; **if the outlet list has a mobile for
  the outlet, the OTP mobile must equal it** — M4) → cumulative cases → club + card count → server-side rules →
  all-or-nothing claim → **value drawn on the server now** (D1′, D2′) → link sent by WhatsApp **and** SMS (D19) as
  **plain text in the message body** (M2b), from **Gifsy's global sender** (M2a) → resend (issues a new link; the
  old one stops working, OQ-7).
- Outlet microsite (public, no login): link valid until campaign end / switch-off (D14, D15) **or the tenant's
  scratch module being switched off** (owner), UPI by QR scan or typed, one UPI per outlet per campaign, T&C,
  6-card grid with N scratchable (D16), canvas scratch-off, confetti, congratulations, "amount" WhatsApp.
- Staff screens: dashboard, allocate/retrieve, redeem + transactions list. **SALES roles never see an unrevealed
  amount** on any screen (D1′ scope).
- `/scratch` portal + post-login landing + menu hiding for **scratch-only** tenants (D22′, D25-1), driven by a
  scratch-owned landing endpoint that every staff role (incl. MIS) can read, failing **closed** (M1). **No
  "Scratch cards" menu entry for mixed (loyalty + scratch) clients now** — Phase 2. Public outlet routes through
  the edge proxy + session-guard exclusion (D25-2), with `Referrer-Policy: no-referrer` on `/sc/*` (M5).

### Phase 1b — before first payout (plan B1–B7)
- HO approval per card by CLIENT_ADMIN (D9, D11), any time after link-share (D11b), remarks, Excel download + bulk
  upload with every skipped row reported. Rejected cards stay used (D12). HO checks each outlet against the client's
  own sales system before approving (fraud-gap acceptance); "not in list" outlets are flagged on every approval row
  and in the export. Approvals and payouts **continue after switch-off / end date** (OQ-9).
- Payments: **export = a POST that creates a numbered `ScratchPayoutExport`** (re-download by id; never re-stamps);
  only cards with payout status **NONE or FAILED**, **approved + UPI present** (pay-gate) are eligible, claimed by a
  conditional update; full state machine NONE → EXPORTED → PAID / FAILED → re-export (B2, §5.2a). UTR/status import
  matches any export the card was in and flags a card present in two unreconciled exports. "Credited" WhatsApp once
  per redemption with the paid total (OQ-6, M9). Failures visible.
- **UPI correction by a Gifsy admin** (M5): required reason, full audit, blocked while any of that outlet's cards
  sits in an export being processed (`EXPORTED`).
- Redemption-history report (one row per card, team-scoped); unclaimed-link filtered download + per-row resend.
  **Excel downloads for SALES only at the ZNM level** (amounts masked until revealed; reps have none — D1′ scope).
  MIS_USER gets **read-only** reports/exports (OQ-10).
- 194R **recording** of every **paid** prize (D17′, OQ-5/OQ-5b) into the existing off-portal payments register with
  the real register columns, PAN resolved like the register's own upload, and **TDS method = "pending"** instead of
  the register's automatic GROSS_UP until Phase 2 (B1 ⚠️, §6A). Reversals use the register's existing void.

### Non-goals (Phase 2 — do not build now)
Global server guard for scratch-only tenants (D22′) · applying the client's TDS method (deduct/gross-up) to the
"pending" rows (D17′) · "Scratch cards" menu entry for mixed clients (owner, before the Feb client) · ZTMSE level ·
self-service admin console / client-admin setup · charts, redeemed-rate, login-history reports · card distribution
tree view · fraud flags + review queue · automatic unclaimed reminders · WhatsApp delivery tracking beyond the
existing receipt hook · UPI payout via API · outlet status page · regional languages (templates go as `en`) ·
maker-checker · migration of old-app data · per-mobile cap beyond D13 · budget alerts (not wanted) · redemption
straight from the central pool (not wanted, OQ-3) · a GIFSY_STAFF scratch permission (not wanted, OQ-4) · a
token-keyed shared throttler (⚠️P, not approved).

---

## 2. Data model

All new tables are **T**: they carry `clientId` (bare tenant slug, no FK — the repo convention, e.g.
`ClientDomain`, `OffPortalPayee`), every query filters by it, and nothing reads them unless the tenant's
`features.scratchCards` flag is on (staff **and** public endpoints — owner: module switched off ⇒ links stop).
Money = `BigInt` paise (helpers `api/src/common/money.ts`: `rupeesToPaise`, `toPaiseBigInt`, `formatINR`). Cases =
`Decimal(10,2)` (old app uses fractional cases, e.g. 14.9). New block appended to `api/prisma/schema.prisma` under a
`// MODULE: SCRATCH CARDS` banner; migrations: `…_otp_purpose_scratch` (enum value alone), `…_scratch_cards`
(tables), `…_off_portal_tds_method_pending` (B1 ⚠️, §2.1).

### 2.1 Changes to existing schema

| Change | Class | Notes |
|---|---|---|
| `enum OtpPurpose { … SCRATCH_OUTLET }` | ⚠️P (D21′/D25-3) | Isolated migration `ALTER TYPE "OtpPurpose" ADD VALUE IF NOT EXISTS 'SCRATCH_OUTLET';` alone in its file (same pattern as `SCHEME_ENROLL_CONSENT`). F1 greps every `OtpPurpose` consumer and confirms no exhaustive switch. The Daily Ops Digest's "pre-login OTP" figure will include scratch outlet OTPs — **accepted by the owner, no digest change**. |
| `OffPortalPayment.tdsMethodology` **nullable** (`TdsMethodology?`); `NULL` = **"TDS method pending"** | **⚠️P (B1, owner-approved)** | Migration: `ALTER TABLE off_portal_payments ALTER COLUMN tds_methodology DROP NOT NULL;` + `CHECK off_portal_payments_method_pending_scope (tds_methodology IS NOT NULL OR (tds_section = 'SEC_194R' AND payout_stream = 'INCENTIVE' AND payment_mode = 'CASH'))`. No data change: every existing row keeps its value, and the register's own upload path still always writes a non-null value (`off-portal-payments.service.ts:452-453` untouched) ⇒ **Deoleo/Bajaj rows byte-identical**. Consumers to adapt are listed in §6A.4. Chosen over a new boolean column because a boolean would force a fake non-null method onto pending rows. |
| Back-relation fields on `SalesUser`, `User` (`scratchCardsHeld`, `scratchRedemptions`, …) | T | Prisma-only virtual fields required by the new FKs; **no column/DDL change** on those tables. `ScratchOutlet` links to `Outlet`/`ChannelPartner` by plain id (no FK), so those models get no new fields. |
| `AuditLog` | none | Reuse CREATE/UPDATE/APPROVE/REJECT/EXPORT/IMPORT; `entityType` = `Scratch*`. |
| `Client.features` JSON keys `scratchCards`, `scratchOnly` | T data; FE type additions ⚠️P **covered by D25-1** (owner) | JSON blob, no migration. Absent ⇒ false ⇒ Deoleo/Bajaj unchanged. |
| `OffPortalPayee` / `OffPortalPaymentUpload` | none | Written by the scratch recorder with their existing columns only (§6A). |

### 2.2 New enums

```prisma
enum ScratchCardStatus       { IN_POOL  HELD  ISSUED }          // ISSUED = redeemed to an outlet (old "blocked")
enum ScratchApprovalStatus   { PENDING  APPROVED  REJECTED }    // per card (D11); null until ISSUED
enum ScratchPayoutStatus     { NONE  EXPORTED  PAID  FAILED }   // state machine §5.2a
enum ScratchOutletProgress   { LINK_SENT  OPENED  UPI_CAPTURED  SCRATCHING  SCRATCHED }  // outlet side ONLY (D11b)
enum ScratchMoveKind         { ALLOCATE  RETRIEVE }             // RETRIEVE hops are subtracted in balances (§4.6)
enum ScratchMessageKind      { LINK  LINK_RESEND  AMOUNT_REVEALED  APPROVED  CREDITED  OTP  TEST }
enum ScratchMessageChannel   { WHATSAPP  SMS }
enum ScratchMessageStatus    { QUEUED  SENT  FAILED  NOT_CONFIGURED  INVALID_RECIPIENT }  // QUEUED = outbox (§6)
enum ScratchOutletNameSource { UPLOAD  REP  NONE }
enum ScratchUpiCaptureMethod { QR  MANUAL  GIFSY_CORRECTION }
enum ScratchStockSource      { FORM  EXCEL }
```

### 2.3 New models (every model has `id String @id @default(cuid())`, `createdAt`, `updatedAt` unless noted)

**ScratchCampaign** — one campaign of one tenant.
| Field | Type | Notes |
|---|---|---|
| clientId | String | tenant slug |
| code | String | short human code, `@@unique([clientId, code])` |
| name | String | |
| startsAt / endsAt | DateTime | IST-aware (`common/ist-date.ts`); endsAt = 23:59:59.999 IST of the end day |
| redemptionOn | Boolean @default(false) | the switch (old `appconfig/redeemption.status`) |
| outletIdPattern | String? | outlet-ID format **set per campaign by Gifsy** (OQ-8): optional regex (stored without anchors; applied as `^(?:…)$`). Validated at save: compiles, ≤ 100 chars, no back-references, matches every sample ID entered on the form. Preset `\d{5,10}` (old app) |
| outletIdMinLen / outletIdMaxLen | Int? | optional length bounds (1…40) checked **before** the regex. Checked on both entry paths: rep redemption (§4.3 step 5) and outlet upload |
| cardPrefix | String | card-number prefix (OQ-11), `^[A-Z]{2,4}$`, default from the client (e.g. `PL`); immutable once cards exist |
| settings | Json | `ScratchCampaignSettings` (typed + validated DTO): `{ gradient:{from,to}, productLabel, termsUrl, payoutPromiseText, otp:{ msg91TemplateId }, whatsapp:{ link, linkResend, amountRevealed, approved, credited : { templateName, bodyVars: string[] } }, sms:{ link:{ dltTemplateId, registeredUrlPrefix, vars: Record<string,string> } } }` — D20, D23. **No `languageCode`** (M2: `sendTrackedWhatsappTemplate` does not pass one, so `Msg91Service.sendWhatsappTemplate` sends `'en'` — `msg91.service.ts:210`; every template must be registered in English `en`). **No URL button** (M2b): `link`/`linkResend` carry the link as a body variable. `otp.msg91TemplateId` **required** (the platform default OTP template is the login wording). `registeredUrlPrefix` = the link prefix registered on DLT for this environment (prod `https://pladisindia.gifsy.in/sc/`, staging `https://uat-pladisindia.gifsy.in/sc/` — OQ-12) |
| createdById | String | User id |
`@@index([clientId, endsAt])`. (v2's `configLockedAt` is gone — locking is per club, see below.)

**ScratchClub** — tier ("club") of a campaign.
| Field | Type | Notes |
|---|---|---|
| clientId, campaignId | String | FK campaign Cascade |
| name | String | `@@unique([campaignId, name])` |
| sortOrder | Int | `@@unique([campaignId, sortOrder])`; ascending cases |
| minCases | Decimal(10,2) | club = highest club with `minCases ≤ cases`; upper bound = next club's minCases (half-open — **no gaps**, fixes old 14.9–15 gap) |
| capPerOutlet | Int | max cards per outlet **and** per mobile (D13). DB `CHECK (cap_per_outlet BETWEEN 1 AND 6)` (D16) |
| hasCards | Boolean @default(false) | set by the first card creation. **Once true (M7): name, sortOrder and minCases are locked and the club can't be deleted**; bands and cap are edited **in place** (no full replace). Editing a cap below an outlet's `cardsIssued` is allowed (that outlet just earns nothing more) and the save response lists those outlets |

**ScratchBand** — cases → cumulative card entitlement within a club.
| clubId (FK Cascade) · minCases Decimal(10,2) · cards Int | `@@unique([clubId, minCases])`. Validation on every save: first band minCases = club minCases, bands strictly ascending, `cards` non-decreasing, `1 ≤ cards ≤ capPerOutlet`. Edited by per-band add / change / remove (in place); every change is audited with old/new values. |

**ScratchDenomination** — per club, per amount: the count of cards **created** at this value (M7: the pool IS the cards).
| Field | Type | Notes |
|---|---|---|
| clientId, campaignId, clubId | String | FK club Cascade |
| amountPaise | BigInt | `CHECK > 0`, whole rupees enforced in DTO |
| totalCount | Int | number of cards created at this value — **written only by card creation / batch cancel**, never typed separately |
| drawnCount | Int @default(0) | `CHECK (drawn_count BETWEEN 0 AND total_count)` |
`@@unique([clubId, amountPaise])`. Invariant **by construction**: Σ totalCount(club) = cards in the club (one
endpoint creates both in one transaction; schema-guard + integration test assert it). Target share for zone
balancing `p[a] = totalCount[a] / Σ totalCount` — a later top-up re-weights the target from that point on (§3.1).

**ScratchZoneDraw** — running per-zone tally the draw balances against.
| campaignId · clubId · zoneKey String · amountPaise BigInt · count Int | `@@unique([clubId, zoneKey, amountPaise])`, no `updatedAt`. Written only inside the redemption transaction under the club pool lock. |

**ScratchStockBatch** — one "Create cards" action (form or Excel).
| clientId · campaignId · source ScratchStockSource · fileName? · fileSha256? · lines Json (`[{clubId, amountPaise, count}]`) · cardCount Int · totalPaise BigInt · createdById · cancelledAt? · cancelledById? · cancelReason? | Excel upload = preview → confirm (`previewId` stale-tab pattern); rows `club, denomination (₹), count`; every rejected row listed with its reason (unknown club, non-whole rupees, count ≤ 0 or > 50,000, duplicate club+denomination in file). Confirm creates all lines or nothing. **Cancel** (Gifsy, reason required) only while **every** card of the batch is still `IN_POOL`: deletes those cards and decrements `totalCount` in one transaction (guards against a typo like 10,000 for 1,000). `@@unique([campaignId, fileSha256])` partial (not null) — the same file can't be applied twice. |

**ScratchCard** — one numbered card (D3). Value is **not** set at creation (D1′).
| Field | Type | Notes |
|---|---|---|
| clientId, campaignId, clubId, stockBatchId | String | FKs (club, batch) Restrict |
| cardNumber | String | **`<cardPrefix>-` + 8 random characters** (OQ-11), e.g. `PL-7K3M9Q2X`. Alphabet = 31 chars `23456789ABCDEFGHJKMNPQRSTUVWXYZ`, each by `crypto.randomInt(31)`. `@@unique([clientId, cardNumber])`; `createMany({skipDuplicates})` then regenerate + re-insert the shortfall until the count is exact (max 5 rounds, else 500 with the count — never a short batch; fixes D15) |
| status | ScratchCardStatus | |
| holderSalesUserId | String? | FK SalesUser Restrict; null + IN_POOL = campaign pool. Pool cards can only be **allocated** (by CLIENT_ADMIN/Gifsy) or receive retrieved cards — never redeemed (OQ-3) |
| allocPath | String[] @default([]) | **OQ-13 provenance:** the SalesUser ids the card travelled through on its way down, top → bottom (`[NSM, ZNM, …, holder]`); `allocFromPool Boolean` says whether the first hop came from the pool. Written by allocation (appends the hop chain), truncated by retrieval (§4.6). Never derived from today's `reportingToId` |
| allocFromPool | Boolean @default(false) | see above |
| redemptionId | String? | FK ScratchRedemption Restrict; set when ISSUED |
| slot | Int? | 1..cardCount within the redemption (reveal order) |
| amountPaise | BigInt? | drawn at link-share; **never re-rolled** |
| zoneKey | String? | zone the draw was balanced for (snapshot) |
| drawnAt / revealedAt | DateTime? | revealedAt set once by the public reveal call |
| approvalStatus | ScratchApprovalStatus? | PENDING when ISSUED; changed only by approval endpoints (D11b) |
| approvedById, approvedAt, approvalRemark, approvalSubRemark | String?/DateTime? | |
| payoutStatus | ScratchPayoutStatus @default(NONE) | §5.2a |
| currentExportId | String? | FK ScratchPayoutExport; set while EXPORTED, kept as "last export" after PAID/FAILED |
| utr, paidAt, payoutFailureReason, payoutUpdatedById | ? | 1b |
| offPortalPaymentId | String? | id of the **live** register row for this card (§6A). Plain string, no FK. Partial unique (not null). Cleared when that row is voided (old id kept in AuditLog + `ScratchTdsEvent`) |
| tdsRecordedAt / tdsVoidedAt | DateTime? | latest record / void |
Indexes: `[campaignId, clubId, status, holderSalesUserId]`, `[redemptionId, slot]` unique, `[campaignId, approvalStatus]`,
`[campaignId, payoutStatus]`, `[holderSalesUserId]`. Migration CHECKs: `status='HELD' ⇒ holder not null`;
`status='ISSUED' ⇒ redemption_id, amount_paise, slot not null`; `status<>'ISSUED' ⇒ approval_status is null`;
`payout_status<>'NONE' ⇒ approval_status='APPROVED'`.

**ScratchAllocation** + **ScratchAllocationHop** — allocation/retrieval ledger.
| ScratchAllocation | clientId · campaignId · clubId · kind ScratchMoveKind · fromSalesUserId? (null = pool) · toSalesUserId? (null = pool) · count Int · cardIds String[] · actorUserId · idempotencyKey String — **`@@unique([campaignId, actorUserId, idempotencyKey])`** (key scoped per user) |
|---|---|
| ScratchAllocationHop | allocationId (FK Cascade) · kind (copied) · seq Int · fromSalesUserId? · toSalesUserId? · count Int — one row per hierarchy hop. Allocation NSM→XSR writes NSM→ZNM→…→XSR hops; a retrieval writes the **reverse** of the stored card paths (§4.6). `@@index([toSalesUserId, kind])`, `@@index([fromSalesUserId, kind])` |
Balances are **derived**, never stored (per user, per club):
- Held = count(cards HELD by user) — always exact.
- Received = Σ ALLOCATE hops **to** user − Σ RETRIEVE hops **from** user.
- Allocated = Σ ALLOCATE hops **from** user − Σ RETRIEVE hops **to** user.
- Self-redeemed = count(cards in redemptions where redeemedBySalesUserId = user).
Worked check (OQ-2′): NSM allocates 10 to XSR via ZNM…SO, then retrieves 4. Every intermediate: Received 6,
Allocated 6; XSR Received 6, Held 6; NSM Allocated 6, Held +4. Because retrieval reverses the **stored** path
(OQ-13), a re-parent between the two steps changes nothing in these figures — no negatives.

**ScratchOutletUpload** — preview → confirm (VoucherDispersal `previewId` stale-tab pattern).
| clientId · campaignId · fileName · fileSha256 · previewId String? · status (PREVIEWED/CONFIRMED/DISCARDED) · rowsInFile · created · updated · rejected · rejectedRows Json (every rejected row + reason) · uploadedById · confirmedAt? |

**ScratchOutlet** — per-campaign outlet record (D4), roster-shaped like `SchemeOutlet`, keyed like `OffPortalPayee`.
| Field | Type | Notes |
|---|---|---|
| clientId, campaignId | String | FK campaign Restrict |
| outletCode | String | as first supplied |
| outletCodeKey | String | `upper(trim(outletCode))` — same key as `outletKeyOf` in `off-portal-payments.parse.ts:104` (D5). `@@unique([campaignId, outletCodeKey])` |
| name | String? | optional (D7) |
| nameSource | ScratchOutletNameSource | UPLOAD ⇒ locked for reps (D7) |
| inList | Boolean | false = created on the spot by a rep (D6), "not in list" in every report |
| uploadMobile | String? | **M4:** normalised to bare 10 digits at upload (`parsePhoneCell` rules); an unparseable mobile rejects the row with its reason. When set, **the OTP mobile must equal it** (§4.2) |
| uploadZone, uploadExtra Json? | | reference columns from the file |
| matchedOutletId / matchedPartnerId | String? | auto-link to a KYC'd `Outlet` / `ChannelPartner` of the same tenant by case-insensitive code (no FK) |
| boundMobile | String? | set by the first redemption; partial unique `(campaign_id, bound_mobile) WHERE bound_mobile IS NOT NULL` |
| upiId / upiKey | String? | upiKey = lower(trim(upiId)); partial unique `(campaign_id, upi_key) WHERE upi_key IS NOT NULL` |
| upiCaptureMethod, upiCapturedAt | | locked once set for the outlet; changed only by the Gifsy correction (M5) |
| upiCorrectedAt / upiCorrectedById / upiCorrectionReason / upiPrevious | ? | last Gifsy correction (full history in AuditLog) |
| clubId | String? | locked club (one club per outlet per campaign) |
| cumulativeCases | Decimal(10,2) @default(0) | last confirmed cumulative figure |
| cardsIssued | Int @default(0) | running total (includes rejected — D12) |
| lastUploadId, createdByUserId | String? | |
Migration CHECK `cards_issued >= 0`. Partial uniques guarded by a schema-guard spec (pattern
`off-portal-payments.schema-guard.spec.ts`).

**ScratchRedemption** — one link-share to one outlet (old `transactions` + `redemptions` merged; fixes D5).
| Field | Type | Notes |
|---|---|---|
| clientId, campaignId, outletId (ScratchOutlet), clubId | String | FKs Restrict |
| ref | String | `SC-<campaignCode>-<seq6>`, `@@unique([campaignId, ref])` |
| redeemedByUserId | String | FK User |
| redeemedBySalesUserId | String | FK SalesUser, **required** (OQ-3) |
| zoneKey | String | snapshot (§3.2) |
| outletMobile | String | bare 10 digits |
| casesBefore / casesAfter | Decimal(10,2) | net = after − before |
| cardCount | Int | 1..6 |
| totalAmountPaise | BigInt | Σ drawn amounts (liability at link-share) |
| otpCodeId | String | `@unique` — one verified OTP ⇒ at most one redemption |
| idempotencyKey | String | client UUID; **`@@unique([campaignId, redeemedByUserId, idempotencyKey])`** (scoped per user) |
| linkTokenHash | String | `@unique`; SHA-256 of the current link token (§8.1) |
| linkIssuedAt, linkSendCount | DateTime / Int | rotation history in ScratchMessage |
| outletProgress | ScratchOutletProgress | written **only** by public endpoints (D11b) |
| firstOpenedAt, upiCapturedAt, scratchCompletedAt | DateTime? | `firstOpenedAt` written only by `POST /:token/opened` (M6 — never by a GET) |
| upiIdSnapshot | String? | UPI used for this redemption (refreshed by a Gifsy correction while no card is EXPORTED/PAID) |
| amountMessageSentAt, approvalNotifiedAt, creditedNotifiedAt | DateTime? | single-send guards (conditional UPDATE … WHERE x IS NULL) |
| publicAttempts | Int @default(0) | failed public writes counter — per-token abuse cap |
Indexes: `[campaignId, createdAt]`, `[redeemedBySalesUserId]`, `[outletId]`, `[campaignId, outletProgress]`.

**ScratchMessage** — every outbound message attempt, loud and queryable (§6); also the **outbox**.
| clientId · campaignId · redemptionId? · cardId? · kind · channel · phoneMasked · phoneHash · templateRef · bodyVarsRef Json (non-secret refs only — the link token is never stored; it is re-derivable only by rotating) · status ScratchMessageStatus · attemptedAt? · sentAt? · providerRequestId? · receiptId? (MessageDeliveryReceipt, no FK) · error String? · triggeredByUserId? · createdAt | `@@index([redemptionId])`, `@@index([campaignId, status, createdAt])` |

**ScratchPayoutExport** (1b) — one payment file (B2).
| clientId · campaignId · seq Int (`@@unique([campaignId, seq])`, shown as `PAY-<campaignCode>-<seq>`) · cardCount · totalPaise · createdById · fileName · fileSha256 (of the generated file) · status (`OPEN` while any member card is still EXPORTED under it, else `RECONCILED`) |
**ScratchPayoutExportCard** — membership: `exportId · cardId · amountPaise (snapshot) · upiSnapshot · outcome (PAID/FAILED/null) · outcomeAt? · importId?` — `@@unique([exportId, cardId])`, `@@index([cardId])`. A card can be in many exports over time (FAILED → re-export) but in **at most one with outcome null** — enforced by a partial unique `(card_id) WHERE outcome IS NULL`.

**ScratchPayoutImport / ScratchApprovalImport** (1b) — file audit rows: `clientId · campaignId · fileName · fileKey · fileSha256 · rows · applied · skipped · skippedRows Json · totalPaise · actorUserId`. `ScratchPayoutImport`: `@@unique([campaignId, fileSha256])` (one record per file; a re-upload applies only the rows not applied yet — §5.2a As built); plus `offPortalUploadId String?` — the register batch this import created (§6A).

**ScratchTdsEvent** (1b) — per-card 194R history: `cardId · kind (RECORDED / VOIDED / ALREADY_VOIDED / VOIDED_OUTSIDE) · offPortalPaymentId · importId? · actorUserId? · note · createdAt`. Lets the payments screen and report show recorded / voided / mismatch per card without reading AuditLog.

**AuditLog** (existing): one row per setup change, card creation/cancel, allocation, retrieval, redemption,
reveal-complete, approval, export, import, UPI correction, switch toggle, link rotation — written **inside** the
same DB transaction as the change (fixes D14).

### 2.3a Edit / delete of an unpaid redemption (migration `20261215100000_scratch_redemption_delete_edit`, additive)
- `scratch_redemptions.deletedAt / deletedById / deleteReason` (nullable; index `(campaignId, deletedAt)`) — soft delete.
- `scratch_link_tokens.revokedAt` (nullable) — a link stopped for good ⇒ NO_LONGER_VALID; new token `source` `GIFSY_EDIT`.
- enum `ScratchRedemptionChangeKind {DELETE, EDIT}`; table `scratch_redemption_changes` (clientId, campaignId,
  redemptionId, kind, reason, actorUserId, requestKey, payloadHash, redeemedBySalesUserId, cardIds[], before, after,
  createdAt; UNIQUE (campaignId, actorUserId, requestKey); GIN (cardIds)) — card-history source + idempotency ledger. §5.2c.

### 2.4 Relations summary
`ScratchCampaign 1─* ScratchClub 1─* (ScratchBand, ScratchDenomination, ScratchCard, ScratchZoneDraw)`;
`ScratchCampaign 1─* ScratchStockBatch 1─* ScratchCard`; `ScratchCampaign 1─* ScratchOutlet 1─* ScratchRedemption
1─* ScratchCard`; `ScratchPayoutExport 1─* ScratchPayoutExportCard *─1 ScratchCard`; `SalesUser 1─* ScratchCard
(holder)`, `SalesUser 1─* ScratchRedemption`; `Client` by slug only.

---

## 3. Value draw (D1′ at link-share, D2′ campaign pool + zone balancing)

### 3.1 Definitions (per club `c`)
- Pool (M7 — the created cards): `T[a]` = ScratchDenomination.totalCount, `R[a] = T[a] − drawnCount[a]`.
- Target share `p[a] = T[a] / Σ T`, **derived from the card counts** (no separately typed percentages). A top-up
  (new card creation in the club) changes `T` and therefore the target from the next draw on; the zone bound below
  holds relative to the current mix.
- Zone tally `d[a]` = ScratchZoneDraw.count for (club, zoneKey, a); `n` = Σ d + 1.
- Deficit `D[a] = p[a]·n − d[a]`, compared exactly as BigInt `T[a]·n − d[a]·ΣT` (no floats).

### 3.2 Zone of the redemption
**Owner decision 2026-12-01 — zone = the Zonal Manager (ZNM) above the rep.** `zoneKey` = the id of the nearest
SalesUser AT or ABOVE the redeeming rep (walking `reportingToId`, soft-deleted / inactive nodes included and walked
through) whose hierarchy level **code** is `ZNM` (the code, never the display label — tenants rename labels). A vacant
ZNM position (deleted / inactive node) still counts as the zone. No ZNM at/above (an NSM, a rep straight under the
NSM) ⇒ `'UNZONED'` ("No zone"). Free-text `SalesUser.zone` is **not read** (nothing in the product writes it; no
fallback). One walk, `zoneWalk` in `api/src/scratch/draw/zone-of.ts`, used by both:
- **the draw** (`ScratchDrawService.resolveZoneKey`, inside the redemption transaction): ONE `WITH RECURSIVE` query up
  the rep's own chain — people AND hierarchy levels joined by `clientId` at every step, at most `HIERARCHY_MAX_HOPS`
  (20) managers above the rep, stopping at the first ZNM — never a whole-tenant load while the redemption holds its
  locks;
- **the Zones view** (whole-tenant read, report-time): the same walk in memory; a level row of another tenant is
  dropped (`tenantScopedWalkNode`) so both agree (proven on real Postgres: `api/test/scratch-zone.e2e-spec.ts`).

**Broken reporting chain** (a loop, a manager not in this tenant, or more than 20 managers above): the redemption still
goes ahead as `UNZONED`, but it is never silent — the draw logs a warning naming the rep and the broken edge, and the
Zones view lists every active person with a broken chain separately (name · code + the broken link in plain words),
NOT inside the "No zone" people count.

The key is stored as before on `ScratchRedemption.zoneKey` / `ScratchCard.zoneKey` / `ScratchZoneDraw.zoneKey` (plain
strings — no migration). It is a **snapshot**: fixing the hierarchy later only affects redemptions made after the fix
(a replay returns the cards' stored key, never a freshly resolved one). Display label = the ZNM's "Name · employee
code" (vacant ⇒ the code alone); a stored key that is not a ZNM id (a pre-2026-12-01 free-text key) is shown as-is.
Copy names the rung by the **tenant's label** (`rungDisplayLabel(clientId, 'ZNM')` — Bajaj: "ZH"), sent by the API as
`zoneLevelLabel`. The Zones view lists one row per ZNM with **active people (managers included; inactive / removed not
counted)** **and the live count of draws made under `UNZONED`** (also on the dashboard for HO/Gifsy, whose tile says
a fix helps future redemptions only), so a missing ZNM is visible before and during the campaign.

### 3.3 Pseudo-code (inside the redemption transaction, after the cards are claimed — §4.3 step 8)

```
drawValues(tx, clubId, zoneKey, k):                     // k = cardCount (≤ 6)
  pool  = SELECT id, amount_paise, total_count, drawn_count FROM scratch_denominations
          WHERE club_id = $clubId ORDER BY amount_paise FOR UPDATE          // serialises all draws of this club
  tally = SELECT amount_paise, count FROM scratch_zone_draws
          WHERE club_id = $clubId AND zone_key = $zoneKey                    // protected by the pool lock
  results = []
  repeat k times:
    n  = Σ tally + 1
    avail = { a ∈ pool : R[a] > 0 }
    if avail = ∅: THROW PoolExhausted          // unreachable: cards claimed ⇒ undrawn values exist (Σ T = cards)
    M = { a ∈ avail : D[a] ≥ 1 }                // must-serve
    if M ≠ ∅:      pick = argmax_{a∈M} D[a]   (ties → crypto-random)
    else:
        E = { a ∈ avail : D[a] > 0 }
        if E ≠ ∅:  pick = random from E weighted by T[a]   (crypto.randomInt over Σ_{a∈E} T[a])
        else:      pick = argmax_{a∈avail} D[a]  (ties → crypto-random)   // only when the pool forces it
    R[pick]--, tally[pick]++, results.push(pick)
  UPDATE scratch_denominations SET drawn_count = drawn_count + Δ  (per amount, WHERE drawn_count + Δ ≤ total_count)
  UPSERT scratch_zone_draws count += Δ
  return shuffle_crypto(results)
```
Randomness: `crypto.randomInt` only. Positive-deficit-only picks keep a zone's draws unpredictable inside each
window while must-serve bounds drift.

### 3.4 Guarantees
- **Campaign totals exact:** every draw decrements its pool row under a row lock; `CHECK drawn ≤ total`; Σ drawn
  per club = cards issued in that club; Σ total = cards created (M7 — no budget/stock mismatch possible).
- **Zone bound:** after every draw `−1 < D[a]` for all `a`; for clubs with **≤ 3 denominations** also `D[a] < 1`
  (±1 card of the target mix at every point). For 4–6 denominations the bound is asserted by property test (target
  `|D| < 2`); a counter-example means W3 tightens the rule before merge.
- **Exhaustion:** only the pool can force a zone off-ratio (late campaign); counted as "off-ratio draws forced by
  pool: N" on the setup/report screen.
- **Idempotency / no re-roll:** values are written on the card rows in the claim transaction; the redemption's
  idempotency key returns the stored result; reveal only reads; an aborted transaction rolls the draw back.
- **Cross-zone allocation can't break it:** values are bound to a zone only at draw time (D2′).

### 3.5 Tests (W3, jest, pure `pickDenominations(state, k, rng)`)
- Property tests with a seeded RNG: mixes 70/20/10, 50/30/15/5, 999/1, 6 amounts; zone sizes 1…5,000; 1…8 zones
  interleaved; k = 1…6; **mid-run top-ups** (T grows): Σ drawn = Σ issued; drawn ≤ total; full exhaustion ⇒ drawn
  == total; `D > −1` everywhere; `D < 1` for ≤ 3 amounts, `< 2` for 4–6. Unpredictability smoke (first top-value
  position spread over draws 1–10, no position > 30%).
- Hand-rolled generator (no `fast-check` unless W3 adds it as an api devDependency).
- DB integration (§9.2): 50 concurrent redemptions on one club ⇒ no lost update; tallies = card rows grouped.

---

## 4. Redemption rules (server-side, one transaction)

### 4.1 Pre-checks (fast feedback only; all re-checked inside)
`GET /v1/scratch/campaigns/:id/outlets/lookup?code=` returns name (locked if UPLOAD), `inList`, **whether a list
mobile exists (masked, M4)**, bound mobile (masked), club, cumulative cases, cards issued, cap. Changing the outlet in
the UI clears the OTP + quote (fixes D7).

### 4.2 OTP (D21′)
- `POST …/redeem/send-otp {outletCode, mobile}`: campaign live (§4.4); mobile 10 digits; **M4: outlet has
  `uploadMobile` and `mobile ≠ uploadMobile` ⇒ 409 "This outlet's registered mobile is ••••1234 — the OTP must go
  to that number"** (also re-checked at submit); binding pre-check (bound mobile = mobile; mobile not bound to
  another outlet); per-phone DB cap (5 sends / 60 min for `SCRATCH_OUTLET`, mirroring AF-10 in `auth.service.ts`);
  OtpCode `{phone, purpose:'SCRATCH_OUTLET', referenceId:'<campaignId>:<outletCodeKey>', expiresAt:+10 min,
  maxAttempts:3}`, previous unverified rows for the same triple deleted — exactly
  `SchemeEnrollmentService.sendEnrollOtp`. Send via `Msg91Service.sendOtp(phone, otp, 'SMS',
  settings.otp.msg91TemplateId)` (template **required**, checked at switch-on); a throw ⇒ 502 with the reason +
  `ScratchMessage{kind:OTP, status:FAILED}` (fixes X6/D0). FIXED_OTP only via `isFixedOtpAllowed()`.
- `POST …/redeem/verify-otp {outletCode, mobile, otp}`: claim-before-compare (`common/otp-attempt.ts`); returns
  `{otpRef}`.

### 4.3a Outlet-name rule (one checker, per-client switch — owner 2026-12-16)

Every path that writes `ScratchOutlet.name` calls ONE function, `checkOutletName(raw, { free })` in
`api/src/scratch/redeem/redeem.rules.ts`: the rep's new outlet (send-OTP / verify / quote / submit, `newOutletName`)
and the typed optional name (`outletName`, mapping off), Gifsy's redemption edit to a new outlet
(redemptions-admin), and the outlet Excel upload (`scratch-outlets.parse.ts`, whose "How to fill" text follows the
same switch). `free` = the client's Gifsy-only switch `clients.features.scratchFreeOutletName` (`=== true`; absent ⇒
OFF), read once per request / step with the other scratch switches (uncached; on a failed read every rep redeem step — send-OTP, verify, quote, submit — refuses with 503 "Couldn't
check this outlet — try again."; the outlet upload falls back to OFF = strict).

| | Switch OFF (every client by default) | Switch ON ("Outlet name is free text" — Pladis) |
|---|---|---|
| Characters | letters (any script) / digits / spaces and `. , & ' - /` only | any |
| Web address, 6+ digit run | refused | allowed |
| Cleaning | trim; inner whitespace → one space | trim; line breaks / tabs / Unicode Cc + line/para separators and blank-looking fillers (U+2800 Braille blank, U+3164 / U+115F / U+1160 / U+FFA0 Hangul fillers, U+17B4/17B5, U+180E) → one space; Unicode Cf removed (zero-width space, word joiner, BOM, soft hyphen, bidi marks / overrides / isolates) EXCEPT ZWJ / ZWNJ and emoji tag characters, which shape real text (variation selectors are marks — kept); spaces collapsed |
| Max | 60 (UTF-16 units, unchanged; the rep form counts `.length` exactly as before) | 100 user-perceived characters (grapheme clusters, `Intl.Segmenter` — an emoji sequence / Hindi syllable is one), same count on the rep form |
| Empty after cleaning | no name | no name — also a name with nothing visible left (only fillers / joiners / selectors) ⇒ "Enter the outlet name." |

The column is unbounded `text`; DTOs cap the raw input at 200 (redeem and Gifsy edit) — the checker gives the clear
message. The beat-name rule (`checkBeatName`) is unchanged. Downstream: name keys (`outletTextKey`, NFKC +
punctuation/symbols ignored) are stable for any characters. NAME keys use `outletNameKey` (outlet-mapping.ts; beats keep
`outletTextKey`): Cf (ZWJ / ZWNJ) ignored, and — owner 2026-12-16 "match on the exact text" — a free name of only
symbols / emoji ("🛒", "★★", "@@@") gets an exact-text key `~exact~<NFKC, lower-cased, no whitespace / Cf / variation
selectors>`, so a second "🛒" in the same beat is the same shop for "already in the list", once-per-outlet, the Gifsy
edit, the upload twin warning and possible duplicates. The fallback is limited by CONTENT: a name the strict rule
allows keeps exactly `outletTextKey` (null for punctuation only), so no strict client's key changes; every Excel download goes through `cellSafe`
(`common/xlsx.ts`: `buildXlsx`, `aoaToSheetSafe`, `jsonToSheetSafe`, the streaming writer) so a name starting with
`= + - @` is text, and the approvals / payouts imports key on card number + ref only; the messenger runs
`cleanFreeText` on the outletName variable at send time (WhatsApp refuses newlines, tabs, 4+ spaces), and in SMS
ONLY cuts it to 27 + `...` when over 30 characters (`smsOutletName`, all scratch clients — §6 Messaging, SMS); React renders
the name as text everywhere (no `dangerouslySetInnerHTML` in scratch screens), and the outlet page / rep screens wrap
long names (`break-words`). The rep form allows 100 characters when the campaigns payload carries
`freeOutletName: true` (sent only when ON).

### 4.3b Measure outlets by: Cases / Sales value (₹) (per campaign — owner 2026-12-17, Pladis; ⚠️ PLATFORM-WIDE, approved in-session)

- **Wording (owner 2026-12-18):** in ₹ mode every STAFF screen/error/export says **"sales value"** (rep box "Total sales
  value so far (₹)", heading "3. Sales value"); the OUTLET's own page says **"Purchase value added"** (it is the
  outlet's purchase). Rep input examples use "e.g. 15000" (phone keypads have no comma).
- **Setting:** campaign `settings.measure: 'CASES' | 'VALUE_INR'`; missing ⇒ `CASES`. Set by Gifsy in campaign Setup.
  **Locked once the campaign has any cards** (same rule as club minimums) ⇒ 409 with a clear message.
- **Maths unchanged:** the same single cumulative number drives everything — club = highest club whose minimum is
  reached; entitlement = highest band ≤ value, capped at `capPerOutlet`; only the difference vs cards already issued
  is given; the outlet stays locked to its first club (§4.3 step 7). In ₹ mode the number is cumulative purchase
  value in INR instead of cumulative cases.
- **Field names unchanged:** `cumulativeCases`, `casesBefore/After`, `minCases` keep their names in DB / JSON / API —
  presentation and parsing only; no migration.
- **Parsing (₹ mode):** accepts `100000`, `1,00,000`, `₹ 1,00,000.50`, `Rs 15000`; up to 2 decimals; up to 8
  integer digits. Cases mode is byte-identical to before (commas still refused there).
- **Display (₹ mode):** every label, help text, error message, column header, Excel export header and shown value is
  in rupees with en-IN grouping (₹1,00,000).
- **Scope:** shared scratch code (Bajaj also uses it); default CASES keeps Bajaj and every other client unchanged.
  Deoleo doesn't use scratch.
- **Open with Pladis (not blocking the build):** value incl. or excl. GST; invoice value vs MRP; whole rupees vs
  paise; the ₹ minimum per club and card counts per band; denomination mix per club.

### 4.3 Submit — `POST …/redeem {idempotencyKey, outletCode, outletName?, mobile, otpRef, cumulativeCases}`
Inside `prisma.$transaction(…, { isolationLevel: ReadCommitted, timeout: 15_000 })`:
1. **Idempotency (fast path):** redemption with (campaignId, caller userId, idempotencyKey) ⇒ return it.
2. **Campaign gate:** `SELECT … FROM scratch_campaigns WHERE id=$ FOR SHARE`; require live (§4.4). Switch-off
   takes `FOR UPDATE` on the same row.
3. **Locks (fixed order):** `pg_advisory_xact_lock(hashtextextended(k,0))` for `scratch:o:<campaignId>:<outletCodeKey>`
   and `scratch:m:<campaignId>:<mobile>` in lexicographic order; then `SELECT … FROM scratch_outlets … FOR UPDATE`.
4. **Idempotency re-check after the locks** (a concurrent retry with the same key that committed while we waited
   is returned here, not duplicated). As a final backstop, a P2002 on the idempotency unique at insert ⇒ the
   transaction is retried once in read mode and returns the committed redemption (replay), never a 500.
5. **OTP:** purpose SCRATCH_OUTLET, same phone + referenceId, `verifiedAt` within 15 min, unused (`otpCodeId
   @unique` ⇒ 409).
6. **Outlet:** create if missing (D6 `inList=false`; D7 name optional) else ignore a typed name when
   `nameSource=UPLOAD`. **Format (OQ-8)** length bounds then anchored pattern ⇒ 422 with the format hint.
   **M4:** `uploadMobile` set and ≠ mobile ⇒ 409 (as §4.2). **Binding (D4):** bound to another mobile ⇒ 409;
   mobile bound to another outlet ⇒ 409 (partial unique backstop).
7. **Entitlement:** cases can't go down (422); club = highest club with `minCases ≤ cases` (none ⇒ 422); outlet
   already in another club ⇒ 422; entitlement = highest band ≤ cases, capped at `capPerOutlet`; `net =
   entitlement − cardsIssued`, `min` with the per-mobile remainder (D13); `net ≤ 0` ⇒ 422. Rejected cards count (D12).
8. **Claim from the caller's stock:** caller must have a SalesUser (else 403 — OQ-3 backstop). `SELECT id FROM
   scratch_cards WHERE campaign_id=$ AND club_id=$ AND status='HELD' AND holder_sales_user_id=$ ORDER BY
   card_number LIMIT $net FOR UPDATE SKIP LOCKED`; fewer ⇒ 409 "you hold only X <club> cards".
9. **Draw** `drawValues(tx, clubId, zoneKey, net)` (§3.3).
10. **Write:** cards → ISSUED (+ slot, amount, zone, drawnAt, `approvalStatus=PENDING`); outlet → boundMobile, club,
    cases, `cardsIssued += net`; redemption (token hash, `outletProgress=LINK_SENT`); **outbox rows**
    `ScratchMessage{kind:LINK, status:QUEUED}` per channel; AuditLog.
11. Commit. **After commit:** the messenger sends each QUEUED row and updates it to SENT / FAILED / NOT_CONFIGURED /
    INVALID_RECIPIENT; the response carries per-channel outcomes. A crash between commit and send leaves the rows
    QUEUED ⇒ shown as **"never sent"** once older than 2 min (§6 rule 4) with a Resend button. A message failure
    never rolls back the redemption.

Every failure is a typed 4xx with a human message; nothing is skipped silently.

### 4.4 "Campaign live" predicate (`isCampaignLive(c, features, now)`)
`features.scratchCards && redemptionOn && startsAt ≤ now ≤ endsAt`. Used by send-otp, submit, resend, link
rotation, **allocation and retrieval (OQ-14: blocked after switch-off/end; head office + Gifsy only after the end — 2026-12-24)**, every public write, the public reveal
and the public GET (shows "campaign closed"). The tenant flag is part of it so **switching the module off for a
client stops its outlet links immediately** (owner). Approval, payout, UPI-correction, 194R-recording and report
endpoints do **not** use it — **HO approvals and payouts continue after switch-off / end** (OQ-9) — but every staff
endpoint still needs `features.scratchCards` via `ScratchFeatureGuard`. Setup edits stay open to Gifsy.

### 4.5 Concurrency summary
| Race | Protection |
|---|---|
| Two reps, same outlet (old D6) | outlet advisory lock; second sees updated `cardsIssued` |
| Same mobile, two outlets | mobile advisory lock + partial unique index |
| Same card claimed twice | `FOR UPDATE SKIP LOCKED` + status predicate |
| Pool over-draw | pool rows `FOR UPDATE` + `CHECK drawn ≤ total` |
| Double submit / retry | per-user idempotency key: fast path, **re-check after locks**, P2002 replay; OTP single-use |
| Switch-off during submit | campaign row FOR SHARE vs FOR UPDATE |
| Allocation vs redemption on same cards | both claim with `FOR UPDATE SKIP LOCKED` on `status='HELD' AND holder=$` |
| Card creation vs draw | creation takes the club's pool rows `FOR UPDATE` before inserting/incrementing |
| Batch cancel vs allocation | cancel locks the batch's cards `FOR UPDATE` and requires all `IN_POOL` |
| Two reveals (double tap) | `FOR UPDATE SKIP LOCKED` on the next unrevealed slot + one retry (§5.3) |
| UPI capture vs UPI capture | conditional `UPDATE … WHERE upi_key IS NULL` + partial unique (§5.3) |
| Export vs export | conditional `UPDATE … WHERE payout_status IN ('NONE','FAILED')` + partial unique membership (§5.2a) |
| Approval vs approval (old D10) | per-card conditional UPDATE `WHERE approval_status='PENDING'` |

### 4.6 Allocation / retrieval (W4)
- `POST …/allocations {idempotencyKey, clubId, toSalesUserId, count}`: campaign live (OQ-14; head office + Gifsy also while off / not started — 2026-12-24). Caller = holder
  (SalesUser) or pool operator (CLIENT_ADMIN / assumed Gifsy). Target ∈ `descendantSalesUserIds(caller, edges)`
  **minus the caller itself** (the helper always includes the caller — self-allocation refused with 422); pool
  operators: any live SalesUser of the tenant. Target active and not deleted. Claim `count` cards from the caller's
  HELD (or IN_POOL) stock `FOR UPDATE SKIP LOCKED`; short ⇒ 409. Cards → HELD by target; each card's `allocPath`
  gets the hop chain appended (`managerChainOf(target)` cut at the caller, top → bottom; pool operators also set
  `allocFromPool=true` on pool cards); one `ScratchAllocation` + one hop row per level. Idempotency: fast path +
  re-check after the card locks + P2002 replay, key per user. All or nothing.
- `POST …/retrievals {idempotencyKey, clubId, fromSalesUserId, count}` (OQ-2′, **OQ-13**, **M3**): campaign live
  (OQ-14). Allowed callers: a manager whose downline contains the holder — **computed with
  `descendantSalesUserIds(caller, edges, { includeDeleted: true })`** (helper line 101/94: the O1 option returns
  soft-deleted nodes reached by the walk), so cards held by a **removed rep** stay retrievable by every manager
  above them; and pool operators (CLIENT_ADMIN / Gifsy) for any holder incl. removed ones. Only HELD cards held by
  that user (ISSUED can't be retrieved; short ⇒ 409). Destination = the retrieving manager (HELD by caller), or the
  pool (IN_POOL) for CLIENT_ADMIN / Gifsy. **Reverse hops follow each card's stored `allocPath` (OQ-13), never
  today's chain:**
  - caller **on** the card's path ⇒ reverse hops for the path segment holder → … → caller; path truncated to end at
    the caller.
  - caller **not on** the path (became the manager after a re-parent) or a pool operator ⇒ the card's **whole**
    stored path is reversed (back to its first allocator, and the pool hop too when `allocFromPool`), path reset to
    `[caller]` (or empty for the pool). Every level the card originally passed through drops by one; the caller's
    Held rises (exact, from card rows) without inflating anyone's Received.
  Cards are chosen preferring those whose path contains the caller, then by card number; cards with identical
  segments are grouped into aggregated hop rows. Hops are stored at movement time, balances computed only from
  stored hops (fixes D13).
- Edges loaded with `loadSalesHierarchy` (`api/src/sales/sales-hierarchy.loader.ts`, includes soft-deleted nodes).
- **Dashboard (M3):** HO / Gifsy and every manager see a tile **"Cards held by removed users: N"** (per club, per
  removed user, inside their scope) with a one-click "Retrieve" per row.

---

## 5. API surface (`api/src/scratch/`, Nest module `ScratchModule`, registered in `app.module.ts`)

All staff routes: `JwtAuthGuard` + `TenantGuard` + `RolesGuard` **plus** `ScratchFeatureGuard` (T) that 404s
unless `features.scratchCards === true` for `user.clientId` — **except** `GET /v1/scratch/landing` (§5.0). Tenant =
`user.clientId` from the JWT only (assumed Gifsy pinned by `common/tenant-scope.ts`; un-assumed GIFSY_ADMIN ⇒ 400
"assume a brand first"). Every route takes `:campaignId` and loads the campaign `WHERE id=$ AND clientId=$` (404
otherwise). **No GET changes state (M6)**; every state change is a POST/PATCH/PUT.

Role sets: `SALES = SALES_HO, SALES_STATE_HEAD, SALES_ASM, SALES_SO, SALES_ISR` · `GIFSY = GIFSY_ADMIN` (assumed;
GIFSY_STAFF excluded — OQ-4) · `HO = CLIENT_ADMIN` · `MIS = MIS_USER` (read-only, OQ-10). **`ZNM`** = a SALES user
whose `SalesUser.hierarchyLevel.code` is `ZNM` (the coarse role can't tell: `SALES_STATE_HEAD` covers both RSM
and ZNM — `common/hierarchy-labels.ts:85-98`); see §11 for whether NSM is included.

### 5.0 Landing — `GET /v1/scratch/landing` (M1)
Roles: every staff role (SALES, CLIENT_ADMIN, MIS_USER, GIFSY_ADMIN, GIFSY_STAFF). **Not** behind
`ScratchFeatureGuard` (it must answer for every tenant). Returns only `{ scratchCards: boolean, scratchOnly:
boolean }` for `user.clientId` (from the tenant config cache). Needed because MIS_USER gets **403 on
`/v1/admin/settings/features`** (`admin-core/feature-flags.controller.ts:40` — roles GIFSY_ADMIN, CLIENT_ADMIN,
GIFSY_STAFF only) and MIS uses the `/admin` portal (`PORTAL_ROLES.admin`, `platform/src/lib/auth-client.ts:132`).
**The shared features endpoint is not changed.**

### 5.1 Setup — `ScratchSetupController` `/v1/scratch/setup` — roles GIFSY_ADMIN only (D8, OQ-4)
| Method · path | Body → result |
|---|---|
| `GET /campaigns` · `POST /campaigns` · `PATCH /campaigns/:id` | name, code, dates, outlet-ID format (pattern + min/max + sample IDs), cardPrefix, settings (templates, gradient, T&C, **OTP template — required**, SMS `registeredUrlPrefix`) |
| `POST /campaigns/:id/clubs` · `PATCH /clubs/:clubId` · `DELETE /clubs/:clubId` | create; edit (name/sortOrder/minCases refused once `hasCards` — M7; cap editable); delete only while no cards |
| `POST /clubs/:clubId/bands` · `PATCH /bands/:bandId` · `DELETE /bands/:bandId` | in-place band edits, validated as a whole after each change (§2.3) |
| `POST /campaigns/:id/switch {on}` | toggles `redemptionOn` (FOR UPDATE), AuditLog. **Switch-on refuses**, listing everything missing: any required template (incl. OTP), a club with no cards, link prefix ≠ `registeredUrlPrefix` (§8.1) |
| `POST /campaigns/:id/cards {lines:[{clubId, amountRupees, count}], note?}` | **M7 card creation (form)**: one ScratchStockBatch; per line `count` IN_POOL cards + `ScratchDenomination.totalCount += count` (upsert) under the club's pool lock; numbers generated in chunks of 1,000 with regenerate-on-collision |
| `POST /campaigns/:id/cards/upload` (multipart, `LimitedFileInterceptor(SPREADSHEET_UPLOAD_MAX_BYTES)`) → `POST …/cards/upload/:previewId/confirm` | **M7 bulk Excel** rows `club, denomination, count`: preview (valid lines, totals per club, every rejected row + reason via `problemRowsEcho`) → confirm (all or nothing; same file twice refused) |
| `POST /campaigns/:id/cards/batches/:batchId/cancel {reason}` | only while every card of the batch is IN_POOL (§2.3) |
| `POST /campaigns/:id/outlets/upload` → `…/confirm {previewId}` | preview: valid / updated / rejected rows (incl. format mismatch, unparseable mobile — M4), duplicates in file, KYC auto-link matches; confirm never overwrites `boundMobile`, `upiId`, `clubId` of a redeemed outlet (reported "kept"); **changing `uploadMobile` of an outlet that is already bound to a different mobile is reported as a conflict row**, not applied silently |
| `GET /campaigns/:id/zones` | distinct zone keys + counts + UNZONED draws (§3.2) |
| `POST /campaigns/:id/test-message {channel, kind, phone}` | sends a template to a staff phone; returns the real outcome (used for the early staging SMS check — OQ-12) |

### 5.2 Staff — `ScratchController` `/v1/scratch`
| Method · path | Roles | Notes |
|---|---|---|
| `GET /me` | SALES, HO, GIFSY, MIS | campaigns visible (live + ended), role, `isZnm`, holder balances per club (SALES only) |
| `GET /campaigns/:id/dashboard` | SALES, HO, GIFSY, MIS | scoped counts per club, pending links, **messages failed / never sent / waiting**, **cards held by removed users** (M3), UNZONED draws (HO/GIFSY/MIS) |
| `GET /campaigns/:id/team` | SALES, HO, GIFSY | allocatable targets (downline minus self) with balances; removed users with held cards listed separately |
| `POST /campaigns/:id/allocations` · `POST …/retrievals` | SALES with a downline, HO, GIFSY | §4.6; blocked when not live (OQ-14; head office + Gifsy blocked only after the end) |
| `GET /campaigns/:id/outlets/lookup?code=` | SALES | §4.1 |
| `POST /campaigns/:id/redeem/send-otp` · `/verify-otp` · `/quote` · `POST /campaigns/:id/redeem` | **SALES only** (OQ-3) | §4.2–4.3; `@Throttle({default:{limit:10, ttl:60_000}})` keyed per user by `IdentityThrottlerGuard`. `/quote` is a POST (it reads only, but carries the OTP ref) |
| `GET /campaigns/:id/redemptions?scope=mine\|team&progress=&from=&to=&cursor=` | SALES (own + downline), HO/GIFSY/MIS (tenant) | cursor paging (fixes S7). **SALES (every rung) never receive an unrevealed amount** — masked server-side (D1′ scope); HO/GIFSY/MIS see amounts |
| `POST /redemptions/:rid/resend {channels}` | the redeemer, their upline, HO, GIFSY | while `outletProgress ≠ SCRATCHED` and live; **new link, old one invalid** (OQ-7) |
| `POST /campaigns/:id/redemptions/:rid/link` | GIFSY | **rotates** and returns the new link once (was a GET in v2 — M6). UI warns the outlet's current link stops working |
| *1b* `GET /campaigns/:id/approvals?status=&cursor=` · `POST /cards/:cardId/approve {remark?}` · `POST /cards/:cardId/reject {remark}` | HO, GIFSY | D9/D11/D11b; conditional update on PENDING; reject needs remark; works after close (OQ-9); "not in list" flag per row |
| *1b* `GET /campaigns/:id/approvals/export.xlsx` · `POST …/approvals/import` (preview → confirm) | HO, GIFSY | export (read-only download, AuditLog EXPORT) incl. "not in list"; import APPROVED/REJECTED only; status/amount/phone never read from the sheet (fixes D2/D3); every skipped row listed (D4) |
| *1b* `POST /campaigns/:id/payouts/exports` → `GET /payouts/exports/:exportId.xlsx` | GIFSY | **B2 (§5.2a)**: POST creates the export and claims eligible cards; the GET only regenerates that export's file from its membership (no state change, re-downloadable) |
| *1b* `POST /campaigns/:id/payouts/import` (preview → confirm) | GIFSY | §5.2a matching; PAID/FAILED/RETURNED + UTR + date + reason; PAID → FAILED (bank return) needs status RETURNED + a reason and voids the 194R row (§6A); works after close (OQ-9) |
| *1b* `POST /campaigns/:id/outlets/:outletId/upi-correction {newUpiId, reason}` | GIFSY | **M5** — §5.2b |
| *1b* `GET /campaigns/:id/reports/redemption-history.xlsx` | **SALES only at ZNM level** (team, amounts masked until revealed), HO, GIFSY, MIS | one row per card (`buildXlsx`/`jsonToSheetSafe`, formula-injection safe). Other SALES rungs: 403 (on-screen list only) |
| *1b* `GET /campaigns/:id/unclaimed` (list) · `GET …/unclaimed.xlsx` | list: SALES (team), HO, GIFSY, MIS · xlsx: **ZNM** (team), HO, GIFSY, MIS | LINK_SENT / OPENED / UPI_CAPTURED without completion, last delivery status per channel incl. "never sent"; resend per row (not MIS) |

### 5.2a Payout state machine (B2)
```
NONE ──export──▶ EXPORTED ──import PAID──▶ PAID ──import RETURNED (bank return, reason)──▶ FAILED
  ▲                  │                                                                   │
  │                  └──import FAILED (reason, incl. "file not sent to bank")──▶ FAILED ─┤
  └────────────── (never back to NONE) ◀──── re-export: FAILED ──export──▶ EXPORTED ◀───┘
```
- **Export** (`POST …/payouts/exports`, GIFSY): in one transaction — `UPDATE scratch_cards SET payout_status=
  'EXPORTED', current_export_id=$new WHERE campaign_id=$ AND approval_status='APPROVED' AND payout_status IN
  ('NONE','FAILED') AND <outlet has UPI> RETURNING …` (conditional: two concurrent exports can't both take a card),
  insert `ScratchPayoutExport` + one `ScratchPayoutExportCard` per claimed card (partial unique `(card_id) WHERE
  outcome IS NULL` is the backstop), AuditLog. Optional filters (club, max rows) narrow the WHERE. The file carries
  card number, redemption ref, export code, outlet, UPI, amount. Re-download = regenerate from membership.
  Approved cards without UPI are listed loudly ("approved, no UPI — unpayable: N", Risk 3), never silently left out.
- **Import** (preview → confirm, GIFSY): each row is matched on card number **and** redemption ref; the export code
  column is optional — the card is matched to **any export it was ever in** (membership). Allowed transitions:
  EXPORTED → PAID/FAILED (sets the open membership's outcome), PAID → FAILED (bank return, reason required — status
  RETURNED only since 2026-12-03, see *As built* Q3).
  Refused rows (each listed with its reason): unknown card/ref pair; card NONE; PAID → PAID with a different UTR;
  FAILED → PAID **from an older export whose outcome is already FAILED while the card sits in a newer open export**
  — shown as **"card is in two unreconciled exports (PAY-x marked failed, PAY-y open) — check the bank did not pay
  twice"** and not applied; amount in the sheet ≠ card amount. ~~Same file twice ⇒ first result (`fileSha256`).~~
  (Replaced 2026-12-02 by per-row idempotency — see *As built* below.)
- `ScratchPayoutExport.status` becomes RECONCILED when none of its membership rows is still open. The payments
  screen lists open exports with counts so an unsent file is visible (fix = import FAILED with reason "file not
  sent", then re-export).

**As built (owner decisions 2026-12-02 — import in parts + FAILED → PAID):**
- **New transition FAILED → PAID ("correction") through the bank-result file**, accepted ONLY when the card has **no
  open membership in any export**; ~~the row needs a reason (… empty ⇒ refused in plain words)~~ (reason requirement
  removed 2026-12-03, Q7 below — an optional reason is kept as a note), UTR + paid date as any PAID, and the card's amount. The matched
  membership = the export the card FAILED in (the named one, else the latest FAILED); its outcome FAILED → PAID
  (conditional on outcome FAILED), card FAILED → PAID (conditional on FAILED + APPROVED + no 194R row + no open
  membership); AuditLog `source payout-import:failed-to-paid-correction` with the old outcome / failure reason / import
  and the correction reason; 194R `onPaid` records the register row (event note carries the reason); CREDITED rules
  unchanged (already sent ⇒ listed "paid after the credited message"). A card sitting in a newer OPEN export keeps the
  "two unreconciled exports — check the bank did not pay twice" refusal. Preview lists every correction loudly
  ("Correction: was FAILED in PAY-x, now PAID — reason: …").
- **Applied in parts**: rows per file ~~5,000~~ **50,000 since the background apply (2026-12-03, below)** (`PAYOUT_IMPORT_MAX_ROWS`, xlsx `sheetRows` guard kept; more ⇒ "split it into
  smaller files" — see *Row limit* below). One import per
  campaign at a time (`pg_try_advisory_xact_lock` holder ⇒ plain 409 "already running" — a concurrent confirm of the
  same file can never double-apply). Each part (≤ 500 cards, whole redemptions) is ONE transaction: payouts advisory
  lock → its redemptions FOR UPDATE → fresh re-classification → conditional transitions → audit → 194R hook → RECONCILED
  → CREDITED → import totals. A failed part rolls back only itself and is listed loudly (its rows, `code PART_FAILED`,
  the reason); applied parts stay. Preview stays a full classification (+ how many parts).
- **Per-row idempotency** replaces "same file ⇒ first result": one `ScratchPayoutImport` per FILE (the unique
  `(campaignId, fileSha256)` stays; `applied` / `totalPaise` cumulative over uploads of it); a re-upload continues it,
  and a card this file already changed (its per-card AuditLog rows carry `metadata.importId`) reads "already done"
  whatever its state now — so re-uploading after a failed part applies only the rest. Each confirm writes one IMPORT
  AuditLog row with its totals + per-part outcomes (`parts`, `partsFailed`); `skippedRows` = the latest upload's.
- **194R**: ONE register upload per result file — the first part with paid cards creates it, later parts and
  re-uploads append (counts incremented under the register lock; one OFF_PORTAL_PAYMENT_UPLOAD audit row per part);
  `ScratchPayoutImport.offPortalUploadId` = that upload. A confirm that meets a PAID card whose register row was voided
  outside scratch writes ONE `ScratchTdsEvent VOIDED_OUTSIDE` per (card, row) — reads never write.
- **Row limit (owner 2026-12-02 — in-request apply, ≤ ~60 s) — SUPERSEDED 2026-12-03 by the background apply (below); the bench figures still size it.** Cloudflare cuts
  tenant-host requests at ~100 s (Cloud Run / the Next proxy at 300 s), so the limit is what confirms in ≤ ~60 s on
  prod. Measured on a local Postgres (`api/test/scratch-payouts-bench.e2e-spec.ts`, run only with
  `SCRATCH_PAYOUT_BENCH=1`; every row PAID ⇒ 194R register row + CREDITED queued; redemptions of 1–3 cards; xlsx
  zip-compressed like Excel): 2,000 rows 0.30 MiB, preview 0.2 s, confirm 4.6 s · 5,000 rows 0.74 MiB, 0.6 s, 13.5 s ·
  10,000 rows 1.47 MiB, 1.4 s, 27.7 s · 20,000 rows 2.96 MiB, 4.3 s, 56.2 s (linear, ~2.8 ms/row ≈ 1.3 s per 500-card
  part). Prod Cloud SQL factor ×3 (per-statement network round trips + a smaller instance) ⇒ 5,000 rows ≈ 41 s confirm,
  ≈ 2 s preview (10,000 would be ≈ 83 s — too close to the cut). A 5,000-row file is far inside the shared 10 MiB
  upload cap (~2.7 MB even written without zip compression); the shared caps are unchanged.
- **Connection cut mid-confirm** (in-request era; since 2026-12-03 the confirm only stores + queues, see below) (proxy timeout / network): the server keeps applying (each part commits on its own) —
  parts already saved stay saved, and a confirm sent while it is still running gets the 409 "already running". The page
  says exactly: "The connection was cut while applying — parts already saved stay saved. Upload the same file again to
  finish the rest." (no reply, or a gateway 502/503/504/52x), drops the stale preview and re-reads the totals; the
  re-upload's preview shows the applied rows as "already done".

**As built (owner decisions 2026-12-03 — dual money audit: stale / re-saved files, double pay, 194R).** Implemented
exactly as decided (`payouts.rules.ts`, `scratch-payouts.service.ts`, `off-portal-recorder.service.ts`; tests
`payouts.rules.spec.ts`, `off-portal-recorder.service.spec.ts`, `scratch-messenger.service.spec.ts`, real-PG
`test/scratch-payouts.e2e-spec.ts` + `test/scratch-tds.e2e-spec.ts`):
- **Q2 — blank "Export code" on a multi-file card.** A row whose "Export code" is blank for a card with **more than one
  membership** is REFUSED: "This card has been in more than one payment file — fill in the Export code (it was in
  PAY-x, PAY-y)." (every status). A card that was in exactly one file still works without it. Checked right after the
  card / ref / amount / NONE checks, before any transition.
- **Q3 — bank returns are written RETURNED.** `RETURNED` is its own status word (it was a FAILED synonym before; no new
  synonyms were added — `RETURN`, `REVERSED` are "not understood"; `REJECTED`/`FAIL`/`FAILURE` stay FAILED). Only a
  RETURNED row turns a PAID card back (PAID → FAILED, reason required; 194R `onBankReturn` voids the register row; the
  card is payable again). A plain FAILED row on a PAID card (with or without a reason, named or blank export code that
  resolves to the paid file) is REFUSED: "card is paid — write RETURNED if the bank sent the money back". RETURNED on a
  card still EXPORTED reads as FAILED (nothing was paid yet); on a FAILED card it is "already done". The preview lists
  EVERY return in full (`returns`, like `corrections`) — the screen shows them in their own box with the returned UTR.
- **Q4 — UTR checks** (PAID rows, incl. corrections). The UTR is normalised (spaces removed, upper-case) before every
  check and save. REFUSED when: not ≥ 6 letters/digits (letters and digits only); the same UTR is on another PAID row of
  the file (every such row refused); the UTR is already recorded for a DIFFERENT card of this tenant as a live payment
  (a PAID card's `utr`, any campaign, compared with spaces removed / upper-case, or a membership whose outcome is PAID);
  or it is the UTR of a payment the bank RETURNED for this same card. Migration `20261203100000_scratch_payout_export_card_utr`
  (additive): nullable `utr` on `ScratchPayoutExportCard` + index `(clientId, utr)`; set with the outcome — PAID / a
  correction keep the paid UTR, a RETURN keeps the returned UTR on that membership (`COALESCE(existing, card's UTR)`),
  EXPORTED → FAILED leaves it null. No backfill (no prod data); `scratch_cards.utr` of live PAID cards is checked too.
  Every part re-runs the checks under its locks. ⚠️ Known edge: a FAILED → PAID correction on a membership that was
  itself RETURNED overwrites that membership's returned UTR with the new one (the returned UTR stays in its AuditLog).
- **Q5 — "Paid on" dates.** No refusal any more for a future date (only the 2015-04-01 floor stays). The preview carries
  `dates` = counts + ₹ per paid day and per Indian FY (IST), and a warning per row whose paid date is BEFORE its payment
  file's creation day (IST — for a correction, the file it FAILED in) or AFTER today (IST). The screen shows this box
  directly above the Apply button (red when there is any warning); it never blocks.
- **Q6 — error report for a failed part.** One problem card still fails its WHOLE part (as before), but the refusal is
  structured: `ScratchPartProblemError {problems: [{cardNumber, reason}]}` (thrown by the 194R recorder — ambiguous
  portal outlet code (only that outlet's cards), card not paid-and-unrecorded, live register row already there, register
  row not created, card changed — and by B2's conditional transitions, which name the cards whose card row or membership
  did not change). The result's `parts[i]` = part number, EVERY row number, `problems: [{rowNumber, cardNumber, reason}]`;
  each not-applied row carries `part` + `problemCard` and says either "THIS card stopped part i of N: <reason>. Fix it,
  then upload the same file again" or "… could not be saved because of <card> (row r): <reason>. This row itself is
  fine". The downloadable workbook ("Download error report") has columns Part / Problem card and a second sheet "Parts
  not saved" (part, all its rows, problem card, row, reason) — every string cell through `aoaToSheetSafe`.
- **Q7 — FAILED → PAID correction needs no reason.** Applies like any PAID (amount, valid UTR per Q4, paid date); still
  listed in the preview as "Correction: was FAILED in PAY-x (…), now PAID" (+ " — reason: …" when one was written). The
  "two unreconciled exports" refusal stays when the card sits in a newer OPEN file.
- **Q9 — "ready to pay" = what a payment file takes.** Overview tiles (and per club) count APPROVED + NONE/FAILED +
  `amountPaise IS NOT NULL` + UPI, exactly the export's claim; "approved, no UPI" also requires an amount. APPROVED cards
  with no amount get their own tile `noAmount` + a red list "Approved but no amount — cannot be paid" (card numbers).
  Note: the DB CHECK `scratch_cards_issued_complete` already forbids an ISSUED card without an amount, so this list is a
  belt-and-braces display that should always be empty (proven in the e2e by lifting the CHECK in the throwaway DB).
- **Q10 —** if the post-import "voided outside scratch" flagging throws, the result says (`voidedOutsideError`, also in
  the 194R lines + message, red on screen): "The 194R voided-outside check could not run — <reason>. Open Payments to
  re-check." (never log-only).
- **Q11 —** on the Payments screen, next to every "voided outside scratch" card (the per-card list opens itself when a
  card needs attention): "If you re-add this prize in Off-portal payments, start the narration with SCRATCH <card number>
  so scratch can find it later."
- **DB pool (checked 2026-12-03):** `PrismaService` builds `new Pool({ connectionString: DATABASE_URL })` with no `max`
  ⇒ node-postgres default **10 connections per API instance**. One import confirm holds 1 (the try-lock transaction for
  the whole confirm) + 1 (the current part transaction) + short single queries / the voided-outside transaction on a
  third — ≤ 3 at peak, and only one import per campaign runs at a time ⇒ safe; no code change.

**As built (owner decision 2026-12-03 — the result file is applied IN THE BACKGROUND through the existing Downloads /
exports pipeline, scratch-only variant).** No new infra / IAM / env; the engine, processor, claim, contract, Downloads
screen, deploy workflows and shared caps are unchanged. ⚠️ Two shared LIST files gained one line each (owner-approved,
additive): `api/src/exports/kinds/index.ts` (registers `SCRATCH_EXPORT_KINDS`) and
`api/src/exports/worker-feature-modules.ts` (adds the worker-only `ScratchPayoutsWorkerModule`).
- **Confirm** (`POST …/payouts/import/confirm`, still multipart file + preview `fileSha256`) ⇒ **202**
  `{importId, exportRequestId, background: true, message}`. In one per-campaign serialisation (advisory xact lock
  `scratch_payout_import_confirm`): refuse with the plain 409 "already running" while an apply of the campaign is QUEUED
  (while its ticket can still start — 60 min; see A below) / RUNNING (heartbeat < 5 min) or holds the import try-lock; store the file in OUR storage + the one
  `ScratchPayoutImport` per file (as before); write the **apply TICKET** = this confirm's IMPORT AuditLog row
  (`metadata.background = 'scratch-payout-apply'`, clientId, campaignId, fileSha256, fileName, reUpload,
  `ticketExpiresAt` = +60 min, `exportRequestId`); then `ExportsService.request(user, 'scratch-payout-apply', params)`.
  Preview stays in-request.
- **Kind `scratch-payout-apply`** (`api/src/scratch/payouts/scratch-payout-apply.kind.ts`; always heavy; roles
  `GIFSY_ADMIN`; label "Scratch payout result", summary "<campaign code> · <file name>"). `parseParams` (pure) requires
  `{campaignId, importId, fileSha256, ticketId}` + an assumed GIFSY_ADMIN. The run (`ScratchPayoutsService.
  runBackgroundApply`) re-checks the module flag, the assumed GIFSY_ADMIN and the tenant; takes the campaign's import
  try-lock for the WHOLE run (holder tx timeout 55 min, inside the worker's 60-min task); **binds the ticket single-use**
  (THIS user + tenant + campaign + import + file; first binding only within 60 min; once bound to an export request only
  that request — a retried attempt — may run it); reads the stored file and checks its sha; then applies the parts with
  the SAME `applyImport` / `applyPart` (no logic fork). So the generic `POST admin/exports` can never start an apply:
  forged / re-used / another admin's / expired ticket ⇒ the request FAILS with a plain message, nothing applied.
- **Between parts** the run re-reads ITS export request: not RUNNING with the claim token it started with (taken over /
  stopped) ⇒ it stops cleanly, the rest is listed "Not applied — the background apply stopped before part N … upload the
  same file again", state STOPPED (per-row idempotency keeps the data right).
- **Progress** on the ticket row (`newValues`: state QUEUED → RUNNING → DONE / STOPPED / NOT_STARTED, partsTotal,
  partsDone, partsFailed, applied, rowsInFile; at the end `result` = the screen summary without row lists) ⇒
  `GET …/payouts/imports/:importId/progress` (status from the ExportRequest + those fields; `finished`; `error` = the
  request's plain refusal). The overview carries `activeImport` so a page reload re-attaches (any admin's import).
- **Result workbook** (Downloads, the requester): "Summary" (file, rows, parts saved / not saved + their problem cards,
  applied counts + amounts, already done / refused / not applied / no status, CREDITED, reconciled files, 194R lines,
  voided-outside, paid-on per day / FY + date warnings), "Applied" (every applied row), "Not applied" (every refused /
  already-done / no-status / part-not-saved row with the reason, part and "this card stopped its part" — the Q6 error
  report). Cells formula-safe (stream writer).
- **Limits**: `PAYOUT_IMPORT_MAX_ROWS` = **50,000** (≈ 7.4 MiB as Excel saves it — under the shared 10 MiB upload cap and
  the 15 MB proxy limit; ≈ 7 min on Cloud SQL by the bench above); payment FILES stay ≤ 10,000 cards. Preview / result
  lists on screen: first **500** each (skipped, no status, corrections, returns — `…Truncated` flags; counts complete);
  every row is in the result workbook. `ScratchPayoutImport.skippedRows` keeps the latest upload's not-applied list,
  **bounded to 2,000 rows** (refused / part-failed first; `skipped` = the complete count) since the 2026-12-03 audit (J).
- **Worker DI**: `ScratchPayoutsWorkerModule` = `ScratchPayoutsService` + `ScratchPayoutHook → ScratchOffPortalRecorder`
  (Prisma / Storage from the worker's @Global modules; `ExportsService` = the worker's throwing stub; NOT
  `ScratchPayoutsModule` — controllers + messenger). The apply path never sends a message: CREDITED is only QUEUED in
  each part; the API's 30 s messenger drain sends it. `afterCommit` (off-portal presence cache) only clears the worker's
  own cache — so the API clears ITS cache for the tenant when `importProgress` sees the apply finished (H, below); other
  API instances still see a new client's first register row within the cache's 60 s TTL (as documented).
- **Local dev**: `EXPORTS_RUNNER=inline` runs the same kind in-process (e2e `test/support/scratch-payout-background.ts`
  drives the real ExportsService → inline runner → processor → kind).
- **Two audit edge fixes (2026-12-03)**: (a) the "UTR the bank RETURNED for this same card" refusal also reads the card's
  AuditLog history (`payout-import:bank-return` rows' `oldValues.returnedUtr`) — a later FAILED → PAID correction
  overwrites the membership's UTR, so the membership alone could forget it; (b) the tenant-wide UTR checks are atomic
  across campaigns: each part takes `pg_advisory_xact_lock(hashtext('scratch:utr:<clientId>'))` before the UTR lookup,
  held to its commit (lock order: payouts lock → redemptions → UTR lock → register lock).
- **Background-apply audit fixes (two independent audits, 2026-12-03)** — `scratch-payouts.service.ts`
  (`runBackgroundApply` / `bindTicket` / `importProgress` / `applyImport`), `scratch-apply-stop.ts`,
  `scratch-messenger.service.ts`; real-PG proofs in `test/scratch-payouts.e2e-spec.ts` ("A:" … "I:" cases):
  - **A — ticket window enforced on the FIRST start.** The confirm binds `exportRequestId`, so the window is checked for
    the bound request too: a run whose ticket is still QUEUED must start before `ticketExpiresAt` (60 min), else it is
    refused "This apply did not start within 60 minutes of confirming — nothing was applied. Upload the file again." and
    the ticket ends NOT_STARTED (a delayed old file can never pay a card a newer file marked FAILED). A NEW request is
    bound only to a QUEUED ticket (NOT_STARTED / RUNNING / DONE / STOPPED ⇒ "already started"); the bound request with a
    NOT_STARTED ticket is refused with its stored reason. `activeImport` counts a QUEUED request while its ticket can
    still start (not the engine's 15 min) and a re-queued part-way run (ticket RUNNING) while touched within 60 min; a
    request whose ticket is missing / ended never counts.
  - **B — retries never re-apply.** Every per-card audit row carries `ticketId` (+ `paidAfterCredited`, `notes`,
    `exportCreatedDay`). A retried request whose ticket is DONE / STOPPED REBUILDS the workbook — Applied rows from this
    ticket's audit rows (looked up by card id), the summary from the ticket's `result`, Not-applied from the ticket's
    stored list (`notAppliedRows`, ≤ 2,000, + `notAppliedTotal/Truncated`) plus every other file row this ticket did not
    apply — nothing is applied again. A ticket still RUNNING (crashed run) RESUMES: the rows it applied before count as
    "applied by this confirm" (not "already done"), its saved parts + running totals (`parts`, `agg` on the ticket) carry
    on, failed parts are retried.
  - **C — honest states.** An error after any saved part ends STOPPED with "stopped part-way (…). N cards already applied
    stay applied — upload the same file again…" (NOT_STARTED only when nothing was saved; a DONE / STOPPED ticket is never
    overwritten). A run that finds the import try-lock held waits up to 3 min (polling) for the run it replaces to stop
    between parts; still held ⇒ a never-started (QUEUED) ticket ends NOT_STARTED with the old 409 text, anything else is
    refused "Another run of this apply is still applying … This attempt made no further changes." (ticket left to the
    lock holder). `importProgress`: once `partsTotal` is set the ticket's state / counts / reason win over the request's
    error; DONE + request FAILED ⇒ "All parts applied; the report file could not be written — open Payments for the
    summary". FE: "k of N parts saved · X cards updated" whenever `partsTotal` is set; "nothing was applied" only for a
    QUEUED / NOT_STARTED ticket with zero parts (`nothingApplied`, `progressHeading`, `progressErrorText`).
  - **D — stuck runs surfaced.** `importProgress.issue` and overview `applyIssue` (the campaign's latest ticket, last 7
    days): DID_NOT_START (QUEUED past its window — finished, nothing applied) / INTERRUPTED (RUNNING with a stale
    heartbeat or a QUEUED re-queue waiting > 2 min — "restarted automatically"; or its request ended — "could not be
    restarted, upload the same file again"). Both kick the Downloads worker through the runner's public `kick()`
    (resolved via ModuleRef, once a minute per instance) — the engine is unchanged.
  - **E — lock robustness + time budget.** The lock-holding transaction runs `SET LOCAL idle_in_transaction_session_timeout
    = 0` and `SET LOCAL statement_timeout = 0`; an error ending it after the ticket is DONE / STOPPED is logged, not
    fatal. Before each part (from part 2) the run stops cleanly (STOPPED, "the background job's time limit was near")
    when < 3 min remain of a 55-min budget from the run's start — or from the PROCESS start on a Cloud Run job
    (`CLOUD_RUN_JOB`), whose 60-min task timeout counts from there.
  - **F — shutdown.** `scratch-apply-stop.ts` listens for SIGTERM / SIGINT (once; re-raises if it is the only listener so
    the default exit is kept) and the run stops between parts (STOPPED, "the background worker is shutting down"); the
    engine then releases the request and its retry REBUILDS the report (B).
  - **G — UTR lookup.** Writers store the normalised UTR, so the PAID-card half compares `c.utr = ANY(…)` directly; new
    additive migration `20261203120000_scratch_cards_paid_utr_idx` = partial index `scratch_cards ("clientId", utr) WHERE
    "payoutStatus" = 'PAID' AND utr IS NOT NULL` (⚠️ not expressible in schema.prisma — never drop it in a generated
    migration). The membership half uses the existing `(clientId, utr)` index.
  - **H — presence cache.** `importProgress` clears the API instance's Off-portal presence cache for the tenant when it
    sees the apply DONE / STOPPED.
  - **I — CREDITED at ₹0.** The messenger re-reads the paid total under the redemption row lock; still ₹0 ⇒ FAILED (as
    before) AND `creditedNotifiedAt` is cleared (only if no other CREDITED message of the redemption is QUEUED / SENT),
    so a later payment of the redemption queues the message once; paid meanwhile ⇒ sent with that total.
  - **J — caps.** `paidAfterCredited` (+ `paidAfterCreditedTotal`) and failed parts' `rowNumbers` (+ `rowNumbersTotal`)
    capped at 200 on the ticket / progress / screen; 194R note lines at 50 (+ "… and N more"); not-applied lists bounded
    as above. Counts are always complete; the workbook lists every row.
  - **K — role at run time.** Before applying (not for a rebuild), the requester must still be an ACTIVE `GIFSY_ADMIN` in
    the database, else "The person who started this apply is no longer an active Gifsy admin — nothing more was applied."
  - **L — wording.** A row naming an export where the card FAILED while it was paid from another reads "the card was
    already paid from PAY-x" (no time order implied).
- **Background-apply re-check fixes (2026-12-03, second pass)** — supersede the matching parts of A / B / D / E / F
  above. Real-PG proofs: `test/scratch-payouts.e2e-spec.ts` "re-check 1 + 5", "re-check 1", "re-check 2", and the
  extended "F + B" / "E" cases; unit proof `api/src/scratch/payouts/scratch-apply-stop.spec.ts`.
  - **1 (MONEY) — a crashed run never resumes on top of a newer file.** The engine reclaims a stale RUNNING request with
    no age limit (`exports-claim.ts`), so the resume is guarded on our side. (a) `bindTicket`, ticket RUNNING (resume):
    refused when ANY newer apply ticket exists for the campaign (`createdAt` after this one) OR the run's start
    (`startedAt`, else the ticket's start window) is more than 60 min ago ⇒ the ticket ends **STOPPED** with "This apply
    was interrupted and a newer file was confirmed (or the 60-minute window passed) — nothing more was applied. Upload the
    file again to apply the rest."; the report is rebuilt from what it applied (request READY, the reason first in the
    summary; the rebuilt summary is kept on the ticket). The same refusal applies when such a reclaim finds another run
    holding the import lock. (b) `activeImport` also counts a RUNNING ticket whose request is not beating (QUEUED, or
    RUNNING with a stale heartbeat) while it may still resume (within 60 min of its start) — returned with
    `interrupted: true`; a second confirm then gets the 409 "An earlier payment result import for this campaign was
    interrupted and may still resume (for up to 60 minutes after it started). Wait for it to finish or for that window to
    pass, then upload your file again — nothing from your file was applied." The D issue text says "can no longer
    resume (more than 60 minutes since it started)" past the window (never "restarted automatically").
  - **2 — stop checks before the FIRST part too.** The time budget, the shutdown flag and the claim are checked before
    every part including part 1; a stop before anything from this confirm was applied ends **NOT_STARTED** with "The
    background apply did not start (<reason>) — nothing was applied. Upload the file again." (request FAILED). A resumed
    run that already saved parts ends STOPPED as before.
  - **3 — resume / rebuild totals from audit rows.** Each saved part of a background apply writes ONE audit row in its
    own transaction (`entityType 'ScratchPayoutImport'`, action UPDATE, `metadata.source = 'payout-import:part'`,
    `ticketId`, `part`; `newValues` = part, rows, redemptions, applied, CREDITED queued, RECONCILED codes, 194R
    recorded / paise / voided / no row / notes ≤ 50 + total). A resumed run and a rebuild take the saved parts + the
    194R / CREDITED / notes / reconciled aggregate from these rows (`savedParts`), so a part committed just before a
    crash (progress write lost) is counted; tickets without such rows fall back to the stored progress.
  - **4 — part numbering after a resume** continues from the highest part number used (saved part rows + stored parts,
    incl. failed ones) + 1 — never a repeated "part 3"; `partsTotal` = that number + the parts still to run.
  - **5 — honest rebuild rows.** A rebuild with no stored not-applied list (the run ended without its final write)
    re-classifies the file against the cards now: rows are labelled already done / refused (with the reason) / no status;
    only a row that would still apply keeps "stopped part-way before this row". The summary counts (already done,
    refused, two exports, no status, not applied) follow.
  - **6 — stop flag.** `scratch-apply-stop.ts` installs ONE listener per signal per PROCESS (the listener carries a
    `Symbol.for` marker; another module copy — jest files, hot reload — adopts its state instead of adding listeners).
    The flag is the time of the last signal and is scoped per run: a run stops for a signal after it started or within
    30 s before (the worker is on its way out); a run starting later in a process that survived the signal (another
    listener handled it without exiting) is not stopped. Unchanged: alone ⇒ removes itself and re-raises (default exit);
    with the exports worker's / Nest's handler ⇒ only sets the flag.

### 5.2b UPI correction (M5, 1b)
`POST /campaigns/:id/outlets/:outletId/upi-correction {newUpiId, reason}` — GIFSY only, reason ≥ 5 chars. In one
transaction: lock the outlet row; **refuse (409) while any card of the outlet is EXPORTED** ("in payment file
PAY-x — import its result first"); validate with the backend UPI rule reused from
`api/src/partner/dto/partner.dto.ts:47` (`/^[a-zA-Z0-9._-]{2,}@[a-zA-Z][a-zA-Z0-9]{1,}$/`, exported as a shared
constant from that DTO file — no behaviour change there); partial unique on `upiKey` ⇒ 409 if another outlet has
it; update `upiId/upiKey`, `upiCaptureMethod=GIFSY_CORRECTION`, correction fields; refresh `upiIdSnapshot` on the
outlet's redemptions whose cards are not PAID; AuditLog (old → new, reason). PAID cards keep the UPI they were paid
to (on the membership row).

### 5.2c Gifsy edit / delete of an unpaid redemption (owner-approved 2026-12-15) — `api/src/scratch/redemptions-admin/`
TENANT-SCOPED, money-adjacent + destructive (dual audit done 2026-12-15). Routes (ScratchFeatureGuard, `@Roles('GIFSY_ADMIN')`,
service re-checks `assumed === true` + tenant; works after switch-off / end date like payments):

| Method · path | Behaviour |
|---|---|
| `GET /campaigns/:cid/redemptions/:rid/manage` | what the dialogs show: redemption (ref, outlet, full mobile, cards, club, `outletProgress`, rep, `deleted`), `locked` + `lockedMessage` + `paymentFiles`, `impact` (scratched cards + ₹, approved cards + ₹, rejected, `bindingCleared`, `upiCleared`), `deletePreview.lines` (the exact confirm lines), `outletMapping`, `upiCorrection` |
| `POST …/delete {reason, requestId}` | ONE transaction, soft delete (below) |
| `POST …/edit {reason, requestId, mobile? , outletId? \| outletCode? \| newOutletName+newOutletBeat?}` | ONE transaction; then the new link (if any) is sent after commit |

**Role matrix:** assumed GIFSY_ADMIN only. GIFSY_STAFF / un-assumed Gifsy (400 "assume a brand") / CLIENT_ADMIN / MIS /
SALES / ZONAL_ADMIN ⇒ refused (403). Another tenant's campaign or redemption ⇒ 404 (HTTP e2e through the real guards).

**When (lock rule):** only while NO card of the redemption is in a bank payment file — no card EXPORTED / PAID / FAILED,
no UTR / paidAt, no `scratch_payout_export_cards` row ever; any 194R / off-portal trace (offPortalPaymentId,
tdsRecordedAt, tdsVoidedAt, `scratch_tds_events`) refuses separately (194R is only written by a PAID import, which this
never reaches — never "undone" here). Allowed after the outlet scratched and after HO approved / rejected. Message:
"Locked — card(s) already in payment file PAY-<code>-<seq> (<IST date>). …". The Transactions row shows "Locked — in a
payment file" instead of the buttons.

**Reason** 5–500 characters, required; stored on the change row + AuditLog; shown in card history (visible to the rep
and managers). **Idempotency:** client `requestId` (one per opened dialog), unique per (campaign, actor) on the change
row together with a `payloadHash` — the same id + same payload ⇒ the first result (`replayed:true`); the same id with a
different payload ⇒ 409. The replay lookup runs only after the tenant / campaign / redemption load.

**Delete** (soft — `scratch_redemptions.deletedAt/deletedById/deleteReason`; a hard delete would break the ref
sequence `SC-<code>-<count+1>`, which keeps counting deleted rows on purpose): the cards go back to the rep who gave them
(HELD, holder = the rep, no redemption / slot, unscratched, no approval) and their drawn values go back to the pool
(`drawnCount` + zone tallies decremented under the denomination lock — a re-given card is drawn AGAIN); the outlet is
rebuilt from what remains (order-independent): no live redemption left ⇒ cases 0, cards 0, club + bound mobile cleared
(+ the UPI its link gave, unless it was a Gifsy correction); else cases = the largest remaining `casesAfter`, cards = their
sum; every link token of the redemption gets `revokedAt` (the page says NO_LONGER_VALID); QUEUED, not-yet-attempted
messages ⇒ FAILED "deleted by Gifsy" (in-flight ones are counted and said); change row + AuditLog. **No message to the
outlet** (owner decision pending — one hook, `outletNotice`, is the only place it would go).

**Edit — mobile:** the redeem checks (format, staff-mobile refusal, one mobile per outlet incl. the uploaded mobile, the
per-mobile card cap); refused when the outlet has OTHER live redemptions (one mobile per outlet); the outlet's bound
mobile moves; a new link hash (source `GIFSY_EDIT`), every older one revoked; queued link messages cancelled; a
LINK_RESEND to the new number — EXCEPT when the campaign is not live or the outlet already scratched every card
(`linkNotSent: CAMPAIGN_CLOSED | ALL_SCRATCHED`: "Mobile updated. No link sent — …"). The reply's message is built after
the send (never claims a send that failed); the change row first stores the link as PENDING (`linkPending`) — a replay
during the send (or after a crash before the outcome was stored) reads the outbox rows' REAL status and says "being sent —
not known yet; check delivery before pressing Resend" while any is still in flight, never a false "not sent" (amber on
screen). No message to the old number (owner decision pending; same hook).
**UPI on a mobile edit — OWNER DECISION 2026-12-15:** a mobile change CLEARS the UPI that was entered through THIS
redemption's link (outlet `upiId / upiKey / upiCaptureMethod / upiCapturedAt` and the redemption's `upiIdSnapshot /
upiCapturedAt`; progress UPI_CAPTURED ⇒ LINK_SENT), so the new link asks the new number's owner for UPI before
scratching (the normal not-yet-confirmed path). "Through this link" = the same test delete uses: the outlet UPI equals the
snapshot, was captured by the outlet (QR / MANUAL) at the very same instant as this redemption's capture. A UPI the outlet
already had (an earlier link) or a Gifsy correction is KEPT (outlet uploads carry no UPI in this module). On a move +
mobile change it is cleared, never moved; it comes off the old outlet only when no other live redemption of it uses it.
Said before Save (`mobileEditUpiNotice`: "The UPI ID entered through the old link (ma***ed@ybl) will be cleared; the new
number will be asked for UPI.") and in the result ("… was cleared …"), masked like the outlet page.
**Edit — outlet:** by outlet id / typed ID / a new no-ID outlet (name + beat, mapping ON) — checked for the ORIGINAL
rep exactly as at redemption (mapping reach, "mapped to another ISR", "already in the list", once-only rule over LIVE
redemptions of the shop incl. same-shop group + ID twins, the redemption excluded), one club per outlet, the per-outlet
cap; a new outlet is created as the redeem submit would (`createdByUserId` = the rep's login, `mappedSalesUserId` =
`mappingForNewOutlet`); the cases delta + cards move (old outlet rebuilt as above); the UPI the outlet gave moves with
it when the target has none, refused when the target has a different UPI. **Cases are never editable** — delete and redo.
UPI: the existing Payments → UPI correction (§5.2b), linked from the dialog.

**Locks (one order, deadlock-free):** campaign FOR SHARE → outlet-upload advisory lock SHARED → **payouts writer lock**
`pg_advisory_xact_lock(hashtext('scratch:payouts:<cid>'))` (the SAME lock export / result import / UPI correction take
first — so an export and a delete can never both win; "not in a payment file" is re-checked inside) → the outlet +
mobile advisory keys of every outlet / mobile involved, plus the once-only shop keys when that switch is on (the redeem
submit's key strings, ONE sorted order; re-verified under the lock) → the redemption row FOR UPDATE → its cards FOR UPDATE
→ outlet row(s) FOR UPDATE → the club's denominations FOR UPDATE (draw undo). The outlet page's UPI capture and the
Gifsy UPI correction also take redemption row(s) BEFORE the outlet row.

**Stale outlet links (re-audit 2026-12-15):** the outlet page resolves the link, then — under the redemption row lock
(FOR UPDATE for the UPI write, FOR SHARE for a reveal, keyed or not) — re-checks that the link it came in on is STILL the
redemption's link and the redemption is not deleted; otherwise NO_LONGER_VALID (deleted / revoked by a Gifsy edit) or
REPLACED (a staff resend). So a capture or reveal on the old link can never land after a mobile edit / delete committed.
Same-key reveals are serialised by an advisory lock on (redemption, key) (real-PG race fix 2026-12-15 — pre-existing).
The messenger re-checks `deletedAt` at send time and records a cancelled row instead of sending; the delete's "already on
the way" count says those MAY still go out (if past that check).

**"Can be given cards again"** is said only when true: with "one redemption per outlet" on and the shop (outlet, same-shop
group, name + beat twin) still holding a live redemption, or the outlet's remaining cards at its club's per-outlet cap,
the confirm and the result say why it cannot (`impact.redeemAgainBlocked`).

**Approvals after a delete:** a card can be re-issued under a NEW redemption. A single decision carries the
`redemptionId` the approver saw (required in the request body) and the approvals UPDATE matches
`c."redemptionId" = <expected>` (single and Excel import) — a mismatch is reported as "This card was re-issued after a
delete — reload approvals." and never decided.

**Consumers that exclude deleted redemptions** (`LIVE_REDEMPTION` / `r."deletedAt" IS NULL`): reports `where()` (list,
export, transactions, history, unclaimed), dashboard (`scopeSql`, `redWhere`, zones, not-in-list, unzoned), risk flags,
delivery-problem ids, the rep's allocation balances, outlet messages list + Send-now, the outlet-upload twin warning, the
redeem once-only check, the per-mobile cap, "My redemptions", Resend / Get link (refused), the redeem replay of a reused
form (refused). Card-level consumers (approvals, payment export, card counts) need nothing — the cards are detached.

**Card history:** `scratch_redemption_changes` rows (GIN on `cardIds`) give the trail steps `REDEMPTION_DELETED`
("Deleted by Gifsy: <reason>", the card went back to <rep>; the deleted redemption's REDEEMED step is rebuilt from the
snapshot) and `REDEMPTION_EDITED` (change lines), and All-actions feed types of the same names with a `note`.

### 5.3 Public — `ScratchPublicController` `/v1/public/scratch` — `@Public()`, `@SkipThrottle()`
Every handler resolves `sha256(token)` → redemption → tenant, and applies `isCampaignLive` incl. the tenant's
`scratchCards` flag (owner: module off ⇒ links stop).
| Method · path | Behaviour |
|---|---|
| `GET /:token` | **read-only (M6 — link-preview crawlers must not change anything)**. Unknown ⇒ 404 `{state:'INVALID'}`; rotated ⇒ `{state:'REPLACED'}`; **stopped by Gifsy (redemption deleted, or an older link after a Gifsy mobile change — `deletedAt` / `scratch_link_tokens.revokedAt`) ⇒ `{state:'NO_LONGER_VALID', message:'This link is no longer valid.'}`, and every POST ⇒ 410 `details.state:'NO_LONGER_VALID'`** (§5.2c); closed / module off ⇒ `{state:'CLOSED'}`. Returns `{clientSlug, campaign:{name, productLabel, gradient, termsUrl, payoutPromiseText, live}, outletCode, outletName, maskedMobile, club, cardCount, gridSize:6, progress, upi:{present, maskedUpi, locked}, revealed:[{slot, amountPaise}]}` — only revealed amounts |
| `POST /:token/opened` | called by the page on the outlet's first explicit action ("Continue"): sets `firstOpenedAt` once and `outletProgress=OPENED` if still LINK_SENT (conditional update) |
| `POST /:token/upi {upiId, method:'QR'\|'MANUAL', acceptTerms:true, acceptConsent:true}` | live; UPI validated with the shared backend regex (above) **and** `isValidUpiId`; outlet already has a UPI ⇒ must equal it (locked); otherwise `UPDATE scratch_outlets SET upi_id=…, upi_key=… WHERE id=$ AND upi_key IS NULL` (conditional — two tabs can't race), P2002 on the partial unique ⇒ 409 "this UPI belongs to another outlet"; sets redemption `upiIdSnapshot`, `outletProgress=UPI_CAPTURED`. Failed attempts increment `publicAttempts`; ≥ 10 ⇒ 429 for that token |
| `POST /:token/reveal` | live; UPI present (fixes S11); `UPDATE scratch_cards SET revealed_at=now() WHERE id = (SELECT id … WHERE redemption_id=$ AND revealed_at IS NULL ORDER BY slot LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING slot, amount`; **0 rows while unrevealed cards remain (another tap holds the lock) ⇒ one short retry, then return the current revealed list** — never a 500, never two slots for one tap; none left ⇒ full revealed list (idempotent). Last slot ⇒ conditional `SCRATCHED` + amount WhatsApp guarded by `amountMessageSentAt IS NULL` |
Throttling: behind the Next rewrite `req.ip` is one value for every outlet (the 2026-11 shared-bucket incident), so
an IP bucket would be shared. Hence `@SkipThrottle` + per-token DB counter + 128-bit tokens. A token-keyed throttler
would change the shared `IdentityThrottlerGuard` (⚠️P, not approved).

### 5.4 DTOs
class-validator DTOs in `api/src/scratch/dto/`. Responses never include `linkTokenHash`, OTP codes, full UPI IDs
of other outlets, or unrevealed amounts to any SALES role.

---

## 6. Messaging

`ScratchMessenger` (T, `api/src/scratch/scratch-messenger.service.ts`) — the only place the module sends:
- **Sender (M2a):** all WhatsApp and SMS go from **Gifsy's global sender**. WhatsApp uses the platform's single
  integrated number, read by `Msg91Service.sendWhatsappTemplate` from `MSG91_WHATSAPP_NUMBER`
  (`msg91.service.ts:208-209`; when unset the code falls back to a hard-coded number its comment calls "the
  Deoleo-integrated number"). **Build check (Q4/Q6 gate, read the deploy config only, never a secret):** both
  deploy workflows must set `MSG91_WHATSAPP_NUMBER` explicitly. Today (verified) prod
  `.github/workflows/deploy.yml:270` sets it in `--set-env-vars` to the **same** value as the fallback, and
  `deploy-staging.yml` does **not** set it (staging uses the fallback). ⚠️ Whether that number is Gifsy's is
  **not established** — see §11 OQ-15. SMS sender ID comes from the DLT template configured in MSG91 (no code
  parameter).
- **WhatsApp:** `NotificationsService.sendTrackedWhatsappTemplate({clientId, eventKey:'scratch.<kind>', phone,
  templateName, bodyValues, secretValues:[link]})` (`notifications.service.ts:418`) — returns `{error}` instead of
  throwing and writes a MessageDeliveryReceipt when receipts are enabled. It passes **no `languageCode`**, so the
  send uses `'en'` (`msg91.service.ts:210`); templates are registered in English. **Link = plain text in the body
  (M2b)** — a body variable, no URL button, no shared sender change.
- **SMS:** `Msg91Service.sendSms(phone, dltTemplateId, vars)` (`msg91.service.ts:459`) **already sends to any
  10-digit number** — no user lookup — so no new sender is built (v2's "+2h non-user sender" is dropped). Wrapped in
  try/catch (it throws on provider error). The module refuses to send an SMS whose link does not start with
  `settings.sms.link.registeredUrlPrefix` (FAILED, "link domain not DLT-registered"). **Outlet name in SMS (owner
  2026-12-16, every scratch client — platform-wide approved):** a DLT variable mapped to `outletName` gets
  `smsOutletName` (redeem.rules.ts) — over 30 user-perceived characters (grapheme clusters; an emoji / Hindi syllable
  is never split) ⇒ the first 27 + `...` (ASCII, GSM-7). WhatsApp, screens and Excel keep the full name.
- **OTP:** `Msg91Service.sendOtp` (§4.2).
- **Templates** from `campaign.settings` (D20), validated at save; switch-on refuses with the missing list.

Loudness rules (owner "no silent pass-through"; fixes D0/X6):
1. Pre-flight: `isWhatsappConfigured()` false ⇒ `NOT_CONFIGURED` (msg91 would log-and-return null silently); phone
   not `^\d{10}$` ⇒ `INVALID_RECIPIENT` (msg91 would silently skip — `msg91.service.ts:227, 485`).
2. **Outbox:** every message is first a `ScratchMessage{status:QUEUED}` row written in the business transaction
   (redemption, resend, rotation, approval decision, payout import); after commit the messenger sends and updates
   it. Every attempt ends as SENT / FAILED / NOT_CONFIGURED / INVALID_RECIPIENT with provider id and scrubbed error.
3. Redeem / resend / approve / import responses return per-channel outcomes; red banner on any failure, success
   toast only on real success.
4. **Counters + lists:** dashboard and transactions/unclaimed show per channel the last status, and counters for
   **failed**, **never sent** (QUEUED older than 2 min — a crash after commit) and **waiting** (an APPROVED/CREDITED
   message whose condition isn't met yet). A Gifsy "send now" re-drives QUEUED/FAILED rows; for link kinds it
   rotates the link (the token is never stored).
5. Kinds and timing:
   - LINK (after submit), LINK_RESEND (new link, OQ-7), AMOUNT_REVEALED (after the last reveal).
   - **APPROVED (M9, OQ-6):** once per redemption, sent when **no card of the redemption is PENDING** and ≥ 1 is
     APPROVED, **with the approved total** — **even after campaign close and even if the outlet never scratched**
     (owner; the v2 deferral until reveal is removed). Guarded by `approvalNotifiedAt`.
   - **CREDITED (M9, OQ-6):** once per redemption, sent only when **no card is PENDING approval** and **every
     APPROVED card is PAID or FAILED** with ≥ 1 PAID, carrying the paid total. Guarded by `creditedNotifiedAt`.
     Until then it is counted as "waiting" with the reason ("2 cards pending approval", "1 card unpaid"). A FAILED
     card paid later does not trigger a second message (once per redemption) — it is listed as "paid after the
     credited message" (§11 OQ-17).
     **As built (owner 2026-12-03, Q8):** the total is read at SEND time; a CREDITED message whose paid total is ₹0 at
     send time (every paid card RETURNED after it was queued) is never sent — the messenger marks it FAILED "nothing is
     paid any more (bank return after queuing)" (before the WhatsApp-configured check, so the reason is the real one) and
     it shows under "Outlet messages not sent" (Send now re-sends it once a card is paid again; Send now already refuses
     while nothing is paid). "Paid after the credited message" (import preview flag, result list and the overview list)
     is measured against the message's actual SENT time (`MIN(sentAt)` of the redemption's SENT CREDITED message), not
     `creditedNotifiedAt` (the queue time) — a card paid while the message was still queued is inside its total, so the
     list and the message never disagree.
   - Approved/credited still go after switch-off/end (OQ-9, M9). Body values come from the DB, never a sheet.

---

## 6A. 194R recording via the off-portal payments register (B5, OQ-5 / OQ-5b, **B1 ⚠️ approved**)

Owner decisions: each **paid** prize is written into the existing off-portal payments register (which feeds 194R by
outlet code), counted **when paid**; scratch rows carry **"TDS method pending"** instead of the register's automatic
GROSS_UP for incentives (`off-portal-payments.service.ts:452-453`) until Phase 2 applies the client's method;
outlet PAN resolved like the register's own upload. All register columns below were checked against
`api/prisma/schema.prisma` (`OffPortalPaymentUpload` 2449, `OffPortalPayee` 2470, `OffPortalPayment` 2489).

### 6A.1 When
Inside the same DB transaction as `POST …/payouts/import/:id/confirm`, for every card the import moves to PAID.
Nothing is written at draw, approval or export time; unpaid, rejected and failed cards never reach 194R.

### 6A.2 PAN / payee resolution (fixes the review's "KYC'd outlets put under no-PAN")
Same rules as the register's upload (`off-portal-payments.service.ts:218-231, 347-361`), via a helper **extracted
from `analyse()`** (behaviour-preserving, ⚠️P under B1): `resolvePortalOutlets(db, clientId, outletKeys)` → per key
the matching portal `Outlet`s (case-insensitive) with `partner {id, panNumber, businessName, ownerName}`.
- 0 matches ⇒ not on portal: `onPortalAtUpload=false`, `portalPan=null`, flag `NEW_PAYEE`.
- 1 match ⇒ `onPortalAtUpload=true`, `outletCode` = the portal's spelling, `portalPan = normalisePan(partner.panNumber)`
  unless `isNoPanCell`; flag `PORTAL_PAN_USED` when present.
- \> 1 match (codes differing only in case) ⇒ **the confirm is refused** for the whole import with the register's
  own wording ("matches N portal outlets that differ only in upper / lower case — fix the outlet codes first").
- `filePan = null` (scratch collects no PAN); `panNumber = portalPan`; no PAN ⇒ flag `NO_PAN` (counts under
  `offPortalNoPanKey`, exactly as the register).
- The register's other upload warnings (DUPLICATE, POSSIBLE_DUPLICATE, PAID_ON_PORTAL, PORTAL_UNPAID,
  REPLACES_TDS_ENTRY, fund-opening flags) are **not** computed for scratch rows: scratch prizes are never paid
  through the portal or recorded as legacy TDS markers, and the card-level idempotency below replaces duplicate
  detection. `supersedesOffPlatformEntryId = null`. Stated in the preview, not silent.

### 6A.3 What is written (tenant = the campaign's `clientId`)
| Register table · column | Value |
|---|---|
| **OffPortalPaymentUpload** (one per scratch payout import with ≥ 1 PAID row) | `clientId`; `fileName` = `scratch:<campaignCode>:<import fileName>` (≤ 255); `fileKey` = the stored payout-import file key; `fileSha256` = the import's sha; `rowsInFile` = data rows in the import file; `recordedCount` = PAID cards recorded; `skippedCount` = rowsInFile − recordedCount; `totalPaise` = Σ recorded; `acknowledged` = `{"SCRATCH_PRIZE": n, "TDS_METHOD_PENDING": n}`; `uploadedById` = importing Gifsy admin. Id stored on `ScratchPayoutImport.offPortalUploadId` |
| **OffPortalPayee** | only when `onPortalAtUpload=false` (as the register does): `createMany({skipDuplicates})` with `clientId, outletCode, outletCodeKey, name` (= ScratchOutlet.name ?? outletCode), `phone` (= outletMobile), `upiId` (= paid UPI), `createdById`. An **existing** payee is not overwritten (deliberate difference from the register, which refreshes non-blank columns — a scratch import must not replace details an admin entered) |
| **OffPortalPayment** (one per PAID card) | `clientId`; `uploadId`; `rowNumber` = the card's row number in the payout import sheet (header = 1); `outletCode` / `outletCodeKey` (ScratchOutlet.outletCodeKey, same `outletKeyOf` rule); `outletName` (= ScratchOutlet.name ?? outletCode — the column is non-null); `onPortalAtUpload`; `phone` = outletMobile; `filePan` null; `portalPan`; `panNumber`; `bankAccountNumber`/`ifsc` null; `upiId` = UPI paid to; `amountPaise` = card amount; `paymentDate` = 00:00 IST of the import's paid date (`istDayStartInstant`); `utr`; `payoutStream` = `INCENTIVE`; `paymentMode` = `CASH`; `period` = `YYYY-MM` (IST month of the paid date); `narration` = `SCRATCH <cardNumber> · <redemption ref> · <export code> · UTR <utr>` (the tag M8 relies on); `tdsSection` = `SEC_194R`; **`tdsMethodology` = `NULL` ("TDS method pending")**; `flags` = `["SCRATCH_PRIZE","TDS_METHOD_PENDING", …resolution flags]`; `supersedesOffPlatformEntryId` null; `createdById` = importing admin |
| **ScratchCard** | `offPortalPaymentId`, `tdsRecordedAt = now()`; **ScratchTdsEvent** RECORDED |
After commit: `invalidateOffPortalPresence(clientId)` (`off-portal-payments/off-portal-presence.ts:26`) — the payout
statement skips the register read for clients cached as having no rows.

### 6A.4 The shared "TDS method pending" change (⚠️P B1 — minimal, Deoleo/Bajaj byte-identical)
Every consumer of `OffPortalPayment.tdsMethodology` was grepped (api + platform):
| Consumer | Today | Change |
|---|---|---|
| Migration | `tds_methodology` NOT NULL | DROP NOT NULL + scope CHECK (§2.1). Existing rows untouched |
| `off-portal-payments.service.ts:452-459` (upload analyse) | INCENTIVE/GIFT 194R ⇒ GROSS_UP | **unchanged** — the register's own uploads keep writing a method |
| `off-portal-payments.service.ts` list (≈863) + export (≈954-961) | `DEDUCT ? … : 'Borne by the client (gross-up)'` — a null would wrongly read "gross-up" | null ⇒ **"TDS method pending (scratch prize — set in Phase 2)"** |
| `OFF_PORTAL_CATEGORY_LABEL` (same file, ≈90-101) | flag labels | + `SCRATCH_PRIZE`, `TDS_METHOD_PENDING` labels (additive; flags on existing rows unchanged) |
| `platform/src/app/admin/off-portal-payments/page.tsx:245` · `platform/src/lib/off-portal-payments.ts:36,92` | `=== 'DEDUCT' ? 'Deduct' : 'Gross-up'`; type `string` | null ⇒ "Method pending"; type `string \| null` |
| `tds/tds-194r.shared.ts:547-580` (194R base, Source 4) | reads section/stream/mode, **not** the method; INCENTIVE cash ⇒ `cashPaise` (client-borne formula) | selects `tdsMethodology`; pending rows **count exactly as now** (base + threshold, cash bucket) and are also passed to `offPortalSink` with `methodPending: true` (new optional field on `OffPortal194RItem`) |
| `tds/tds.service.ts:577-586, 687-717` (194R report rows) | note "Includes ₹X paid off-portal in full" | when any item is `methodPending`: extra note **"₹Y of it is scratch-card prizes whose TDS method is pending — the TDS shown for it is provisional (client-borne / gross-up figure) until the client's method is applied (Phase 2)"** + optional row field `offPortalMethodPendingPaise` + summary total. No pending rows ⇒ no note, no field ⇒ identical output |
| `tds/tds.service.ts:1097-1122` (194C report) | filters `tdsSection: 'SEC_194C'` | type-only (`?? policy` guard never hit — the CHECK forbids null on 194C) |
| `payments-report.kind.ts:235-259`, `payout-statement.helper.ts:234-249`, `payments-report.query.ts:117` | don't read the method | none |
Phase 2 ("apply the client's method") will be a single audited `UPDATE … SET tds_methodology=$m WHERE tds_methodology
IS NULL AND client_id=$c` plus the 194R recompute — not built now.

### 6A.5 Idempotency (a card is recorded at most once while live)
1. The card UPDATE to PAID is conditional (`WHERE payout_status='EXPORTED' AND off_portal_payment_id IS NULL`); only
   rows it changed get a register row.
2. Partial unique on `scratch_cards.off_portal_payment_id` + the narration carrying the card number.
3. ~~`ScratchPayoutImport @@unique([campaignId, fileSha256])` — same file ⇒ first result, nothing written.~~ (2026-12-02:
   per-row — a card the same file already changed is "already done"; one import at a time per campaign, §5.2a As built.)
4. Card status, register rows, ScratchTdsEvent and AuditLog commit or roll back together — per import PART (≤ 500 cards).

### 6A.6 Void on reversal (uses the register's existing void — no delete fallback)
The register already supports voiding (`voidedAt/voidedById/voidReason`, `off-portal-payments.service.ts:728-809`;
every consumer ignores voided rows). Its body runs in its own `$transaction`, so its core is **extracted** into
`voidOffPortalPaymentTx(tx, {clientId, id, actorId, reason})` (⚠️P under B1, behaviour-preserving: same withheld-TDS
note, same AuditLog `OFF_PORTAL_PAYMENT`; `void()` becomes a thin wrapper — existing specs must stay green). A
payout import moving a card PAID → FAILED (reason required) calls it inside the import transaction with reason
`Scratch bank return: <card> · <reason>`, then sets `tdsVoidedAt`, clears `offPortalPaymentId`, ScratchTdsEvent
VOIDED. A re-pay after a failure goes through a new export and writes a fresh register row. **The v2 delete
fallback and the "B5 checkpoint" are removed.**

**As built (B5a + audit fixes, 2026-12-02):** `voidOffPortalPaymentTx(tx, {clientId, id, actorId, reason}, opts?)` also
validates the reason (5–500 chars, trimmed) itself. Options for bulk/scratch callers (default behaviour of the register's
own `void()` is unchanged — it still throws Conflict on an already-void row): `alreadyVoidedOk: true` returns
`{voided:false, alreadyVoided:{voidedAt, voidedById, voidReason}}` instead of throwing — **use this for M8** (also covers a
row voided by someone else between the read and the write, so a bank-return import is never blocked); and
`prefetchedDeductions` from `prefetchVoidTdsDeductions(db, clientId, payments)` so a bulk import reads the FY's TDS
deductions once instead of per void. **Wording (owner-facing):** pending rows read "TDS method not yet recorded" — the
194R figure shown is the client-borne gross-up amount under the current formula (the audits showed it cannot change later,
because 194R incentive cash is always client-borne); Phase 2 should record these rows as GROSS_UP, like the register's
own upload (owner to confirm at Phase 2). A 194C register row without a method now fails the 194C report loudly.

**M8 — row already voided from the register UI:** if the card's register row already has `voidedAt` (an admin
voided it in Off-portal payments), the reversal treats the void as **done**: card → FAILED, `tdsVoidedAt` = that
`voidedAt`, ScratchTdsEvent ALREADY_VOIDED, and the import preview + result say **"194R row already voided in the
register on <date> by <name> (<reason>) — nothing more to void"**. It **never blocks** a bank-return import. The
reverse mismatch — a register row voided outside the module while the card is still PAID — is shown on the payments
screen and in the report as **"194R row voided outside scratch: N"** (ScratchTdsEvent VOIDED_OUTSIDE, detected by a
read-time join), never silently (§11 OQ-18 for the fix action).

**Loudness:** the import preview shows "194R: N prizes (₹X) will be recorded in Off-portal payments with TDS method
pending; M register rows will be voided; K already voided"; any register write failure aborts the whole confirm
with the reason (never a PAID card without its row). The payments screen and report show per card: recorded /
voided / already voided / voided outside / not yet paid.

**As built (B5b, 2026-12-02):** `api/src/scratch/tds/off-portal-recorder.service.ts` (`ScratchOffPortalRecorder`, bound
as `ScratchPayoutHook` in `ScratchPayoutsModule`) + pure rules `scratch-tds.rules.ts` + read-time status
`scratch-tds-status.ts`. onPaid/onBankReturn also take the register's per-client advisory lock
(`off-portal-payments:<clientId>`) and return plain-words `notes` that B2 adds to the import result (`tdsNotes`, also in
`message`, kept on the import's audit row so a re-apply shows them). Backstop: a live `SCRATCH_PRIZE` register row whose
narration already carries the card number refuses the confirm. VOIDED_OUTSIDE is read-time only (no event is written from
a GET); per-card statuses add PAID_NOT_RECORDED (paid before the recorder) and LIVE_NOT_PAID (defensive). Payments overview
`tds194R` (counts + per-card list, attention first); history Excel column "194R (Off-portal payments)" (head-office only)
+ About line "194R row voided outside scratch: N".

**Side effects accepted (pladisindia only):** rows appear in Off-portal payments, Fund Reconciliation, outlet
payout history and the 194R report (with the pending note). A PAID → FAILED void changes figures already seen
there (as for any register void).

---

### 6A.7 "Outlet beats + ISR mapping" — no-ID outlets and the 194R register (owner 2026-12-08; Pladis; switch `features.scratchOutletMapping`)

Only for clients with the switch ON; every other client is unchanged (no extra read, no NOID keys).

- **Record now.** A rep-added outlet with no Outlet ID is recorded in Off-portal payments under its internal reference
  `NOID-<ScratchOutlet.id>` (not on the portal, no PAN) so its 194R is never missed (`off-portal-recorder.service.ts`).
- **Carry over** (`scratch/tds/scratch-tds-carry-over.ts`) — when head office gives the outlet its real ID (outlet-list
  upload "New outlet ref"), or Gifsy marks it "same shop as X", its register rows + payee move to that ID in the SAME
  transaction (register lock; batched across the upload), one audit row per outlet with a full before-snapshot (rows,
  payee, actor role / assumed):
  - rows dated in the **current (open) financial year** are re-checked against the portal: on-portal, portal PAN,
    `panNumber = filePan ?? portalPan`, the register's PAN / payee flags and NAME_DIFFERS recomputed as its upload does;
  - rows of an **earlier financial year** are only re-keyed — their PAN / on-portal stay as recorded (that year's 194R
    is already worked out / filed and is **not** redone);
  - on every moved row the flags that described the OLD key's payments (DUPLICATE, POSSIBLE_DUPLICATE, PAID_ON_PORTAL,
    PORTAL_UNPAID) are dropped (they are kept in the audit snapshot);
  - no amount, section, method, date, UTR, void or TDS deduction is ever written; rows whose TDS method was already set
    (TDS worked out / deposited) are counted and shown loudly ("N rows (₹X) already had TDS worked out") — their past
    TDS is not recomputed; from now on they count under the linked PAN for every LATER calculation;
  - the portal ID matching 2+ portal outlets (codes differing only in case) ⇒ no PAN is linked, the NOID payee is kept,
    and the result says so in red.
- **Undo** (Gifsy, "Undo wrong ID" / "Undo same shop", reason required): reverses the latest carry-over from its snapshot,
  putting back exactly the fields the move wrote (key, code, flags; PAN / on-portal only on rows the move re-checked) —
  rows whose PAN was hand-fixed since are listed. Rows recorded since for that outlet move back to NOID; **later rows of a
  CLOSED financial year keep the PAN the wrong ID gave them** (the closed-year rule applies to undo too, owner
  2026-12-08) — they are listed loudly ("N last-year rows keep the PAN the wrong ID gave — correct a filed return
  manually if needed"). The payee under the ID is touched only when the move put OUR payee there (or the recorder created
  it for this outlet afterwards with exactly this outlet's details); the new outlet's payee is always re-created from the
  move's snapshot, never from the live payee — a payee changed since (e.g. the real shop's register upload) is left alone
  and said loudly. Rows left under the ID are reported. Refused while other new outlets are marked "same shop" as this
  outlet (undo theirs first).
- **Register upload guard.** An Off-portal payments upload row on an old `NOID-<id>` whose outlet now has its real ID
  (or is "same shop") is refused with the ID to use.
- **Quarterly returns.** The carry-over / undo result lists the financial years and quarters affected. A move touching an
  already-filed quarter changes only the payee / PAN linkage in the register — a correction return for that quarter, if
  needed, is a manual accounting step outside the platform.

### 6A.8 TDS method for scratch prizes — handed to a CENTRAL TDS system (owner 2026-12-08)

**Owner decision (2026-12-08):** the TDS method (Deduct / Gross-up) for scratch prizes is **not** decided inside the
scratch module. A scratch prize is an **incentive, in addition to the client's other benefit types**, and TDS should be
**one central system** that applies the client's selection across every benefit type (loyalty incentives, cash
redemptions, gifts, visibility, off-portal payments, scratch prizes) — not a scratch-only rule. That work is handed to
the TDS work stream (another session). The Phase 2 item "Apply client TDS method" is therefore **closed here** and
tracked there.

**State today (unchanged, prod-safe — nothing blocks Pladis go-live):**
- Each PAID prize is written to the off-portal payments register (§6A.1–6A.3) with `tdsMethodology = NULL`
  ("TDS method not yet recorded"); the DB CHECK `off_portal_payments_method_pending_scope` allows NULL only for
  194R · INCENTIVE · CASH. The 194C report fails closed if one ever appears (`api/src/tds/tds.service.ts` ~1139).
- The prize counts in the 194R base and ₹20,000/FY threshold as **cash** (`api/src/tds/tds-194r.shared.ts` ~580–596,
  `methodPending` on the item). `liability194R` never reads a row's method, so the TDS shown is the **client-borne
  gross-up** figure (10/90 with PAN, 20/80 without) — the 194R report row says so in a note
  (`tds.service.ts` ~716–730). The outlet is always paid the **full** prize.
- No-ID outlets are recorded under `NOID-<id>` and carried over when the ID is assigned (§6A.7).

**How the loyalty portal decides today (for the central design):** the Gifsy TDS settings screen holds a per-client
`tdsPolicy` (section + methodology), but it governs **visibility payouts only**. Incentive cash, cash redemptions and
gifts are **always GROSS_UP under 194R** (owner 2026-11-18, rule 12) — see `off-portal-payments.service.ts` ~700
(`INCENTIVE || GIFT ⇒ GROSS_UP, else policy.methodology`) and `tds-methodology.helper.ts` `deriveFrozenSection`.

**What the central TDS design must settle for scratch prizes (questions to put to the owner there):**
1. Is the method chosen per client once, or per benefit type (incentive / scratch / visibility / gifts)?
2. If Deduct applies to scratch prizes: the TDS comes off the prize only once the outlet crosses ₹20,000 in the FY
   for that client; the scratch payout export (`api/src/scratch/payouts/*`) must carry the **net** amount; the
   AMOUNT_REVEALED / CREDITED WhatsApp messages and the outlet page would show prize, TDS and net (template
   variables in `api/src/scratch/scratch.types.ts` `SCRATCH_TEMPLATE_TOKENS` have no TDS/net value today); the
   bank-result import's amount checks (`payouts/*.rules.ts`) compare against the net.
3. FY of a prize = the bank-file date (owner rule 19) — scratch payout files follow the same rule?
4. Backfill: existing pending (NULL) register rows get the method the central system decides (staging has some;
   production has none until Pladis goes live).

## 7. Frontend

Next.js here is v16 with breaking changes (`platform/AGENTS.md`): every FE lane reads the relevant guide in
`platform/node_modules/next/dist/docs/` before writing route/layout code.

### 7.1 Staff portal `/scratch` (T, new `platform/src/app/scratch/`)
Shell modelled on `platform/src/app/vendor/layout.tsx`: `RequireAuth allowedRoles=[SALES…, CLIENT_ADMIN,
MIS_USER, GIFSY_ADMIN]` (no GIFSY_STAFF — OQ-4; MIS read-only — OQ-10: Dashboard, Transactions, Reports, Unclaimed,
no action buttons), `Sidebar` + `NavBottom`, campaign picker (`?c=` + localStorage per viewer), `ScratchMeProvider`
from `GET /api/scratch/me`. Restyle (D24) via a scoped `.scratch-theme` wrapper — **no edits to `components/ui/*`**.
Amount cells for SALES render "Hidden until scratched" (server already masks — D1′ scope).

| Route | Roles | Built from |
|---|---|---|
| `/scratch` dashboard | all (MIS read-only) | `StatsCard`, `Card`, `Badge` — balances per club, pending links, messages failed / never sent / waiting, **cards held by removed users** (M3), UNZONED draws (HO/GIFSY/MIS) |
| `/scratch/allocate` | SALES (with downline), HO, GIFSY | `Tabs` (Allocate / Retrieve), `SearchableSelect` (team, self excluded; removed users with cards in a separate group), `Modal` confirm (retrieval text from the server: which levels drop, OQ-13), `DataTable` balances. Disabled with a "campaign closed" banner after close (OQ-14); head office + Gifsy keep it, with a note, while off / not started |
| `/scratch/redeem` | SALES holding cards (OQ-3) | stepper: outlet ID (lookup, format hint, "registered mobile ••••1234" when the list has one — M4) → mobile + OTP → cases → quote → submit → per-channel result + resend |
| `/scratch/transactions` | all (MIS read-only) | `DataTable` (cursor paging), filters, resend (new link), rotate link (GIFSY, POST) |
| `/scratch/setup/*` | GIFSY_ADMIN | campaigns, clubs (locked fields greyed once cards exist — M7) & bands (in-place) & caps, **cards** (form + Excel upload preview/confirm, batches with cancel — M7), outlets upload, templates & gradient (OTP template required), switch, zones |
| *1b* `/scratch/approvals` | HO, GIFSY | per-card approve/reject with "not in list" flag, Excel export/import with skipped-rows table |
| *1b* `/scratch/payments` | GIFSY | create export (POST) / open exports with re-download, UTR import (preview shows 194R rows, voids, already-voided, two-export conflicts), failures, 194R status column, **UPI correction dialog** (M5) |
| *1b* `/scratch/reports`, `/scratch/unclaimed` | SALES (team; **download buttons only for ZNM**), HO, GIFSY, MIS | |
API calls via `platform/src/lib/api-client.ts`; new `platform/src/lib/scratch.ts`.

### 7.2 Public outlet microsite `/sc/[token]` (T, new `platform/src/app/sc/[token]/`)
- Server component reads `x-tenant-slug` and the API's `clientSlug`; mismatch ⇒ `notFound()`. No session, no
  `RequireAuth`, no app chrome, no PWA. Route metadata `referrer: 'no-referrer'` (T) **and** the proxy response
  header `Referrer-Policy: no-referrer` for `/sc/*` (M5 — the token must not leak to T&C links or the CDN via
  `Referer`).
- The first screen renders from the read-only GET; the outlet's "Continue" tap calls `POST /opened` (M6).
- Steps: details → UPI (scan via `jsqr` dynamic import as `components/bank-or-upi-section.tsx` + `parseUpiFromQr` /
  `isValidUpiId` from `lib/upi-utils.ts`; typed entry with confirm field; locked if set) → two checkboxes with
  distinct ids (fixes X4), T&C link → 6-card grid, `cardCount` scratchable → `ScratchCanvas` (pointer events,
  `getImageData` every 8 px, 30 % ⇒ `POST /reveal`, then paints the returned amount; **amount not in the DOM
  before the response**) → confetti → congratulations with total + payout promise text (fixes X2).
- Near pixel-identical port of the old `/redeemption` + `/redeem` (D24 exempts the microsite); gradient and product
  label from settings (D23, fixes X5).
- Confetti: no new dependency preferred (≈ 60-line canvas burst in `components/scratch/confetti.ts`); if
  `canvas-confetti` is used it is pinned in `platform/package.json` + `@types/canvas-confetti`.
- States: INVALID, CLOSED (incl. module switched off), REPLACED ("use the latest message"), NO_LONGER_VALID ("This link
  is no longer valid." — Gifsy deleted the redemption / changed its mobile, §5.2c), ALREADY SCRATCHED,
  network error with retry.

### 7.3 Platform-wide FE touch points (⚠️P, D25-1/D25-2 approved; each with a regression test)
| File | Change |
|---|---|
| `platform/src/proxy.ts` | `PUBLIC_PATHS` += `'/sc/'`, `'/api/public/scratch/'`; `ROLE_ROUTES['/scratch']` = CLIENT_ADMIN + MIS_USER + sales roles + GIFSY_ADMIN; `Referrer-Policy: no-referrer` on `/sc/*` responses |
| `platform/src/components/auth/SessionExpiryGuard.tsx` | `shouldRedirectOnAuth` false for `pathname.startsWith('/sc/')` |
| `platform/src/lib/platform/client-config.ts` + `default-client-config.ts` | `FeatureFlags` += `scratchCards`, `scratchOnly` (defaults false) — covered by D25-1 (owner) |
| `platform/src/lib/tenant-features.ts` | `normalizeFeatures` maps the two keys with `bool(…, false)` |
| `platform/src/app/admin/layout.tsx`, `platform/src/app/sales/layout.tsx` | **M1:** read `GET /api/scratch/landing` (not `/admin/settings/features`, which 403s for MIS). Until it resolves, render the shell without the menu; `scratchOnly && role ∉ {GIFSY_ADMIN, GIFSY_STAFF}` ⇒ `router.replace('/scratch')`. **Fail closed:** on error, two automatic retries, then a "Couldn't load your workspace — Retry" screen instead of the full menus (a scratch-only user never sees them). **No "Scratch cards" sidebar entry** for mixed clients (owner — Phase 2). Tenants without the flag: identical nav once the call returns (regression test); see §11 OQ-16 for the error-path effect on Deoleo/Bajaj |
| `platform/src/lib/auth-client.ts` | `PORTAL_ROLES.scratch` — covered by D25-1. `getRoleHome` unchanged |
Backend: no change to `/sales/me` or `/admin/settings/features`; the landing endpoint is in the scratch module.

---

## 8. Security model

### 8.1 Outlet link token
- 128-bit random (`crypto.randomBytes(16)`) as 22-char base64url; DB stores **only** `sha256(token)`. Opaque, short
  enough for an SMS/WhatsApp body variable.
- Validity is not in the token: every use re-checks `isCampaignLive` incl. the tenant flag (D14, D15, module off).
- Resend / rotate **issue a new link** (POST only); the previous link shows "replaced" (OQ-7).
- Link host = the tenant's primary `ClientDomain` (fallback `<slug>.gifsy.in`): prod `https://pladisindia.gifsy.in/sc/<token>`,
  staging `https://uat-pladisindia.gifsy.in/sc/<token>`. Switch-on refuses if this prefix ≠
  `settings.sms.link.registeredUrlPrefix`. OQ-12: DLT link registration is on `gifsy.in`, expected to cover the
  `uat-` subdomain — **proved early with one real staging SMS** (§9.3a); if DLT rejects it, staging UAT is
  WhatsApp-only.
- `Referrer-Policy: no-referrer` on `/sc/*` (M5).

### 8.2 Value secrecy (fixes S4, S6; D1′ scope)
Value drawn and stored server-side at link-share. On the **outlet page** an amount appears only in the reveal
response and afterwards. **SALES roles (every rung) never receive an unrevealed amount** from any endpoint or
download; HO, Gifsy and MIS see amounts. The APPROVED message may carry the amount before the outlet scratches
(owner, M9). The outlet can't write any amount or status (only UPI + opened + reveal).
Message templates have two amount variables (`SCRATCH_TEMPLATE_TOKENS`): `totalAmount` ("₹1,250.00", sign included)
and `amountNumber` (owner-approved 2026-12-14 for Pladis `credit_scratch_pladis`, whose approved text already writes
"₹{{1}}": the same amount without the sign — Indian grouping, no decimals when whole, else 2: "1,250" / "250.50").
Both follow the same rule: refused in the link / link-resend templates (WhatsApp and SMS) at settings save and again
at send (`SCRATCH_AMOUNT_TOKENS`).

### 8.3 Authorisation & isolation
- Staff: real OTP login, JWT tenant pin, `ScratchFeatureGuard`, per-route role sets, downline scoping via
  `descendantSalesUserIds` (with `includeDeleted` **only** for retrieval scope and the removed-users tile — M3),
  service-level `clientId` filter, campaign loaded by (id, clientId).
- Approval and payment fields written only by HO/GIFSY endpoints (D11b); UPI correction GIFSY only (M5); edit / delete of
  an unpaid redemption assumed GIFSY_ADMIN only (§5.2c — not GIFSY_STAFF, HO, MIS, SALES, ZONAL_ADMIN).
- MIS_USER: GET-only on dashboard / redemptions / reports / unclaimed / landing (OQ-10); role-matrix unit test fails
  if any non-GET scratch route admits MIS.
- Setup GIFSY_ADMIN only (OQ-4); redeem SALES only (OQ-3); SALES Excel downloads ZNM only (D1′ scope).
- Public: token is the sole authority, single redemption scope, no listing, per-token counter, host↔tenant check,
  tenant flag check, read-only GET.

### 8.4 Audit
AuditLog inside each state-changing transaction; public actions with `actorId=null` and
`metadata:{source:'outlet-link', redemptionId}`; ScratchMessage for every send. No PII in logs (masked phones).

---

## 9. Test plan

### 9.1 Unit (api jest, platform vitest)
- `pickDenominations` property tests (§3.5, incl. top-ups); entitlement calculator; zone resolution (UNZONED);
  token mint/hash; `isCampaignLive` (IST boundaries relative to `new Date()`, tenant flag off ⇒ false); setup
  validators (cap ≤ 6, band order, in-place band edits, club identity lock once cards exist, card-creation lines and
  Excel rejects, batch cancel only when all IN_POOL, outlet-ID format, card prefix, OTP template required at
  switch-on); upload parser (case-insensitive dupes, mobile normalisation + reject — M4); card-number generator;
  balance maths incl. **OQ-13 path reversal** (caller on path / not on path / pool operator / re-parent in between ⇒
  no negatives); messenger loudness (QUEUED → final statuses, NOT_CONFIGURED, INVALID_RECIPIENT, throw ⇒ FAILED,
  SMS prefix check, "never sent" after a simulated crash); APPROVED/CREDITED rules (M9: no PENDING left; APPROVED
  after close with amount; CREDITED waits for PENDING and unpaid).
- Services with mocked Prisma: SALES can't allocate outside downline or to self; manager retrieves from a removed
  rep (M3); allocation/retrieval refused after close (OQ-14, by role — 2026-12-24); M4 mobile mismatch refused at send-otp and submit;
  HO approves but can't set up or redeem; GIFSY_STAFF refused on setup; MIS GET-only role matrix; SALES never get
  unrevealed amounts, non-ZNM SALES get 403 on xlsx; approvals/payouts work after close; un-assumed GIFSY refused;
  flag off ⇒ 404 staff and CLOSED public; landing endpoint answers for MIS and for flag-less tenants.
- **B2:** export claims only NONE/FAILED + APPROVED + UPI; second concurrent export gets none of the same cards;
  re-download doesn't change state; import state transitions (all allowed + every refused case of §5.2a incl. the
  two-unreconciled-exports flag); M5 correction blocked while EXPORTED, conflict on another outlet's UPI.
- **B5 / B1 ⚠️:** register rows carry every real column (§6A.3) with PAN resolved (0 / 1 / >1 portal matches, PAN /
  no-PAN); `tdsMethodology` null + flags; re-import writes nothing; PAID → FAILED voids via the extracted
  `voidOffPortalPaymentTx`; M8 already-voided treated as done and reported, never blocking; register write failure
  aborts the confirm. **Shared-code regression:** existing off-portal upload / void / list / export specs and the
  194R/194C report specs unchanged and green; a new spec proves a client with **no** pending rows gets
  byte-identical 194R output (no note, no new field), and one with pending rows gets the provisional note.
- FE vitest: `normalizeFeatures` defaults; `shouldRedirectOnAuth('/sc/x')` false; proxy PUBLIC_PATHS / ROLE_ROUTES /
  Referrer-Policy; admin + sales layouts: redirect only when `scratchOnly`, MIS uses landing (not features), error ⇒
  retry screen not menus, flag-less tenant nav identical; off-portal page shows "Method pending" for null;
  ScratchCanvas maths; microsite never renders an amount before reveal; GET render never calls `/opened`.
- `rtl-suite-load-flakes` guidance for component tests.

### 9.2 DB-backed integration (`api/test/scratch-concurrency.e2e-spec.ts`, `test/support/disposable-postgres`)
Harness of `wallet-reversal-concurrency.e2e-spec.ts`: two reps × same outlet; same mobile × two outlets; 50 parallel
redemptions on one club; card creation racing a draw; batch cancel racing an allocation; allocation vs redemption;
**same idempotency key from two tabs of one user (one redemption) and from two users (two redemptions)**;
switch-off racing a submit; double reveal (SKIP LOCKED + retry ⇒ one slot per tap); double UPI capture; double
approve; **two concurrent exports**; payout import twice (same sha) ⇒ one register row per card; two concurrent
retrievals. Migrations apply cleanly on current develop; partial uniques + CHECKs (incl. the register's new
method-pending CHECK) present (schema-guard spec).

### 9.3 Playwright (`platform/e2e`, `npm run e2e`)
Storage states from `e2e/setup/auth.setup.ts` with FIXED_OTP on a scratch test tenant seeded by an e2e fixture,
never `gifsy_dev`:
- `scratchGifsy`: setup → **cards by form and by Excel** → outlet upload → switch on; batch cancel.
- `scratchManager` (SALES_ASM) / `scratchRep` (SALES_ISR): allocate, redeem with OTP, scoping; retrieve after a
  re-parent (counts right — OQ-13); retrieve from a removed rep (M3).
- `scratchHo` (CLIENT_ADMIN): lands on `/scratch` for a scratch-only tenant; no Redeem; 1b approvals after close.
- `scratchMis` (MIS_USER): **lands on `/scratch`** (M1), read-only, forged POST 403.
- `scratchPublic`: full `/sc/<token>` flow; link-preview style GET leaves `firstOpenedAt` empty; module switched off
  ⇒ CLOSED; other-tenant host 404; `Referrer-Policy` header present.
- Unhappy: OTP wrong ×3, cap exceeded, cases decreased, mobile ≠ list mobile (M4), mobile bound elsewhere, UPI of
  another outlet, provider dormant ⇒ red banner, allocation after close refused.

### 9.3a Local environment (owner decision) — **working**
Local dev/test DB = the laptop's test-only Postgres (`postgresql-x64-15`) on **:55432**, database
**`gifsy_scratch_dev`** — never `gifsy_dev`. **Status (plan §0, P0.1 ✅):** connection configured in the gitignored
`api/.env`, **all 150 existing migrations applied** with `prisma migrate deploy`, Prisma client generated locally,
own `node_modules` (clean `npm ci`). F1 adds the scratch migrations on top. The disposable-Postgres concurrency
harness (§9.2) points its admin URL at the same :55432 server. No new instance anywhere; staging/prod get the
tables through normal migrations.
**Early SMS check (OQ-12):** as soon as the owner shares the DLT template IDs, one real SMS with a
`https://uat-pladisindia.gifsy.in/sc/…` link is sent to a staff phone (via the MSG91 dashboard by the owner, or
`test-message` once the module is on staging); result recorded in the plan. Failure ⇒ WhatsApp-only staging UAT.

### 9.4 Regression (Deoleo/Bajaj unchanged)
- Full `bash scripts/gates.sh` (one suite at a time).
- Existing proxy / SessionExpiryGuard / tenant-features / admin + sales layout tests green; flag-less tenant gets
  identical nav, landing, redirects.
- Existing e2e projects (`clientAdmin`, `sales`, `salesManager`, `gifsy`, `partner`, `mis`) on local and staging
  (Bajaj staging tenant; Deoleo smoke for the shared proxy / session-guard / layouts).
- OtpPurpose: login, scheme consent and redemption OTP flows re-run after the enum migration.
- Staging: `clients.features` for deoleo/bajaj has no scratch keys; scratch routes 404; landing returns false/false.
- **Off-portal register / 194R (B1 ⚠️):** existing off-portal specs green; Deoleo/Bajaj off-portal list + export +
  194R/194C report outputs compared before/after the migration on staging (identical); a scratch payout import on
  staging writes rows only for `pladisindia`.
- **Deploy config:** `MSG91_WHATSAPP_NUMBER` explicitly set in both workflows before Q4/Q6 (M2a check, §6).

---

## 10. Work packages

Lanes: max 4 agents at once (16 GB laptop; targeted specs `--maxWorkers=2`; the orchestrator runs the full gate).
All code in worktree `feat/scratch-cards`; nothing pushed without the owner's go.

| WP | Plan ID | Files (new unless marked ✎ edit) | Depends on | Lane | Hours |
|---|---|---|---|---|---|
| WP-F1 Schema + module skeleton | F1 | ✎`api/prisma/schema.prisma`; migrations `…_otp_purpose_scratch`, `…_scratch_cards` (tables, CHECKs, partial uniques incl. export membership); `api/src/scratch/scratch.module.ts`, `scratch-feature.guard.ts`, `scratch.types.ts`, `campaign-live.ts` (incl. tenant flag); `landing.controller.ts`; ✎`api/src/app.module.ts`; schema-guard spec | — | A | 3.5 |
| WP-F3 Platform FE touch points | F3 (⚠️P D25) | ✎`proxy.ts` (+Referrer-Policy), ✎`SessionExpiryGuard.tsx`, ✎`client-config.ts`, ✎`default-client-config.ts`, ✎`tenant-features.ts`, ✎`app/admin/layout.tsx`, ✎`app/sales/layout.tsx` (landing endpoint, fail-closed, no sidebar entry), ✎`auth-client.ts`; `app/scratch/layout.tsx` shell; tests | — (‖ F1; landing endpoint contract frozen here) | B | 4.5 |
| WP-F4 Gradient/branding | F4 (T, D23) | settings DTO part of W1; `app/sc/[token]/theme.ts` | F1 | C | 1 |
| WP-W1 Campaign setup | W1 | `api/src/scratch/setup/*` (campaign, clubs with identity lock + in-place bands/caps, switch-on checks incl. OTP template + DLT prefix), FE `app/scratch/setup/campaigns/*`, `…/clubs/*`, `…/templates/*` | F1, F3 shell | A | 6 |
| WP-W2 Outlet upload | W2 | `api/src/scratch/outlets/*` (parser incl. mobile normalisation — M4, preview/confirm, KYC auto-link, lookup), FE `app/scratch/setup/outlets/*` | F1 | C | 5.25 |
| WP-W3 Cards + draw | W3 | `api/src/scratch/draw/pick-denominations.ts` (+ property spec incl. top-ups), `draw.service.ts`, `cards.service.ts` (form + **Excel preview/confirm**, batch cancel — M7), FE `…/setup/cards/*` | F1 | A (after W1) | 7 |
| WP-W4 Allocate/retrieve | W4 | `api/src/scratch/allocation/*` (per-card `allocPath`, OQ-13 reversal, removed-user retrieval — M3, OQ-14 block, self-exclusion, idempotency re-check), balances, FE `app/scratch/allocate/*`, removed-users tile | F1 | C (after W2) | 9 |
| WP-W5 Redeem + messaging | W5 | `api/src/scratch/redeem/*` (OTP + M4, entitlement, submit tx with idempotency re-check + P2002 replay), `scratch-messenger.service.ts` (outbox, text links, reuse `sendSms`), resend/rotate POSTs, `api/test/scratch-concurrency.e2e-spec.ts` | F1, W3 draw signature | D | 8 |
| WP-W6 Microsite | W6 | `api/src/scratch/public/*` (read-only GET, `/opened`, conditional UPI + shared regex, reveal SKIP LOCKED + retry, tenant flag check); FE `app/sc/[token]/*` (no-referrer), `components/scratch/*` | F1, F3 | B (after F3) | 9 |
| WP-W7 Staff screens | W7 | FE `app/scratch/page.tsx`, `redeem/*`, `transactions/*`, `lib/scratch.ts`; MIS read-only; SALES masking; failed / never-sent / waiting counters; UNZONED | W4, W5 contracts | B + D (split) | 9.25 |
| Q1 Integration + gates | Q1 | fixes | all W | orchestrator | 4.5 |
| Q2 E2E + runtime | Q2 | `platform/e2e/scratch*/`, ✎`playwright.config.ts`, seed fixture | Q1 | orchestrator + 1 | 6.5 |
| Q3 Audits | Q3 | dual (public link + OTP), dual (money: draw/caps/cards), UI/UX lane | Q2 | 3 auditors | 8 (6 wall) |
| Q4 Staging | Q4 | deploy + runtime + Deoleo/Bajaj regression + `MSG91_WHATSAPP_NUMBER` check | Q3, owner push OK | orchestrator | 4 |
| Q5 UAT | Q5 | fixes | Q4, I2–I8 data | — | 4 |
| Q6 Prod + pilot setup | Q6 | release, `pladisindia` flags + domain, data load | owner go | — | 4 |
| WP-B1 Approvals | B1 | `api/src/scratch/approvals/*` (+ Excel), APPROVED message rule (M9), FE `app/scratch/approvals/*` | 1a merged | A | 6 |
| WP-B2 Payments | B2 | `api/src/scratch/payouts/*` (export POST + membership + state machine, import matching + two-export flag, M8 handling, **UPI correction — M5**), FE `app/scratch/payments/*` | B1 | B | 9.5 |
| WP-B3 History report | B3 | `api/src/scratch/reports/*` (ZNM-only SALES downloads, masked), FE `app/scratch/reports/*` | 1a | C | 4 |
| WP-B4 Unclaimed | B4 | `api/src/scratch/reports/unclaimed*` (never-sent visible), FE `app/scratch/unclaimed/*` | 1a | C | 2 |
| WP-B5a Register shared change ⚠️P | B5 (B1 ⚠️) | migration `…_off_portal_tds_method_pending`; ✎`off-portal-payments.service.ts` (extract `resolvePortalOutlets` + `voidOffPortalPaymentTx`, labels, list/export wording); ✎`tds-194r.shared.ts`, ✎`tds.service.ts` (pending note/field), ✎194C type guard; ✎FE off-portal page + lib; regression specs | 1a merged (‖ B1) | D | 3.5 |
| WP-B5b Scratch 194R recorder | B5 | `api/src/scratch/tds/off-portal-recorder.service.ts` (§6A.2–6A.6) + specs; called from B2 confirm | B2, B5a | D | 4 |
| B6 Gates + dual money audit (+ shared-register dual audit) | B6 | — | B1–B5 | orchestrator | 7 |
| B7 Staging + prod | B7 | — | owner go | orchestrator | 4 |

Parallelism (1a): Block 1 = F1 ‖ F3 (‖ F4 after F1) ≈ 5 h. Block 2+3 = {W1 → W3} ‖ {W2 → W4} ‖ {W6 → W7 half} ‖
{W5 → W7 half} ≈ 14.5 h (longest lane W2 5.25 + W4 9). Then Q1–Q6 serial. 1b: {B1} ‖ {B3 → B4} ‖ {B5a} → B2 →
B5b → B6 → B7.

**Hour reconciliation (v3, after the design review + owner decisions):**
| | v2 | v3 | Change and cause |
|---|---|---|---|
| F1 | 3 | 3.5 | export membership + per-card path + outbox/QUEUED + correction fields; landing controller |
| F3 | 4 | 4.5 | M1 landing endpoint + fail-closed retry screen (+0.75); Referrer-Policy (+0.25); no mixed-client sidebar entry (−0.5) |
| W1 | 5.5 | 6 | M7 club identity lock + in-place band/cap edits (replaces full replace); OTP template required at switch-on |
| W2 | 5 | 5.25 | M4 list-mobile normalisation + rejects + conflict rows |
| W3 | 6.5 | 7 | M7 card creation by denomination+count incl. Excel upload (+1, owner), batch cancel (+0.25); separate pool/budget logic gone (−0.75) |
| W4 | 6.5 | 9 | OQ-13 original-path retrieval (+1.5, owner); M3 removed-user retrieval + tile (+0.75); OQ-14 block, self-exclusion, idempotency re-check (+0.25) |
| W5 | 7.5 | 8 | outbox / never-sent (+0.75), M4 (+0.25), idempotency re-check + P2002 replay (+0.25); text-link body (−0.25); reuse `sendSms`, no new sender (−0.5) |
| W6 | 8 | 9 | read-only GET + `/opened` (M6), no-referrer, reveal SKIP LOCKED + retry, conditional UPI + shared regex, tenant flag (+1) |
| W7 | 8.5 | 9.25 | counters (failed / never sent / waiting), removed-users and UNZONED tiles, SALES masking |
| Q1 / Q2 | 4 / 6 | 4.5 / 6.5 | more surfaces and e2e scenarios (M1 MIS landing, M3, M4, OQ-13, OQ-14, Referrer-Policy) |
| B2 | 6 | 9.5 | B2 export POST + membership + state machine + import matching (+2); M8 (+0); M5 UPI correction (+1.5, owner) |
| B3 | 3.5 | 4 | ZNM-only masked downloads (D1′ scope) |
| B5 | 4 | 7.5 (3.5 + 4) | B1 ⚠️ shared "method pending" change (+3, owner); real-column mapping + PAN resolution + void extraction (+0.5) |
| B6 | 6 | 7 | dual audit extended to the shared register / 194R change |
| others | | = | F4, Q3–Q6, B1, B4, B7 unchanged |
- **1a task hours:** F1 3.5 + F3 4.5 + F4 1 + W1 6 + W2 5.25 + W3 7 + W4 9 + W5 8 + W6 9 + W7 9.25 + Q1 4.5 + Q2 6.5 +
  Q3 8 + Q4 4 + Q5 4 + Q6 4 = **93.5 agent-hours** (v2 85.5; **+8**).
  **Wall-clock (Phase 0 + 1a):** Phase 0 5.5 + foundations 5 + build 14.5 + Q1 4.5 + Q2 6.5 + Q3 6 + Q4 4 + Q5 4 +
  Q6 4 = 54 h; + 20 % buffer 10.8 ⇒ **≈ 65 h** (v2/plan ≈ 62 h; **+3 h**).
- **1b task hours:** B1 6 + B2 9.5 + B3 4 + B4 2 + B5a 3.5 + B5b 4 + B6 7 + B7 4 = **40 agent-hours** (v2 31.5; **+8.5**).
  **Wall-clock:** max(B1 6, B3+B4 6, B5a 3.5) 6 + B2 9.5 + B5b 4 + B6 7 + B7 4 = 30.5 h; + 20 % 6.1 ⇒ **≈ 37 h**.
  (v2's "≈ 38 h" was task hours + 20 % with no lane credit; on that same serial basis v3 would be 48 h. The 37 h
  figure assumes B5a runs in parallel with B1 and B3/B4.)
- **Both phases:** ≈ 102 h wall-clock (v2 ≈ 100 h); +16.5 agent-hours in total.

---

## 10A. Changes after v3 during the build (owner decisions — plan §2 is authoritative)

- Scratch dashboard lives at **`/scratch/dashboard`** (`/scratch` and `/scratch/setup` redirect); admin/sales layouts show a
  placeholder until the landing check answers; Gifsy roles skip the check in /admin; `/scratch` added to `lib/return-to.ts`.
- Outlet upload: rows sharing a list mobile are **rejected** (not warned); confirm takes the file again (SHA-checked) — no
  stored parsed rows.
- Switch-on: APPROVED / CREDITED templates are warnings, not blockers.
- Outlet page: two separate checkboxes; a closed campaign shows only "closed" (no summary).
- Card batch cancel: allowed **only until the campaign is first switched on** (marker: `redemptionOn` now or a
  `ScratchCampaign` audit row with `redemptionOn: true`); limits 200 lines / 1,000 Excel rows / 2,00,000 cards / ₹1,00,000
  per card. Pool operators = GIFSY_ADMIN + CLIENT_ADMIN; pool→deep allocation records hops through every manager.
- **Value draw (supersedes §3's "must-serve" rule, owner 2026-12-01):** random slot per block — each amount's quota in
  each block of size ΣT/T[a] lands at a crypto-random position decided when the block is reached (see
  `draw/pick-denominations.ts` header); zone deviation < 2 cards (≤3 amounts) / < 3 (4–6), accepted by the owner;
  campaign totals exact.
- **Retrieval after re-parent (refines OQ-13):** via the deepest common live manager ("meeting point") or the pool, with
  per-hop kinds, so Received − Allocated = Held + Self-redeemed for everyone.
- **Upload vs redemption:** redemption takes the campaign's outlet-upload advisory lock SHARED; confirm holds it
  EXCLUSIVE (option B).
- Flag-off scratch routes answer 404 "Scratch cards are not switched on for this brand."
- W5 contract: mint tokens via `public/link-token.ts`, write `bodyVarsRef.linkTokenHash`, reset `publicAttempts` on
  rotation, drain QUEUED AMOUNT_REVEALED outbox rows.
- **Real delivery status for outlet messages (owner 2026-12-01, staging finding):** `ScratchMessage.status = SENT` only
  means MSG91 *accepted* the request. Every screen now shows an **effective status** from
  `redeem/scratch-delivery-status.ts`: scratch row + its shared `MessageDeliveryReceipt` (read-only, ONE batched
  `clientId`-scoped read per list; SQL `LEFT JOIN … AND d."clientId" = $clientId` for the dashboard counters and the
  "link not delivered" filter). SENT + receipt QUEUED/SENT ⇒ "Sent — waiting for delivery report"; DELIVERED ⇒
  "Delivered"; READ ⇒ "Read"; receipt FAILED ⇒ "Failed — Not delivered: <scrubbed reason>" (counts as failed + a
  problem + Needs attention). Other statuses unchanged.
  **SMS** now writes its own receipt (module-local copy of `scheme-notify`'s pattern: QUEUED receipt + fresh 32-hex crqid
  → `sendSms(…, { crqid })` → SENT / FAILED; eventKey `scratch.link` / `scratch.linkResend`) and stores `receiptId`;
  WhatsApp already did via `sendTrackedWhatsappTemplate`. Both obey the shared `DELIVERY_RECEIPTS_ENABLED` gate (OFF on
  staging and prod today) — while it is off no receipts exist. `amountMessageSentAt` still marks the send attempt. No
  schema change; shared notifications code (incl. the webhook) untouched.
  **Audit fixes (2026-12-01):**
  - *Not-delivered survives receipt retention.* The shared 90-day retention job deletes receipts; a "not delivered" must
    not turn back into "Sent". `persistDeliveryFailures` copies a terminal FAILED receipt onto the scratch row
    (`status FAILED`, `error "Not delivered: <scrubbed reason>"`, guarded `updateMany … where status='SENT'`,
    tenant-scoped, one write per distinct reason, never throws). Runs after the batched receipt read in the
    list / export / redeem views and the dashboard counters, plus an hourly cross-tenant sweep in `ScratchMessenger`
    (`sweepDeliveryFailures`: join `d."clientId" = m."clientId"`, batch 1,000) for rows nobody opens. A persisted row
    (`FAILED` + receiptId + "Not delivered:" prefix) keeps `deliveryFailed`; the SQL filter/counters already count
    status FAILED. Receipt FAILED is terminal in the shared state machine, so this never hides a later delivery.
    No enum value / migration added.
  - *Report gone vs never tracked.* SENT with no receiptId ⇒ `SENT_UNTRACKED` "Sent — delivery not tracked"; receiptId
    set but receipt missing (deleted / other tenant) ⇒ `SENT_REPORT_GONE` "Sent — delivery report no longer available".
    Neither is a problem.
  - *No report after 24 h.* Receipt still QUEUED/SENT ≥ `SCRATCH_NO_REPORT_AFTER_MS` (24 h) after `sentAt` (else
    `createdAt`) ⇒ `NO_REPORT` "No delivery report after 24 h" — a PROBLEM everywhere: row `problem`, `?delivery=problem`
    (raw SQL `COALESCE(m."sentAt", m."createdAt") <= now-24h`), Needs attention, dashboard `noReport` counter, export.
    Known edge: if such a receipt is later deleted by retention, the row falls back to "report no longer available".
  - *Honest copy when tracking is off.* If every accepted channel is untracked, the redeem banner and the Transactions
    resend line say "Delivery reports are not switched on, so delivery can't be confirmed here." (never "confirmed when
    the report arrives"). Dashboard "Messages to outlets" columns: Delivered · Sent — waiting for report · No report
    after 24 h · Sent — not tracked · (Report expired, only when > 0) · Sending · Failed · Never sent.
  - *Link vs other messages.* Dashboard counters carry `link` (LINK/LINK_RESEND) and `other` (AMOUNT_REVEALED /
    APPROVED / CREDITED). The Needs attention "link message failed / no report / never sent" cards count `link` only —
    the same set "See them" (`?delivery=problem`) lists; other-kind problems get their own "outlet update did not reach
    the outlet" card (no list; the link is not affected).
  - *Send accepted but the final write failed.* `deliverOne` keeps the provider result; if `finish()` throws, the
    fallback write (guarded on QUEUED) records THAT outcome — SENT + receiptId + requestId, or the provider failure +
    receiptId — instead of "Send error" with an orphan receipt.

## 11. Open questions (genuinely undecided — nothing below is built until the owner answers)

> **✅ All answered by the owner 2026-11-30 (plan §2 log):** OQ-15 → A (number is Gifsy's; set it in staging,
> fix the misleading code comment) · OQ-16 → retry screen for **everyone** · OQ-17 → A (no second message, listed) ·
> OQ-18 → A (flag only) · OQ-19 → A (ZNM **and** NSM) · OQ-20 → A (provisional gross-up figure). The table below is
> kept for the reasoning; treat every row as resolved with these answers.

| # | Question | Options (design default if the owner just says "go") |
|---|---|---|
| OQ-15 | **Is the global WhatsApp sender actually Gifsy's number?** (M2a) Prod sets `MSG91_WHATSAPP_NUMBER` explicitly, but to the same value the code's fallback comment calls "the Deoleo-integrated number"; staging doesn't set it. If that number is Deoleo's, Pladis outlets would get messages from Deoleo's WhatsApp | A. Owner confirms the number is Gifsy's ⇒ only add the explicit staging setting (no behaviour change) *(default — then nothing changes for Deoleo)* · B. It is Deoleo's ⇒ switching the global sender to a Gifsy number changes the sender of **every** Deoleo/Bajaj WhatsApp (⚠️P, separate approval, new MSG91 integration + template re-approval) — or a scratch-only sender override (also ⚠️P on `Msg91Service`) |
| OQ-16 | **M1 fail-closed on the shared layouts:** if `/scratch/landing` fails after retries, every tenant's admin/sales user sees a "Retry" screen instead of menus — Deoleo/Bajaj included (only on that error) | A. Fail closed for everyone *(default — the endpoint is a cached flag read, same failure class as `/sales/me` today)* · B. Fail closed only when the previous successful answer in this browser said scratch-only; otherwise show normal menus (a first-ever load failure of a scratch-only user would show full menus) |
| OQ-17 | **CREDITED once per redemption** (OQ-6) vs a FAILED card paid later: no second message | A. No second message; listed as "paid after the credited message" *(default)* · B. Allow one follow-up "credited" for late payments (+0.5 h) |
| OQ-18 | **Register row voided outside the scratch module** while the card stays PAID (M8 reverse case) | A. Flag only ("194R row voided outside scratch: N"), fix by hand *(default)* · B. Gifsy "re-record 194R" action on such cards (+1 h) |
| OQ-19 | **D1′ downloads "only ZNM level"** — does that include NSM (above ZNM)? | A. ZNM **and** NSM (rungs at or above ZNM) *(default)* · B. ZNM only |
| OQ-20 | **194R figure for pending rows** (B1): counted in base + threshold as today; the TDS shown is the client-borne (gross-up) figure, labelled provisional | A. Provisional gross-up figure with the note *(default — the higher, conservative number)* · B. Show pending amounts in the base but exclude them from "liability" until Phase 2 |

### 11.1 Resolved (owner, 2026-11-30 — binding record is plan §2)
| # | Answer | Where applied |
|---|---|---|
| OQ-1 | Client ID **`pladisindia`**; prod `pladisindia.gifsy.in`, staging `uat-pladisindia.gifsy.in`; SMS DLT link domain registered | §1, §2.3, §6, §8.1, Q6 |
| OQ-2′ | Retrieved cards land with the **retrieving manager**; every level in between drops | §2.3, §4.6, §7.1 |
| OQ-3 | Only reps holding allocated cards redeem; **no pool redemption** | §2.3, §3.2, §4.3, §5.2, §7.1 |
| OQ-4 | Setup by **GIFSY_ADMIN only** | §5, §5.1, §7.1, §8.3 |
| OQ-5 / 5b | 194R: each **paid** prize into the **off-portal payments register**; counts when paid | §1, §6A |
| OQ-6 | Approved / credited **once per redemption** with the total | §6 |
| OQ-7 | Resend issues a **new link**; old link invalidated | §5.2, §8.1 |
| OQ-8 | Outlet-ID format **per campaign** | §2.3, §4.3, §5.1 |
| OQ-9 | **Approvals and payouts continue** after switch-off / end | §1, §4.4, §5.2, §6 |
| OQ-10 | **MIS_USER read-only** | §5, §7.1, §8.3 |
| OQ-11 | Card number = **prefix + 8 random chars**, no look-alikes, unique | §2.3, §5.1 |
| Fraud gap | Accepted for the pilot; "not in list" flag; HO checks the client's sales system | §1, §5.2, Risk 2 |
| Local DB | Laptop Postgres :55432, `gifsy_scratch_dev` — **working, 150 migrations applied** | §9.3a |
| OQ-12 | SMS on staging expected to work (DLT on `gifsy.in`); **verify with one real staging SMS early**; fallback WhatsApp-only UAT | §2.3 settings, §8.1, §9.3a |
| OQ-13 | Retrieval walks back the **original allocation path** (+1.5 h) | §2.3 `allocPath`, §4.6, §10 W4 |
| OQ-14 | **Allocation and retrieval blocked** after switch-off/end. ⚠️ **Changed 2026-12-24 (owner, platform-wide):** head office + Gifsy may allocate and retrieve (by hand or Excel) while the campaign is switched off or not started; the sales team and zonal admins still need it live; after the end date it is closed for everyone, also when switched off too. One rule: `allocationClosedState` in `api/src/scratch/campaign-live.ts`. Every "OQ-14" in this document means this version. | §4.4, §4.6, §7.1 |
| Design review | 2 blockers + 9 majors + minors, each verified against code and designed in | throughout; §10 |
| B1 ⚠️ | **"TDS method pending"** for scratch rows (shared register/194R change, approved platform-wide); PAN resolved like the upload; existing void used | §2.1, §6A, WP-B5a/b |
| B2 (fix) | Export = POST + `ScratchPayoutExport`; NONE/FAILED only; full state machine; any-export matching + two-export flag | §2.3, §5.2a |
| M1 (fix) | Scratch-owned landing endpoint; fail closed; shared features endpoint unchanged | §5.0, §7.3 |
| M2a | **Gifsy's global sender**; build check that `MSG91_WHATSAPP_NUMBER` is set explicitly (open sub-question OQ-15) | §6, §9.4 |
| M2b | Link as **plain text in the body**; templates sent as `en` | §2.3, §6 |
| M3 (fix) | Removed reps' cards retrievable by managers above + Gifsy/HO; dashboard tile | §4.6, §5.2, §7.1 |
| M4 | **OTP mobile must equal the list mobile** when present | §2.3, §4.2, §4.3 |
| M5 | **Gifsy UPI correction** (reason, audit, blocked while EXPORTED) (+1.5 h); `Referrer-Policy: no-referrer` on `/sc/*` | §5.2b, §7.2, §7.3 |
| M6 (fix) | No mutating GETs; `/opened` on an explicit tap | §5.2, §5.3 |
| M7 | Cards created as **denomination + count per club** (form / Excel); pool = cards; target mix from counts; club identity locked, bands/caps in place (+1 h) | §1, §2.3, §3.1, §5.1 |
| M8 (fix) | Already-voided register row = done, reported, never blocks; scratch narration tag | §6A.6 |
| M9 | **APPROVED sent even after close, with the amount, even if not scratched**; CREDITED waits for no PENDING; counters | §6 |
| D1′ scope | SALES never see unrevealed amounts; Excel downloads for SALES only at ZNM level, masked | §5.2, §7.1, §8.2 |
| Mixed-clients menu | **No** "Scratch cards" entry now — Phase 2 | §1, §7.3 |
| Shared flags | `scratchCards`/`scratchOnly` + `scratch` portal type covered by D25-1 | §2.1, §7.3 |
| Digest | Scratch OTPs inflate the Daily Ops Digest pre-login OTP figure — accepted | §2.1 |
| Module switch-off | Outlet links stop immediately (public endpoints check the tenant flag) | §4.4, §5.3 |
| Minors | idempotency re-check + P2002 replay, per-user keys; outbox "never sent"; conditional UPI; reveal SKIP LOCKED + retry; OTP template required; tenant flag on public; UNZONED shown; shared UPI regex; self-allocation excluded; `sendSms` reused | §2.3, §4.3, §4.6, §5.1, §5.3, §6 |

---

## 12. Risks in the decided plan (for owner awareness — no decision is changed here)

Status tags: **[ACCEPTED]** = the owner explicitly accepted it · **[OPEN]** = awareness only · **[CLOSED]** =
resolved by a decision or a design fix.

1. **[ACCEPTED] D19 SMS link + DLT URL rules:** links in SMS must be whitelisted on DLT; registration is on
   `gifsy.in` and expected to cover `uat-pladisindia` (OQ-12) — proved with one early staging SMS. Token kept at
   22 chars for DLT variable limits.
2. **[ACCEPTED for the pilot] D6 + D13 fraud gap:** a rep can invent outlet IDs with phones they control. M4 closes
   the variant where a rep binds their own mobile to a **listed** outlet that has a mobile in the list; unlisted or
   mobile-less outlets remain open. Control: HO approves only outlets that transacted in the client's sales system;
   "not in list" everywhere. Residual: the draw still spends pool value on such cards (D12).
3. **[OPEN] D1′ draw at link-share + D14 switch-off:** a card drawn but never given a UPI before close can't pass the
   pay-gate. Exports list "approved, no UPI — unpayable" separately (§5.2a). The Gifsy UPI correction (M5) can add a
   corrected UPI only for an outlet that already has one; an outlet that never gave a UPI stays unpayable after close.
4. **[ACCEPTED — M9] Approved message before scratch:** the APPROVED message carries the amount even if the outlet
   never scratched (owner) — the outlet may learn amounts outside the scratch experience.
5. **[OPEN] D2′ zone balancing vs predictability:** ±1-card guarantee proven for ≤ 3 amounts per club, test-verified
   for 4–6. Top-ups (M7) re-weight the target mid-campaign.
6. **[RESOLVED — owner 2026-12-01] Zone quality:** zone = the ZNM above the rep in the sales hierarchy (§3.2) — no
   free text, so no spelling variants. Reps with no ZNM above show under "No zone" (Zones view + live UNZONED count);
   the fix is to add the missing ZNM in the Employee Hierarchy.
7. **[OPEN] Public rate limiting:** IP throttling ineffective behind the rewrite; 128-bit tokens + per-token
   counters. A token-keyed throttle is ⚠️P, not approved.
8. **[CLOSED 2026-12-09 — server-side ScratchOnlyGuard built (⚠️P, owner-approved); see plan §4 Phase 2] Was: menus-only hiding:** scratch-only staff can still call other modules' APIs of their own
   tenant by URL until the Phase-2 guard. Applies to MIS too.
9. **[ACCEPTED — D21′/D25-3] OtpPurpose enum migration:** additive, isolated, irreversible; ships in the shared
   prod release.
10. **[CLOSED — design] D17′ sequencing:** B5 must be in prod before the first payout import (B7 gate).
11. **[ACCEPTED — B1 ⚠️] Shared register / 194R change:** a nullable method column, two extracted helpers and a
    report note in shared code; Deoleo/Bajaj rows and outputs byte-identical (regression specs + staging
    before/after). The pending rows show a **provisional** client-borne 194R figure until Phase 2 (OQ-20).
12. **[CLOSED — B2] Payout double-pay:** POST export with conditional claim, membership table, NONE/FAILED-only
    eligibility, two-export flag on import.
13. **[CLOSED — M1] MIS / scratch-only landing:** scratch-owned landing endpoint, fail-closed. Residual on the
    error path for flag-less tenants → OQ-16.
14. **[OPEN — new] WhatsApp sender identity (M2a):** the configured global number may be Deoleo's (OQ-15). Until
    confirmed, Pladis outlets could receive messages from a Deoleo-branded WhatsApp number.
15. **[CLOSED — M3/M6/M8/minors]** stranded cards on removed reps, crawler-triggered "opened", bank-return imports
    blocked by an earlier void, idempotency races, double reveal/UPI races — designed out (§4–§6A).
