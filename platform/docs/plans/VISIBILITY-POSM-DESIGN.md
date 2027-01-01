# Visibility (POSM) — Design Doc (locked pre-build)

> Status: **✅ IN PROD since cutover #16 (2026-07-28)** — per-tenant `visibilityConfig`; see the status section further down. _(Original header: LIVE ON STAGING `6e3b897` — NOT in prod, at the time.)_
> Next step: optional synthetic-capture write-path proof → **~10-min owner phone smoke** (camera/geo/push) → owner UAT →
> prod cutover. See **§16 AS-BUILT + STATUS** (the authoritative current-state record) at the bottom.
> Feature-name (user-facing + internal): **Visibility** (proof of POSM — point-of-sale material).
> This REPLACES the half-built photo-capture scaffolding in the existing `visibility` module and grafts on the
> proven **Scheme** capture instrument. See §8 (audit) for what exists today.

---

## 0. What "Visibility" is (the reframe)

A **recurring, per-period, sales-captured photo+geo proof that point-of-sale material is present at an outlet**,
approved by Gifsy. A tenant configures which outlets are in scope, how many times a month it must be captured, and
who may capture it. The sales team captures it (photos + geo + optional fields) from their Tasks; Gifsy approves or
rejects; a rejected capture must be re-done. **Capture + approval only — NO reward/points/payout engine** (mirrors
the Scheme decision; the dead reward columns in the current module are removed, not carried forward).

---

## 1. Locked decisions (D#)

- **D1 — Capture + approval only.** No points/payout/incentive. Reward-free "proof of POSM".
- **D2 — Rebuild in-place in the `visibility` domain on the Scheme capture instrument** (clone-and-adapt Scheme's
  proven pieces; **do NOT refactor the live Scheme module**). Retire the dead partner-only photo path, the fake
  admin approve/reject queue, the hardcoded fraud log, and all dead reward fields/UI.
- **D3 — Two capture modes coexist, per-tenant `visibilityCaptureMode`** (unchanged toggle):
  - `PHOTO_APPROVAL` — the NEW sales photo-capture flow (this doc).
  - `AMOUNT_UPLOAD` — the EXISTING Excel back-office record path (`OutletVisibilityRecord`), **kept untouched**
    as an optional mode for tenants who capture visibility outside the app. The two never collide (different
    tables). Sales status surfaces are **mode-aware** (photo tenants read the new capture model; amount-upload
    tenants keep reading `OutletVisibilityRecord`).
- **D4 — Config owner = GIFSY_ADMIN only.** Tenant admin gets **read-only** reports.
- **D5 — Outlet scope = per-tenant list of `OutletType.code`** (e.g. `["SSS","SSS_TOT"]`), intersected with the
  tenant's enabled types (`OutletTypeClientConfig.isEnabled` + its own `visibilityEnabled`).
- **D6 — Frequency = per-tenant 1–4× / month → windows** by equal-day buckets, remainder in the last window:
  - 1× → `[1–end]`; 2× → `[1–15][16–end]`; 3× → `[1–10][11–20][21–end]`; 4× → `[1–8][9–15][16–23][24–end]`.
  - Window key = **`YYYY-MM-Pn`** (e.g. `2026-07-P2`), computed **at capture time in IST** (`istDateKey` shift-then-
    read-UTC pattern — never server-local `Date`, which is UTC in prod).
- **D7 — A window is satisfied ONLY by an APPROVED capture.** `SUBMITTED` = awaiting approval; `REJECTED` = re-opens
  the window. A window that closes with no approved capture = **MISSED** (reported). **Late capture allowed within
  the same calendar month, flagged "late"; windows do NOT roll over** (a missed window stays missed).
- **D8 — Who captures:** the configured `allowedSalesLevels` (list of `SalesHierarchyLevel.code`, e.g.
  `["XSR","SO","ASM"]`) **and** a manager for any outlet in their **downline** (`descendantSalesUserIds`). Everyone
  else (out-of-level and out-of-downline) is **VIEW-ONLY** — sees whether visibility is done, cannot capture.
  **First APPROVED capture per (outlet, window) wins.**
- **D9 — What's captured:** a **Gifsy-configurable form** (the Scheme form-builder): one or more **camera fields**
  (Gifsy decides how many), **each with its own instruction text and an optional reference/sample image**; plus
  automatic geo on submit and optional fields (POSM type / condition / notes). Gallery disabled on camera fields
  (native camera, D14-scheme).
- **D10 — Geo-fence (per-tenant `{ enabled, radiusMeters }`):** on capture, device GPS is compared (server-side
  haversine) to the outlet's **reference geo = its APPROVED `KycSubmission.boardPhotoLat/boardPhotoLng`** (the KYC
  store-board geo). If beyond `radiusMeters` → **block** the submission (server-enforced, not just client). If the
  outlet has **no reference geo** (standalone, or KYC predates board-photo geo capture) → **ALLOW but FLAG**
  ("geo-fence unverifiable") with a report column. Default radius suggestion: 50 m.
- **D11 — Immutable versioned reject→recapture**, per window (v1 rejected → v2 …), mirroring Scheme's submission
  history. Captured data is never edited in place.
- **D12 — Approval = GIFSY_ADMIN** in a real admin queue (replacing the fake one): approve / reject-with-reason,
  captured photos (auth-gated view), geo pin + distance-from-outlet, submission history.
  *Review layout (2026-11-19):* the review opens in a centred dialog (~90% viewport; full-screen on a phone) —
  header = outlet name + code + **Program / Sub-Program** + window + rep + geo verdict; photos large
  (side by side, stacked on narrow screens); Geo-fence / Captured values / History scroll below the
  photos; Approve/Reject are a footer pinned to the bottom of the dialog (outside the scroll area;
  Approve right-aligned as primary); an explicit "Next capture" button after a decision. The dialog
  starts below the Gifsy operator banner (`data-operator-banner`) so its header + close are never covered. The queue list has a Program column. **Program / Sub-Program are
  read from the LIVE outlet master** (`Outlet.programName` / `Outlet.programCategory`, joined at read time,
  not denormalised onto the capture) — so if the outlet's programme changes after capture, the review shows
  the current value, not the value at capture time (deliberate: decisions follow the current programme).
  *State / Zone (owner 2026-11-23, platform-wide approved, no filters):* the queue list has a "State / Zone" column
  (State over Zone) and the review header shows State and Zone chips next to Program / Sub-Program — read the same
  way from the LIVE outlet master (`Outlet.state` / `Outlet.zone`; API fields `outletState` / `outletZone`, blank → "—").
- **D13 — Outlet info view** (`sales/kyc/[id]`): a "Visibility — this period" card showing each window's status,
  with a **Capture CTA** (redirect preselected to the outlet) when the current window is due / missing / rejected.
  When the tenant turns on the **sales photo view** (§18), each window with a capture also shows its photos.
- **D14 — Sales Tasks:** a "Visibility captures due" group (mode-aware, reach-scoped), showing **N-of-M for the
  current window** and opening the capture sheet.
- **D15 — Reporting:** Gifsy coverage view **per window** (captured / pending / approved / rejected / missed) +
  tenant **read-only** + **Excel export with auth-gated photo links** and a geo-fence-flag column.
  *(Superseded 2026-11-20 by the MONTH-WISE report screen + dashboards and the redesigned monthly Excel export — see §17.)*
- **D16 — Reference/sample image per photo field is IN v1** (Gifsy uploads an example shot shown to the rep).
- **D17 — Single visibility configuration per tenant** (one outlet-scope + frequency + levels + form). The owner's
  spec is singular; multiple concurrent named visibility programs are OUT of v1 (the model can extend later).
  *(Assumption flagged for final sign-off.)*

### Explicitly out of scope (v1)
- Rewards / points / payout / visibility invoices (removed as dead code).
- **Offline capture — DROPPED entirely (not phase-2).** Offline-first would let capture geo/timestamp be
  taken away from the outlet (or with a spoofed clock), defeating the geo-fence + server timestamp = a fraud
  hole. **v1 is ONLINE capture:** photo bytes upload with retry on flaky signal, but submit (window-key +
  geo-fence + server `receivedAt`) is live/online. A rep in a dead zone cannot submit (correct).
- Server-side photo watermark — DROPPED (geo/time/outlet/rep already stored as columns + in the Excel export).
- Multiple concurrent visibility programs per tenant (D17).
- Partner/outlet self-capture (visibility is sales-captured; outlets are subjects, not capturers).

### Weekly reminders — IN v1 (owner confirmed 2026-07-27: web-push + Tasks badge, capturing reps only)
- **Channel = in-app WEB-PUSH** (the existing free `NotificationQueue` → push-drain worker path, reusing the
  `sales-notifications.service` `enqueuePush` pattern) **+ a prominent "N captures due this period" badge/count on
  the sales Tasks page** (the Tasks page already lists pending captures — W2 adds the badge). NO SMS/WhatsApp
  (cost-free). NO new persistent inbox (the sales bell stays the deferred P7 #21 work).
- **Recipients = capturing reps only** (allowed level + outlet in their subtree with a pending/rejected/missed
  capture this window). No manager escalation in v1.
- **Cadence = weekly.** New `visibility-notify.service` + a `@Public`, shared-secret-gated `POST
  /v1/visibility/weekly-reminder` (pattern of push-drain / kyc-cleanup, fail-closed on unset secret) computing
  per-tenant (visibilityEnabled + PHOTO_APPROVAL) the current window's in-scope outlets NOT approved-captured →
  one aggregated push per rep with a click-URL to the visibility Tasks. Sample push:
  "Deoleo Visibility: {N} outlet(s) still need a photo this period (due {date}). Tap to capture."
- **Go-live infra — ✅ DONE 2026-07-28 (post cutover #16):** `VISIBILITY_REMINDER_SECRET` (prod) +
  `VISIBILITY_REMINDER_SECRET_STAGING` Secret-Manager secrets created + granted to `gifsy-api-sa` + bound
  additively on both api services + wired DURABLY into `deploy.yml`/`deploy-staging.yml` `--set-secrets`
  (KYC-cleanup lesson: a manual `gcloud run update` is wiped by the next `--set-secrets` deploy). Weekly
  Cloud Scheduler `visibility-reminder-prod` / `-staging` (Mon 09:00 IST, header-gated `x-visibility-reminder-secret`,
  no OIDC — mirrors `kyc-cleanup-*`). VERIFIED: prod correct-secret → `201 {tenants:0,...}` (dormant), wrong/no
  secret → 403 fail-closed; staging correct-secret → `201 {tenants:1,repsNotified:141,outletsPending:694}` (proves
  the compute+enqueue path end-to-end). A rep with no push subscription simply gets nothing pushed — the Tasks
  badge is the always-visible fallback.
- **Photo retention lifecycle — ✅ DONE 2026-07-28 (owner "now"): Standard → Archive → delete at 7 years.**
  GCS Object Lifecycle on `gifsy-platform-files` scoped to the `visibility-media/` prefix: **age 120d →
  SetStorageClass ARCHIVE; age 2555d (7y) → Delete** (added ALONGSIDE the 2 pre-existing rules — whole-bucket
  NEARLINE@90d + tmp/ Delete@730d — both preserved; terraform `gcs-memorystore.tf` synced to match, no drift).
  ⚠️ NUANCE: the pre-existing whole-bucket NEARLINE@90d ALSO applies to visibility-media (GCS lifecycle has no
  prefix-exclusion), so visibility photos actually flow **Standard → NEARLINE@90d → ARCHIVE@120d → Delete@2555d** —
  cheaper than the literal "Standard 4mo" but functionally equivalent (all classes instant-access; ARCHIVE min-
  duration 365d satisfied 120d→2555d). Archived photos stay instantly viewable via the same auth-gated link (tiny
  per-view retrieval fee, no restore step). NOTE separately: KYC docs have no retention policy — future compliance.

---

## 2. Data model (new tables; mirror Scheme, keyed by window)

New (`api/prisma/schema.prisma`), all `@@index`/`@@unique` tenant-scoped:

- **`VisibilityForm`** + **`VisibilityFormVersion`** — the per-tenant configurable capture form, **versioned**
  (mirror `SchemeEnrollmentForm(+Version)`); snapshots so old captures render coherently.
- **`VisibilityCapture`** — current state per `(clientId, outletId, windowKey)`:
  `outletCode`, `outletName`, `windowKey` (`YYYY-MM-Pn`), `status` (`SUBMITTED|APPROVED|REJECTED`),
  `currentVersion`, `formVersion`, `formValues` (Json: photo keys + fields), `captureLat/Lng/Accuracy`,
  `geoFenceOk` (Bool?, null = unverifiable), `distanceMeters` (Decimal?), `submittedByUserId`, `approvedByUserId`,
  `rejectionReason`, timestamps. **`@@unique([clientId, outletId, windowKey])`** (one current capture per window).
- **`VisibilityCaptureSubmission`** — append-only version history (mirror `SchemeSubmission`),
  `@@unique([captureId, version])`.
- **Status enum** `VisibilityCaptureStatus { SUBMITTED, APPROVED, REJECTED }`.

Retire (drop, with a 0-row abort-guard like the scheme migration — the photo path is dead everywhere):
`VisibilitySubmission`, `VisibilityApproval`, `VisibilityFraudLog`, `VisibilityImageHash`, `VisibilityProgram`
(+ their dead reward columns). **Keep** `OutletVisibilityRecord`/batch/audit (AMOUNT_UPLOAD, real).

Config lives in **`program_settings`** (mirror `outletPrograms`/`creditsPayouts`), key e.g. `visibilityConfig`:
```
{ outletScope: string[],            // OutletType.code list, e.g. ["SSS","SSS_TOT"]
  frequencyPerMonth: 1|2|3|4,
  allowedSalesLevels: string[],     // SalesHierarchyLevel.code list
  geoFence: { enabled: boolean, radiusMeters: number } }
```
Master switch `visibilityEnabled` and `visibilityCaptureMode` stay as-is (`TenantService`/`clients.features`).

---

## 3. Window helper (new pure module, mirror `targets.helpers.ts`)

`visibility-window.helper.ts` (api) + FE mirror:
- `windowsForMonth(month, freq)` → `['YYYY-MM-P1', …]` (equal-day buckets, remainder in last).
- `windowKeyForDate(dateUtc, freq)` → IST-shifted day-of-month → bucket → `YYYY-MM-Pn` (computed once at write).
- `windowBounds(windowKey, freq)` → `{ startDay, endDay }` for display + "days left".
- `isWindowClosed(windowKey, nowUtc, freq)` (string-order + IST).

Coverage/miss = set-difference over the addressable denominator (mirror `program-health-dashboard` `addressableWhere`):
denominator = in-scope outlets (`outletType.code ∈ outletScope`, `deletedAt/deactivatedAt null`); numerator per window
= outlets with an APPROVED `VisibilityCapture` at that windowKey; miss = denominator − numerator once the window closes.

---

## 4. Reuse map

**From Scheme (clone-and-adapt — do NOT touch live scheme):** media upload + auth-gated `viewMedia`
(`visibility-media/<clientId>/`), the form engine (`enrollment-form.helper.ts` incl. CAMERA/GPS + validation),
`SchemeFormRenderer` (camera `capture`, GPS-on-submit, media upload), the versioned submit/reject transaction,
`SchemeFormBuilder` (+ new per-field instruction text + sample image), the admin approval drawer
(`enrollments/page.tsx` — captured values, media grid, `GeoPin` haversine, reject-with-reason, history),
the sales capture sheet (`SchemeEnrollSheet`), the coverage report + export.

**From existing visibility (real — reuse in place):** the `visibility` name/routes/domain, `visibilityEnabled` +
`visibilityCaptureMode` settings, the sales-tasks group hook (`buildVisibilityTaskItems`, repointed), the outlet-view
"Submit Visibility Photo" quick-action slot (upgraded to the status card + capture redirect), `OutletTypeClientConfig`.

**New:** the window model (§3), the per-tenant `visibilityConfig` settings block, the geo-fence enforcement,
per-photo instruction + sample image, and a real admin approve/reject queue.

---

## 5. Integration points (exact)

- Sales tasks: `platform/src/lib/sales-tasks.ts::buildVisibilityTaskItems` + `sales/tasks/page.tsx` (+ mirror in
  `sales/dashboard`) — repoint to a real capture sheet, show N-of-M this window, gate on `allowedSalesLevels` +
  reach.
- Outlet info view: `sales/kyc/[id]/page.tsx` — insert "Visibility — this period" card near the Redeem CTA;
  replace the dead "Submit Visibility Photo" quick action with a capture redirect `?outletId=`.
- Rep identity / scope: `GET /api/sales/outlets` (`SalesService.getMyOutlets`, subtree), `subtreeOutletCodes`.
- Reference geo: `KycSubmission.boardPhotoLat/Lng` (latest APPROVED submission for the outlet).

---

## 6. Endpoints (base `/v1/visibility`, mode PHOTO_APPROVAL)

Admin (GIFSY): `PUT /config` (outletScope/freq/levels/geoFence), `PUT /form` (versioned), `GET /form`,
`GET /captures` (queue, filters), `GET /captures/:id`, `POST /captures/:id/approve`, `POST /captures/:id/reject`,
`GET /report`, `GET /report/tenant` (read-only), `GET /report/export[?month=YYYY-MM][&windowKey=]` (§17), auth-gated `GET /captures/media?key=`.
Sales: `GET /sales/eligible` (in-scope outlets + current-window status, reach+level scoped),
`POST /captures/media` (upload), `POST /capture` (submit → window key computed + geo-fence enforced),
`POST /captures/:id/resubmit` (after reject). All gated by `visibilityEnabled` + role/level + reach + capture-mode.

---

## 7. Wave plan (estimates assume end-to-end by me, orchestrated)

| Wave | Scope | Est. |
|---|---|---|
| **W0** | Schema + migration (new tables + enum + drop dead photo tables w/ 0-row guard) · window helper (+ tests) · `visibilityConfig` settings key (validate/overlay/cache) · seed a photo-mode tenant | 0.5 day |
| **W1** | Backend: config CRUD · versioned form · capture submit (window-key + **geo-fence enforcement**) · resubmit · approve/reject · sales-eligible (reach+level) · report/export · media reuse | 1.5 days |
| **W2** | Frontend: admin config + form-builder (per-photo instruction + sample image) + real approve/reject queue (drawer, geo-pin) · sales capture sheet + tasks group (mode-aware) · outlet-view status card + capture redirect · tenant read-only report | 1.5 days |
| **W3** | Integrate · **dual adversarial audit** (geo-fence bypass, window/IST correctness, reach/level scoping, media RBAC, cross-tenant, miss/late) · fix · full gate · **full role-matrix runtime-verify on staging** · docs/memory | 1 day |
| | **Total** | **~4.5 days**, then a ~10-min real-phone smoke (camera/geo) + owner UAT, then owner-gated prod cutover |

Retire the dead scaffolding as part of W0/W2 (no separate wave). Money-path-grade discipline throughout (owner UATs
only once live).

---

## 16. AS-BUILT + STATUS (authoritative — 2026-07-27)

**✅ BUILT + dual-audited + fully gated. Committed `2e28ac4` on develop — since SHIPPED: LIVE in prod from cutover #16 (dormant per tenant until `visibilityConfig` is set).**
Gate: **api `nest build` 0 · jest 86 suites / 1931 · FE `tsc` 0 · vitest 207 files / 2014.**

### DB (migration `20260727120000_visibility_posm_rebuild`, guarded destructive)
New models: `VisibilityForm`(+`VisibilityFormVersion`) — per-tenant versioned capture form; `VisibilityCapture`
— current capture per `@@unique([clientId, outletId, windowKey])` (status `VisibilityCaptureStatus` = SUBMITTED|
APPROVED|REJECTED); `VisibilityCaptureSubmission` — append-only version history; `VisibilityImageHash` — dup
detection. **Dropped** the dead photo tables (`visibility_programs`/`_submissions`/`_approvals`/`_fraud_log`) +
re-columned `visibility_image_hashes`; abort-guard asserts 0 legacy rows. **Kept** the Excel `OutletVisibilityRecord`
(AMOUNT_UPLOAD) path untouched. Repointed 4 live consumers off the dropped model (ops dashboard, tenant report,
KYC delete-safety, admin pending-count).

### Backend (`api/src/visibility/`)
`visibility-window.helper.ts` (IST `windowKeyForDate`/`windowsForMonth`/`isWindowClosed` — reuses `IST_OFFSET_MIN`),
`visibility-form.helper.ts` (trimmed field engine + `parseGpsPoint` range-validation), `visibility-media.service.ts`
(upload/auth-gated view + sha256 dup-hash), `visibility-admin.service.ts` (config/versioned-form/scope), capture/
review/report/notify services, 5 controllers. Config in `program_settings.visibilityConfig` {outletScope,
frequencyPerMonth, allowedSalesLevels, geoFence:{enabled,radiusMeters}} via `TenantSettingsService`.
**Endpoints** (base `/v1/visibility`): admin `GET/PUT config`, `GET/PUT form`, `GET outlets`, `POST media`,
auth-gated `GET captures/media?key=` (GIFSY+CLIENT_ADMIN+sales, tenant-pinned); sales `GET sales/eligible`,
`GET sales/form`, `POST sales/media`, `GET outlet/:id/status`, `POST capture`, `POST captures/:id/resubmit`;
review `GET captures`, `GET captures/:id`, `POST captures/:id/{approve,reject}`; report `GET report`,
`GET report/tenant`, `GET report/export`; `@Public POST weekly-reminder` (secret-gated, fail-closed).

### Frontend (`platform/src/`)
`lib/visibility.ts` (`visibilityApi`) + `lib/visibility-types.ts` + `lib/visibility-window.ts`;
`components/visibility/VisibilityCaptureForm.tsx` (camera `capture` + per-shot instruction/sample + GPS-on-submit +
client-side JPEG compression); admin `VisibilityConfigEditor`/`VisibilityFormBuilder`/`VisibilityCaptureQueue`
(geo-pin, dup-matches, controlled reject reasons)/`VisibilityReportView`/`VisibilityAmountUploadPanel`;
`app/admin/visibility/**` (mode-branched: PHOTO_APPROVAL tabs vs AMOUNT_UPLOAD Excel) + `admin/visibility-reports/**`
(tenant read-only); `app/sales/visibility/**` (list + `VisibilityCaptureSheet`); sales Tasks badge (mode-aware,
`canCapture`-driven so manager reach-levels get it) + `sales/kyc/[id]` "Visibility — this period" card + capture
redirect. Retired `partner/visibility/**`.

### Dual adversarial audit (W3) — ALL FIXED
2 HIGH: **geo-fence fail-OPEN** (garbage/absent client GPS → now fail-CLOSED block when fence-on + reference exists;
`parseGpsPoint` range-validates; missing *reference* geo still allow-but-flag) · **no sales media upload route**
(added `POST sales/media`). 5 MED: resubmit-across-window → 409 window-guard · coverage numerator now
scope-intersected (≤100%) + submit tightened to deactivated-excluded · geo reference confirmed per-outlet
(owner-group Option-B: each outlet keeps its own ChannelPartner, so KYC board-geo is per-outlet — non-issue) ·
CLIENT_ADMIN can open export photo links (method-level role override, tenant-pinned) · export N+1 batched. LOWs:
cross-tenant CAMERA-key rejected at submit · reminder null-userId guard · sales granted `visibility:read/write`
perms (future RBAC_ENFORCEMENT-safe). VERIFIED CLEAN: cross-tenant isolation, first-approved-wins/versioning races,
reach+level scoping, IST windows, dup-hash, media path-traversal, reminder secret gate, media RBAC (auth-gated
app routes only — no public GCS URLs), XSS.

### Owner decisions folded in
Reward-free; single per-tenant config (D17); window splits 1–4× (2×=[1-15][16-end], 3×/4× equal-day remainder-last);
approved-capture satisfies the window, reject re-opens (versioned), late allowed same-month/flagged, no roll-over;
geo-fence per-tenant on/off + radius (ref = outlet KYC board-photo geo, no-ref = allow-but-flag);
**multi-photo with per-shot instructions + sample images (v1)**; capture gated to configured `SalesHierarchyLevel`
codes + downline reach, others view-only; **weekly reminder IN v1 = in-app web-push + Tasks badge, capturing reps
only**; AMOUNT_UPLOAD Excel mode kept as the alternate `visibilityCaptureMode`.

### ✅ STAGING DONE (2026-07-27) — pushed `6e3b897`, migration applied+verified, API-surface runtime-verified
1. **Guarded staging cleanup DONE** — the 1 legacy `visibility_programs` row backed up to job logs + deleted (guard
   `current_database='gifsy_staging'`; all 4 child/hash tables re-counted 0 first per the audit condition).
2. **Pushed develop → staging DONE** — both `gifsy-api-staging`/`gifsy-frontend-staging` serve `6e3b897`;
   `/health/ready` db:up. **Migration verified:** `finished_at` set / not rolled back; 5 new tables created, 4 dead
   dropped, 3 AMOUNT_UPLOAD tables kept, `visibility_image_hashes` re-columned, enum `{SUBMITTED,APPROVED,REJECTED}`.
3. **API-surface runtime-verified LIVE** (GIFSY-assumed-deoleo + XSR sales `9900000011` + deoleo CLIENT_ADMIN
   `6289864191`): master-switch gate (off→403), config round-trip, form round-trip (validator contract
   `captureGpsOnSubmit⇒GPS_POINT`), admin outlets-in-scope (denominator **694** SSS+SSS_TOT), **IST window `2026-07-P2`
   =[16-31]**, sales eligibility + level-gating (`levelAllowed:true`, `outlets:[]`), tenant report + export
   (CLIENT_ADMIN), full RBAC negative matrix (sales→config 403, CLIENT_ADMIN→gifsy-config/report 403), weekly-reminder
   fail-closed (wrong + no secret → 403). Deoleo **left ENABLED + configured** on staging (SSS/SSS_TOT · freq 2 ·
   XSR/SO/ASM · geoFence 50m) — ready for the owner's smoke.
   - ⚠️ **NOT exercised live:** the capture→approve/reject/resubmit **DB write** state machine — no capture-level rep on
     staging reaches an ACTIVE in-scope outlet (the XSR test rep reaches only 2 inactive WHOLESALER outlets, no
     partner/KYC-geo). It IS jest-covered + is the owner's phone smoke. **Offered the owner a synthetic staging capture**
     (assign a test rep to an active SSS outlet) to prove the write path + the `sales/media` route live before the smoke.

### REMAINING (owner-gated)
1. *(optional)* synthetic staging capture to prove the write state machine live — owner to choose.
2. **~10-min owner phone smoke** (camera / real-GPS geo-fence / web-push — the one device path).
3. **Owner UAT** (owner UATs only once live → I own bug-free).
4. **Prod cutover** — merge develop→main + owner-approved gate; prod pre-check the legacy visibility tables (prod
   dead-scaffolding may have rows — pre-check like scheme). Post-cutover **infra**: Cloud Scheduler for the weekly
   reminder + `VISIBILITY_REMINDER_SECRET`; the `visibility-media/` GCS lifecycle (Standard 4mo → Archive → delete 7y).

---

## 17. Visibility reporting, review history + plain words (2026-11-20, ⚠️ PLATFORM-WIDE, owner-approved in-session)

Three tracks integrated on `feat/visibility-integration` (develop `54a6d63b` + `feat/visibility-review-history` +
`feat/visibility-report-dashboards`), shipped in **`release/2026-11-21`** — **on staging** (code tip `27581819`; migrate
execution `gifsy-migrate-staging-7hg7c` applied `20261120140000_visibility_review_events` cleanly 2026-11-20 19:20 UTC),
real-login verified 2026-11-21 (§17.6); ✅ on prod since `97332c95` (deployed + verified 2026-11-21). Current prod:
see `RESUME.md` §1. §17.1 holds the rules every surface shares (written once);
§17.2–17.5 describe each surface; §17.6 = staging results + the photo-GPS note.

### 17.1 Shared rules — one module, one in-scope rule, one word list

- **Imported (old-app) history — ONE module** `api/src/visibility/visibility-portal-go-live.ts` (do not re-derive):
  - *Imported capture* = a photo key containing `/vendor-import/` (`isImportedVisibilityCapture`; the import re-hosted
    old-app photos there, BAJAJ-PROD-OUTLET-IMPORT §8). Never "no submitting rep" (a removed rep nulls that column — shown
    *Rep (no longer on file)*). The review-events migration SQL uses the same string.
  - *Portal go-live* = the INSTANT of the earliest capture with no imported photo (`visibilityPortalGoLive`, MIN
    `receivedAt`); go-live month = its IST month. Cached per tenant in memory for 5 min (one aggregate per report /
    dashboard load, never per window or outlet); a tenant's cached "no go-live yet" is dropped when its first portal
    capture is created (`noteVisibilityPortalCapture`).
  - *Per window* (`classifyWindowAgainstGoLive`): **old** = ended at/before go-live (no go-live yet: the reported scope
    holds imported captures) → only what the old app recorded, no "Missed"; **part-old** = holds imported captures or
    began before go-live → a closed window with no capture is *No approved record — part of this window was on the old
    app*; else **portal** (normal rules). Used by the Excel Not-captured sheet AND the report screen.
  - *Imported month* = every window of it is old (`isVisibilityImportedMonth`: before the go-live month; no go-live yet →
    a month holding captures): coverage / Missed / participation are not tracked (`IMPORTED_MONTH_NOTE`). Used by the
    report screen, the Operations funnel and the digest.
- **In scope — THE single rule** `visibilityUniverseWhere` (`visibility-scope.helper.ts`): not deleted · not deactivated ·
  **`isActive: true` (KYC-approved)** · kycIntent not NOT_INTERESTED / PARKED · outletType.code ∈ `outletScope` · optional
  programs / sub-programs. **Per window** (`visibilityWindowUniverseWhere` — the report screen AND the Excel call it for
  every window, so their counts are identical; proven by `visibility-report-excel-parity.spec.ts`): an OPEN / not-started
  window uses today's rule; a CLOSED window uses `activeDuring` = the outlets a rep could have been asked to capture THEN —
  created before the window ended · active today or deactivated after it began (deactivation flips `isActive` off and only
  hits active outlets) · **KYC-approved before it ended** (the partner has a `KycSubmission.approvedAt` < end; approval is
  what brings a partner's outlets live). Fallback: an outlet with no partner or no approval date on record (imported /
  bulk-loaded live) uses its creation date — stated on the Excel About sheet (with the count) and on the screen
  (`pastWindowScopeNote`).
  Why `isActive`: a pending-KYC outlet the rep can never see was reported as *Missed* under the old KYC "addressable"
  universe (that universe stays for KYC program-health only). The SAME rule drives the rep capture list, weekly reminder,
  admin "outlets in scope", report screen, Excel, both dashboards, digest, submit / resubmit (`loadInScopeOutlet`, a 400
  with a plain reason from `visibilityOutOfScopeReason`), the outlet status card, the sales team view and the partner
  group page (§17.5). Known limit: a past period uses TODAY's outlet type / programme / KYC intent (no outlet history).
  **Not applicable → hidden (owner 2026-11-21):** the outlet status response carries `notApplicable`
  (`visibilityNotApplicable`: outlet type not in `outletScope`, or programme / sub-programme not covered — checked
  independently of KYC / parked / deactivated). The sales outlet page hides the "Visibility — this period" card for
  such outlets (e.g. wholesalers) instead of showing "Outlet type … is not part of the visibility programme." Temporary
  blocks (KYC not approved yet, parked, not interested) still show their reason; a deactivated outlet of a covered
  type shows its reason too, one of an uncovered type is hidden; a removed outlet 404s and the card self-hides.
  Note: with visibility ON but NO outlet types chosen yet, every outlet is "not applicable" → no card anywhere (set
  the outlet scope in the visibility settings).
- **Plain status words — one list per side, same strings, pinned by a test on each side:** API `VISIBILITY_WORDS`
  (`visibility-report-labels.ts` → `PLAIN_STATUS_LABEL` in `visibility-metrics.ts`, the Excel, status report, digest);
  platform `VISIBILITY_STATUS_WORDS` (`lib/visibility-types.ts` → `lib/visibility-report.ts`, queue / dialog, sales,
  partner).

| Plain status | Rule |
|---|---|
| Waiting for review | capture `SUBMITTED` (any window — Gifsy can still review it) |
| Approved | capture `APPROVED` |
| Needs re-take | `CHANGES_REQUESTED` and the window is still **open** |
| Rejected | `REJECTED` (whole capture) and the window is still **open** |
| Not approved — window closed | `CHANGES_REQUESTED` / `REJECTED` and the window has **closed** — a resubmit is refused (`resubmitCapture`), so it is final, never "waiting on reps". Report screen, Excel (status + About), queue / dialog badge (API `windowClosed`), digest |
| Not captured yet | no capture, window open (Excel: "Not started" when the window has not begun) |
| Missed | no capture by the time the window **closed** (IST) — never in an old / part-old window |
| Not tracked for imported months | an old window / imported month — no slot for a missing visit |
| No approved record — part of this window was on the old app | closed part-old window, no capture |

### 17.2 Month-wise report screen + dashboards + digest

One set of definitions behind every Visibility number: the report screen, the admin **Pending Visibility Approvals**
tile, the Operations **Visibility Program Funnel** and the **Daily Ops Digest**. Code: `api/src/visibility/visibility-metrics.ts`
(+ `visibility-report.service.ts`); FE client: `platform/src/lib/visibility-report.ts` (words from `lib/visibility-types.ts`, §17.1).
**Only PHOTO_APPROVAL tenants** get the new numbers; **AMOUNT_UPLOAD tenants (no capture flow) are unchanged** on every
surface (the old queries run, byte-identical).

**Month-wise.** Every surface takes a month `YYYY-MM` (default = the current **IST** month; any past month). A month selects
every window `YYYY-MM-Pn` of it. Imported old-app records carry `windowKey = <their month>-P1`, so they count in their
own month (the outlet list labels them *Old app (imported)*).

**Unit = an outlet-window ("visit due").** In scope × windows of the selection (frequency 1 → one per outlet). Each has
exactly one plain status.
The plain statuses and their rules are in §17.1 (one table for every surface).

**Report** (`GET /v1/visibility/report[/tenant]?month=&windowKey=`): tiles In scope · the plain statuses (the old-app tile only when non-zero) · Coverage
(= Approved ÷ In scope); breakdowns by **Programme / Sub-programme**, **Rep** (the outlet's current active assignment to a
non-deleted rep) and **Manager** (the first ACTIVE manager above that rep, vacant levels skipped — `firstActiveApproverId`);
`GET …/outlets?status=&group=&groupKey=&page=&pageSize≤200` = the outlets behind any tile or row (status, rep, manager,
captured by/on, reviewed by/on — reviewer = the last photo decision's reviewer, else the whole-capture reviewer; a capture
back in *Waiting for review* only shows photo decisions made after its last (re)submission `receivedAt`). Tiles, rows and
lists come from ONE slot table, so they always add up. **Not counted, shown loudly:** captures in the selection whose
outlet is no longer in scope, and (all-windows view) captures in a window the current frequency does not have
(`notCounted`) — the screen states the count and that every one of them is in the month's Excel export (the month
export reads every window key P1..P4 and every capture, in scope or not). Definitions are keyboard /
touch toggletips, the breakdown tabs are ARIA tabs (arrow keys), and the coverage bar has a text alternative + legend. In scope is
decided PER WINDOW (§17.1): a closed window counts the outlets that existed, were active and KYC-approved then (an outlet
gets a slot only in the windows it was in scope for). **Exports on the screen (admin AND client admin):**
*Export Excel* = one window (pick one when the month has several); *Export <month>* = the whole selected month
(background → Downloads page). Response also carries `portalGoLive` (ISO / null) and, when a closed window is selected,
`pastWindowScopeNote`. The client-admin page (`/admin/visibility-reports`) is CLIENT_ADMIN-only like its routes: hidden
from the MIS_USER nav, and a direct visit by another role reads "Visibility reports are available to client admins".

**Admin tile** (`GET /v1/admin/dashboard/kpis?visibilityMonth=`): `pendingVisibility` = **every** in-scope capture still
**Waiting for review, any month** (Gifsy's whole queue — an older capture still waiting is never dropped);
`visibility.waiting` = the picked month's share, `waitingEarlierMonths` = the rest; `waitingOnReps` = Needs re-take +
Rejected in an open window; `closedNotApproved` shown apart. The program filter is ANDed onto the in-scope rule. AMOUNT_UPLOAD: unchanged all-time `SUBMITTED` count, `visibility: null`.

**Operations funnel** (`operations?visibilityMonth=`, `operations/visibility?month=`, `operations/visibility/flags?month=`):

| Figure | Definition |
|---|---|
| Submitted | this month's captures for in-scope outlets, any status |
| Approved / Waiting / Needs re-take / Rejected / Not approved — window closed | by current status + whether the window has closed; `waitingAllMonths` / `waitingEarlierMonths` = Gifsy's whole queue |
| Approval rate | Approved ÷ every decided capture (Approved + Needs re-take + Rejected + Not approved — window closed); *Waiting* excluded; `null` ("—") when nothing is decided |
| Flagged | captures with a **duplicate photo** (a `VisibilityImageHash` shared with ANOTHER capture of the tenant, any outlet / month) **or** a photo **outside the fence** (stored `geoFenceOk = false`, or any fence-required photo classified `outside` today by the reviewer's per-photo policy: outlet-master tenants = outlet coords + 200 m + accuracy buffer; others = latest APPROVED KYC board-photo geo + configured radius). Counted once per capture; computed whether or not the fence is switched on. *Unverifiable* (no fix / no reference) is NOT outside, so imported photos are never flagged |
| Fraud flag rate | Flagged ÷ Submitted (`null` when nothing was submitted) |
| Participation | in-scope outlets with ≥1 capture this month ÷ in-scope outlets; `null` ("Not tracked") for an imported month |

The flags list gives each flagged capture's reason(s): which other captures share the photo (at most 10 listed, the full
`duplicateCount` kept), which photo is outside. **Gifsy roles only for now** (owner decision pending): client roles get
the counts on the funnel (`flagDetailsAvailable: false`) and a 403 on `…/flags`. One fraud scan per tenant-month is reused
for 60 s by the funnel and every flag-list page.

**Daily Ops Digest** (PHOTO_APPROVAL tenants): *reviews done / approved / sent back or rejected* = **one per capture per IST
day, by that day's final outcome** (each photo's last decision that day; any rejected → sent back), rebuilt from the live +
every submission version's `photoReviews` — so a rejection then a same-day resubmit still counts; TODO hook for the
review-events table (§17.4) — still OPEN: the digest does not read it yet. *Right now* = Waiting for review across **all months** (earlier-months share called out) and waiting
on reps (open windows only); "not approved — window closed" listed when non-zero. The section never hides while anything is
waiting. See DAILY-OPS-DIGEST.md.

The old `visibilityApi.getReport/getTenantReport` + `VisibilityReport` type (per-window shape) are superseded by
`visibilityReportApi`.

### 17.3 Visibility Excel report (export kind `visibility-captures`)

Export kind `visibility-captures` (`api/src/exports/kinds/batch1/visibility-captures.ts`), `GET /v1/visibility/report/export`
(GIFSY_ADMIN + CLIENT_ADMIN, `visibility:read`). Applies to every photo-capture tenant (Bajaj is the main one).

- **Scope:** one IST month — `?month=YYYY-MM`, default = the request's IST month (→ Downloads page, background) — or one
  window `?windowKey=YYYY-MM-Pn` (old param, kept; streams now). A month reads every window key P1..P4 of that month.
  Imported old-app history is included in its month and labelled **Source = "Imported (old app)"** (§17.1 rule);
  everything else is "Portal app".
- **Sheet "Visibility"** — one row per capture (outlet × window): Outlet Code · Outlet Name · Outlet Type · Programme ·
  Sub-programme · City · State · Window · Source · Status (**Waiting for review** / **Approved** / **Needs re-take** /
  **Rejected** / **Not approved — window closed** for a re-take / rejection whose window has closed) · Captured by · Rep code · Rep designation · Manager (first ACTIVE manager up the chain, "Name
  (Designation)", `firstActiveApproverId`) · Captured on (**"Not recorded"** when the phone sent no capture time;
  "Not recorded (old app)" for imported — never a silent blank) · Submitted on · Re-takes (currentVersion − 1) · Location
  check (Inside fence / Outside fence / Unverifiable + m + ±accuracy; imported = "Not recorded (old app)") · Duplicate
  photo (Yes/No) · Reviewed by / Reviewed on (latest per-photo review, else the whole-capture reviewer) · Overall remark
  (whole-capture reject reason, else "Re-take needed: <photo label>: <reason>; …").
  Then per CAMERA field — the union across the form versions in scope, ordered by the CURRENT form, header = the
  field's LABEL (duplicate labels get " (2)"): `<Label> – Photo` (clickable "Open photo") · `– Decision` (Approved /
  Rejected / Pending / **Not applicable** when no photo was taken and the slot is not visible-and-required for the
  outlet / blank = a required photo is missing — since 2026-12-15, see §21) ·
  `– Reason` · `– Reviewed by` · `– Reviewed on` · `– Location`.
- **Sheet "Review history"** — one row per submitted version per photo (`VisibilityCaptureSubmission` + its
  `photoReviews` snapshot). An older version without a snapshot reads "Not recorded". Imported captures have no
  submission rows. Full who/when history for whole-capture rejects is recorded from the next release (noted on About).
- **Sheet "Not captured"** — in-scope outlets PER WINDOW (`visibilityWindowUniverseWhere` — §17.1, the same call as the
  report screen; About states the KYC-date rule + how many outlets used the creation-date fallback) with
  no capture for an expected window: assigned ACTIVE rep(s) + manager; status **"Not captured yet"** (window open, IST),
  **"Missed"** (closed) or **"Not started"** (not begun). Expected windows = the CURRENT frequency's windows only
  (history not stored). Old-app windows per the §17.1 go-live rule: an 'old' window → one row "Not tracked for imported
  months — …"; a CLOSED 'part-old' window → **"No approved record — part of this window was on the old app"** instead of
  Missed (counted on About). A window from an EARLIER frequency (P3 when the programme is now monthly) lists its visits
  but has no Not-captured rows and no guessed dates (About explains).
- **400s** (endpoint `assertExportScope`, re-checked in the run): a malformed window ("That window isn't valid."); a
  future month/window; a window the frequency has no period for (P2 on a monthly programme) unless captures exist for
  that key. The admin month picker stops at the
  current India month.
- **Current-version review info:** a per-photo approval older than the current version's submission is shown as
  "Approved (earlier version)"; the visit-level Reviewed by/on only uses reviews of the current version (blank while
  waiting for review).
- **Hyperlink cap:** after 60,000 links in a sheet (Excel's limit is ~65,530) the photo address is written as text and
  About says how many (`VISIBILITY_LINK_LIMIT`).
- **Sheet "About"** — scope, generated-at (IST), counts per status word incl. "Not approved — window closed" (= the
  Visibility sheet), meanings of every status (incl. why "Not approved — window closed" is final) and column, how photo links work (+ the domain-picker note when the link fell back).
- **Photo links** — ABSOLUTE `https://<tenant primary host>/visibility/photo?key=<encoded key>`; host via
  `pickTenantDomain` + `tenantPortalLink` (`api/src/tickets/ticket-link.ts`, the ticket-email rule: strictly the
  isPrimary domain, never a staging/uat host in prod, fallback `<slug>.gifsy.in`; staging → `uat-` host; local → the
  request origin). Target = the platform page `app/visibility/photo/page.tsx`: a signed-in PAGE that renders for ANY
  signed-in role (no proxy ROLE_ROUTES entry; NOT public — no session → sign-in with `next`; after sign-in EVERY role
  returns to the photo, so a role without access reads the message). It loads `/api/visibility/captures/media?key=` (role-gated,
  tenant-pinned; another tenant's key → **403**, decided from the key alone), shows it full-width with Download, and
  says "You don't have access to this photo" (403 — incl. MIS / partner / vendor) / "Photo not found" (404 / no key);
  an image the browser can't render → "can't be displayed in the browser" + Download.
- **Cells:** text via the streaming writer (`cellSafe` formula-injection guard on every string; hyperlinks as real
  cell links). Dates are IST text "20 Nov 2026, 3:05 pm" — the streaming writer runs without a styles table (memory),
  so real date cells would show as serial numbers.
- **Performance:** captures keyset-paged (≤ 2,000; windowKey, outletCode, id); per page one query each for duplicate
  hashes, reference geo, reviewer names (cached across pages); the tenant's sales directory is read once.
- **Status report** (`visibility-status`, JSON + xlsx) uses the same status words.
- **Admin UI:** the report screen (GIFSY tab and the client-admin page) has "Export Excel" (selected window) and
  "Export <month>" (the month picked on the screen — no second month picker).
- Tests: `visibility-captures.spec.ts` (workbook read-back), platform `app/visibility/photo/__tests__`, proxy +
  return-to role tests.

### 17.4 Permanent review history (append-only)

- **Why:** a resubmit nulls `rejectionReason/Code`, `approvedByUserId`, `reviewedAt` on the live `VisibilityCapture`
  and resets `photoReviews`; submission versions keep only `SUBMITTED` + a photoReviews copy → "who sent back which
  photo, when, why" was lost.
- **Table** `visibility_review_events` (model `VisibilityReviewEvent`, enum `VisibilityReviewAction`), migration
  **`20261120140000_visibility_review_events`** (additive, `lock_timeout 5s`, IF-NOT-EXISTS / DO-block guards, no FK so
  history outlives a capture row). Columns: `clientId, captureId, outletId, windowKey, version, action, statusAfter?,
  fieldId?, fieldLabel?` (snapshot) `, reasonCode?, reason?, actorUserId?, actorName?` (snapshot) `, backfilled, createdAt`.
  Indexes `(clientId, windowKey)`, `(captureId)`.
- **Actions:** `SUBMITTED` (v1) · `RESUBMITTED` (v>1) · `PHOTO_APPROVED` · `PHOTO_REJECTED` · `CAPTURE_APPROVED_ALL` ·
  `CAPTURE_REJECTED_ALL` · `CHANGES_REQUESTED_RESULT` (a per-photo reject moved the capture INTO Needs re-take; written
  once per transition).
- **Approve-override marker (2026-12-23, tenant-scoped — Bajaj):** an approval that overrode a rejection is the normal
  `CAPTURE_APPROVED_ALL` / `PHOTO_APPROVED` with `reasonCode = 'APPROVE_OVERRIDE'` and `reason = "Approved over an earlier
  rejection of: <photo labels>"` (no new enum value → no migration). See §23.
- **Writers (same transaction as the state change):** `VisibilityReviewService.persistReview` (per-photo, approve-all,
  reject-all) and `VisibilityCaptureService.persistCapture` (submit / resubmit). Helper: `visibility-review-events.ts`
  (`appendReviewEvents(tx, …)`). App code never updates/deletes events.
- **Backfill (in the migration, runs only in the run that creates the table, rows `backfilled = true`) — only what
  the old data can honestly tell, no invented per-photo decisions:**
  - **Imported old-app captures** (Bajaj ~51k; any photo key contains `/vendor-import/` — the §17.1 rule,
    `isImportedVisibilityCapture` in `visibility-portal-go-live.ts`, the same string in the SQL): exactly ONE `CAPTURE_APPROVED_ALL` event,
    actor = **"Imported — old app approval"** with no actor id (the row's `approvedBy` is only the Gifsy admin who ran
    the import), dated at the original approval (`reviewedAt`, else `updatedAt`/`createdAt`).
  - **Every other capture:** one SUBMITTED/RESUBMITTED event per submission row (rep + name, at its `createdAt`) and ONE
    summary event for the CURRENT outcome (APPROVED → CAPTURE_APPROVED_ALL · REJECTED → CAPTURE_REJECTED_ALL + reason ·
    CHANGES_REQUESTED → CHANGES_REQUESTED_RESULT; nothing for Waiting for review), `statusAfter` filled. The UI shows these
    as the outcome only ("Approved" / "Rejected" / "Sent back") marked "from earlier records".
  - **Never aborts on bad dates:** all dates come from timestamp columns; the one JSON date read (latest sent-back photo
    for a Needs re-take capture) goes through a NULL-on-error helper `_vre_safe_ts` (regex guard + EXCEPTION block,
    created and dropped inside the migration) and falls back to `updatedAt`/`createdAt`.
  - Deterministic ids `vrebf_<captureId>_<version>_<0 submit|1 review>`; the API also sorts same-timestamp events by
    version + action rank (`compareEventsNewestFirst`).
  - Proven on real Postgres (PGlite): `api/src/visibility/visibility-review-events.migration.spec.ts` (imported, garbage
    dates, summaries, helper dropped, idempotent second run).
- **Lost-update guard:** `persistReview` writes the capture only if it is still the row that was read (same status,
  version, `updatedAt`) — Postgres re-checks under the row lock; a loser gets **409 "This visit was just changed by
  someone else — reload"** and writes no event. Approving an already-approved photo is a no-op (no second event).
  The **resubmit** has the same guard against the row it read (status, version, `updatedAt`): if a review landed in
  between, **409 "This visit was just reviewed — reload"** and nothing is written (no version, no event).
- **Imported captures in the dialog:** `GET /captures/:id` returns `imported: true` and nulls `approvedBy`; the header
  reads "Imported — old app approval on <date>" and the timeline never names the importing admin.
- **Tenant wipe:** `api/prisma/wipe-tenant-data.ts` deletes `VisibilityReviewEvent` first in the Visibility tree.
- **API:** `GET /v1/visibility/captures/:id` now also returns `reviewHistory[]` (newest first; actor name = snapshot,
  else the user's current name, else null → UI "Unknown user") and `lastReview` (latest review of the CURRENT version).
- **UI (admin capture dialog):** "Review history" timeline (who / what / which photo / reason / IST time; backfilled rows
  say "from earlier records"); header "Reviewed by <name> on <date time IST>"; an orange **Needs re-take** remarks box
  listing every sent-back photo + reason (the red banner still covers whole-capture Rejected).

### 17.5 Plain words in the UI + Bajaj screen fixes

`VISIBILITY_STATUS_WORDS`: SUBMITTED **Waiting for review** · APPROVED **Approved** · CHANGES_REQUESTED **Needs re-take** ·
REJECTED **Rejected** · no capture **Not captured yet** · window closed without approval **Missed**. Derived:
`VISIBILITY_CAPTURE_STATUS_LABELS`, `visibilityStatusLabel(status, {windowClosed})`, `CAPTURE_UI_STATE_LABELS`
(due/awaiting/approved/rejected/changes_requested/late), `captureUiStateLabel`, `VISIBILITY_SUMMARY_BUCKET_LABELS`,
`reviewActionLabel`. Used by: admin queue + filter + dialog, admin coverage report tiles, sales visibility list, outlet
"Visibility — this period" card, sales dashboard summary tiles, sales outlets badges, sales task subtitles, partner group
page, month report screen. Codes stay in data.
- **Missed** is used only once the window has closed for good: a `late` row the rep can still act on (task list, sales
  capture list) reads by its capture status instead (`actionableStateLabel`). A photo chip reads **Rejected** when the
  whole capture was rejected (reject-all), **Needs re-take** for a per-photo send-back.
- The dashboard 5-bucket logic is UNCHANGED (owner's earlier design): `partial` = "Partly approved" (Needs re-take with
  ≥1 photo approved); `rejected` = "Rejected / Needs re-take" (rejected, or Needs re-take with nothing approved).

- **Partner group page** (`GET /v1/partner/group/visibility`): PHOTO_APPROVAL tenants now read `VisibilityCapture` for
  the CURRENT window (IST, tenant frequency) — `mode: 'PHOTO_APPROVAL'`, `windowKey`, `window`, counts
  `{total, approved, waiting, needsRetake, rejected, notCaptured, notInScope}`, rows with `inScope` (out-of-scope group
  outlets listed as "Not part of visibility", not counted). AMOUNT_UPLOAD tenants: unchanged response (+ `mode`).
  A FAILED request shows "Couldn't load visibility…" in the section (never hidden). In scope = `visibilityUniverseWhere`
  narrowed to the group (§17.1) — so a group outlet not KYC-approved yet reads "Not part of visibility".
- **Sales dashboard + Tasks** ask for the AMOUNT_UPLOAD month in IST (`istMonthKey`), not the UTC month.
- **`GET /v1/visibility/outlet-statuses?outletCodes=&month=`** (was called by sales outlets/tasks/dashboard but did NOT
  exist → 404 → silently empty): implemented for AMOUNT_UPLOAD tenants (`admin-programs/visibility.service.ts
  getOutletStatuses`, controller `VisibilityOutletStatusesController`): visibility ON + mode AMOUNT_UPLOAD (PHOTO_APPROVAL →
  400), partner logins 403, SALES callers limited to their downline's assigned outlets, ≤2,000 codes, month YYYY-MM.
  FE `fetchOutletVisibilityStatuses` returns **null on failure** (chunks of 250 codes — keeps the URL well under header
  limits; the server cap stays 2,000) and every caller shows
  "Couldn't load visibility status" instead of fake "pending" tasks; the outlets page only calls it for
  `visibilityEnabled && visibilityCaptureMode === 'AMOUNT_UPLOAD'` (tasks/dashboard already gated by mode).
- Which tenants are AMOUNT_UPLOAD: mode defaults to PHOTO_APPROVAL and `bulkUpload` refuses other modes; per the docs
  Deoleo launched with visibility OFF and Bajaj is PHOTO_APPROVAL — so most likely NO tenant is AMOUNT_UPLOAD today.
  **Not DB-verified** (needs a read of `clients.features->>'visibilityCaptureMode'` on staging/prod).

### 17.6 Staging verification (2026-11-21, real logins, Bajaj staging) + photo-GPS note

All checks PASS on `release/2026-11-21`:
- **Review history** comes back inside `GET /v1/visibility/captures/:id` as `reviewHistory`. A new-app capture shows
  SUBMITTED by the rep (`backfilled: true`); an imported capture shows APPROVED with actor "Imported — old app approval",
  no admin named, `approvedBy` empty (§17.4).
- **Report screen = Excel**, identical for a Gifsy operator assumed into Bajaj and for CLIENT_ADMIN — Nov 2026 P1:
  in scope **4,149** = 11 Waiting for review + 2 Approved + 4,136 Not captured yet. MIS_USER gets a plain 403.
- **Operations funnel:** Gifsy sees the flag list (13 submitted, 2 duplicate-photo flags); CLIENT_ADMIN gets counts only
  (`flagDetailsAvailable: false`) and `/flags` answers 403 "available to Gifsy only".
- **Capture rule:** outlet-status for a not-KYC-approved outlet answers 200 `{inScope: false, canCapture: false, reason:
  "This outlet is not KYC-approved yet — visibility can be captured once its KYC is approved."}`; submit refuses with a
  400 (by design; not exercised). A **re-KYC** outlet (approved before, sent back for an address change) stays in scope —
  intended.

**Capture-form race fix — in prod since `4a48dc0d`:** Submit shows "Getting location…" while a photo's GPS is pending;
values are re-read after the submit-time wait; a manual location counts as pending; `uploadFile` never stays stuck.

**Location required (2026-11-21):** Bajaj prod `requireLocation` ON (owner) with `outletMasterGeo` ON. Server-side
staging test on Bajaj (rep SO, outlet 50727096 A.K Department): photo with no location → 400 "Location is required …
No location on: 'Window 1'"; no GPS at all → 400; photo + visit with location → SUBMITTED. Owner decision: location
required ON BY DEFAULT for every client incl. Deoleo (`feat/require-location-default`, in build) — Deoleo needs a fix
but is NOT distance-blocked (visibility blocks only under `outletMasterGeo` or its own `geoFence.enabled` + radius).
Detail: `LOCATION-GATE.md`.

**Photo-GPS overlap — `fix/gps-photo-overlap` (`0003f706`; owner-approved platform-wide 2026-11-21; shipped in
release/next → prod `13f5c555`):** concurrent precise-GPS acquires share ONE lookup (no early settle); TIMEOUT /
POSITION_UNAVAILABLE are transient, PERMISSION_DENIED latches; a reading older than the freshness window
(`GEO_ACQUIRE_FRESHNESS_MS`: 10 s then, 20 s from `fix/geo-freshness-20s` below) is never returned; a second photo
waits only the first lookup's remaining time — no added wait. **Changed by `89ce4fe0` (prod `fb14bdf5`, 2026-12-08):**
the visibility shutter's cap is 15 s (`GEO_ACQUIRE_PHOTO_MAX_MS`, precise-GPS tenants; other callers 5 s) and a reading
taken during the caller's own wait is kept even if older than the window (the cap fallback); hidden GPS fields never
block submit (`LOCATION-GATE.md`).

**Freshness 20 s + 15 s manual / submit-time fix — `fix/geo-freshness-20s` (owner-approved 2026-12-10; geo-fence
tenants only; not yet on staging/prod):** reps' phones deliver GPS readings only intermittently indoors, so the 10 s
window discarded valid at-the-outlet readings. Now:
- `GEO_ACQUIRE_FRESHNESS_MS` = **20 s** (`platform/src/lib/geo-acquire.ts`; matches the live Kwality app). A reading
  whose own timestamp is ≤ 20 s old may be used; older is ignored / aged out. A rep can move a long way in 20 s (bike,
  next shop), so the choice is **recency-aware** (`GEO_ACQUIRE_ACCURACY_WINDOW_MS` = 10 s): the most accurate reading
  wins only among readings ≤ 10 s old that agree with the newest one (distance ≤ the two accuracy radii combined —
  otherwise the rep moved); a 10–20 s old reading is used only when nothing newer exists (sparse indoor readings) and
  never early-accepts over a newer one. So a precise reading from the previous shop never beats a newer local one.
  Outlier guard (re-audit 2026-12-10): a SINGLE newest reading that disagrees with every other reading ≤ 10 s old is
  an uncorroborated jump — the older cluster's most accurate reading is kept and nothing early-accepts until a 2nd
  reading agrees with the jump (it then wins) or the cluster passes 10 s old (the newest then wins, so a real move
  still resolves within 10 s). Each reading's radius in the agreement check is capped at 100 m
  (`GEO_AGREEMENT_RADIUS_CAP_M`) so a 1,500 m cell fix does not "agree" with everything; readings with non-finite
  lat / lng / accuracy are ignored. FE-only: the api has no such constant (its `GEO_ACQUIRE_MAX_MS` /
  `GEO_ACQUIRE_TARGET_ACCURACY_M` in `geo-fence.helper.ts` are documentation mirrors, never read); the server's own
  fix-age rule is `capturedAt` ≤ 60 min / ≤ 10 min future (`visibility-location.helper.ts`), unchanged.
- The GPS field's manual **Capture location / Re-capture** and the **submit-time fill** (`ON_SUBMIT` /
  `captureGpsOnSubmit`) wait up to **15 s** (`GEO_ACQUIRE_PHOTO_MAX_MS`) like the photo (were 5 s). With a 20 s window
  the 15 s photo cap now sits inside the window, so the cap fallback (a reading taken during the caller's own wait,
  kept even if older than the window) rarely matters — it still applies to any caller whose window is narrower than
  its cap. While waiting, the geo-fence **Re-capture** button is disabled + `aria-busy` with a spinner and "Getting
  location…", and **Submit** reads "Getting location…" (not "Submitting…") during the submit-time fill. The capture
  sheet is keyed by outlet (`sales/visibility/page.tsx`) so no form state carries across outlets.
- A failed Re-capture with an earlier location stored says **"Couldn't refresh your location — your earlier location is
  kept."** (the earlier value stays); a failed first capture keeps "Could not get location. Please try again."
- Gate = `preciseGps` (`features.outletMasterGeo`), NOT `requireLocation` — the location gate defaults ON for every
  tenant incl. Deoleo. Deoleo / non-geo-fence tenants: no watch, the exact single `getCurrentPosition` call + copy.
- Other consumers: the KYC board photo (`app/sales/kyc/new/page.tsx`, also geo-fence-gated) uses the 20 s window via its
  pre-warm watch / one-shot acquire; its cap stays 5 s. `use-precise-gps.ts` only starts the watch (default options);
  `location-gate.ts` does not use `geo-acquire` (its own `getCurrentPosition` budget, unchanged).

**Rejection reason for reps (`732d3df3`, prod hotfix `46fa90da` 2026-12-07, ⚠️ platform-wide, owner-approved):** reject
needs a reason code (note optional), but rep screens showed only the note (148/222 Bajaj rejections showed nothing).
The sales list + outlet-card endpoints now add `rejectionReasonText` ("Code label — note", note-only / code-only,
"Other (no details given)") and `flaggedPhotos` for changes-requested; the visibility list, capture sheet, re-capture
form, outlet card and Tasks show it once each (2 lines on phones) and say "No reason recorded" instead of nothing.
Display-only; review logic unchanged.

## 18. Sales photo view (2026-11-24, TENANT-SCOPED — `feat/sales-visibility-photos`)

**What it does.** Sales managers can see THIS month's visibility photos for outlets in their own team, in the sales
app. Before this, sales users saw only the status and the re-take reasons; photos were visible only to Gifsy and the
client admin.

**Who sees it — one per-client setting.** `visibilityConfig.salesPhotoViewLevels` = a list of sales level CODES (the
same codes as `allowedSalesLevels`, e.g. `["XSR","SO","ASM"]` = Bajaj ISR / SO / ASM). Empty or absent = OFF. The key
is stored and returned ONLY when the list is non-empty, so a tenant that never sets it (Deoleo) gets exactly the same
responses as before. Set it in the Gifsy console → Visibility config → "Who sees team photos in the sales app". Both
writers (the Visibility config editor's `PUT /visibility/config` and the generic settings writer) keep a stored list
when a request leaves the key out, so an older editor tab never switches it off by accident.

**What a manager sees (only when their level is listed).**
- **Outlet page → "Visibility — this period" card:** under each window of this month that has a capture, a row of
  small photos, each with a badge — **Approved ✓**, **Needs re-take** (with the reason) or **Waiting** — plus who
  submitted it and when (India time). Tapping a photo opens it full screen with its own "Taken by" and time; swipe with
  one finger (or the arrows / arrow keys) to move between photos — a pinch never changes photo; the close button or Esc
  closes it. A photo that fails to load says "Photo couldn't load · Tap to retry".
- **Visibility screen:** quick chips **All / Waiting / Approved / Needs re-take** with counts (they apply on top of the
  other filters; a chip that empties falls back to All), and a **View photos** button on every outlet that has a
  capture this window — on a phone the buttons sit on their own line under the outlet name. The photos load only when
  the button is tapped. After a capture the list refreshes so the new capture's button appears.
- A capture's own submitter can always see that capture's photos this month, even if their level is not listed.
- Only the CURRENT version of a capture is shown (a re-taken older photo is never shown) and only this month. No GPS
  coordinates are ever sent — only "At the outlet / Away from the outlet / Location couldn't be verified" for photos
  that need a location check. Never a broken image.

**API.**
- `GET /v1/visibility/outlet/:outletId/status` — adds `photoView: true` and, per window with a capture, `photos`
  `{ captureId, windowKey, version, status, submittedBy, submittedAt, captureReason, windowClosed, photos: [{ fieldId,
  label, mediaKey, viewPath, status: approved | needs_retake | pending, reason, capturedAt, takenBy, fenceStatus? }] }`.
  Only when the caller's level is listed; otherwise the response is unchanged.
- `GET /v1/visibility/sales/eligible` — adds only the `photoView: true` flag (photos are never inlined in the list).
- `GET /v1/visibility/sales/captures/:captureId/photos` — one capture's photos. 403 when the level is not listed, the
  outlet is outside the caller's team, or the capture is from another month; 404 when the capture does not exist.
  Since 2026-12-10 it is ALSO open, on every client, to the rep who may re-capture that capture (§19).
- Photos are read through the same signed-in media stream the admin review queue uses
  (`GET /v1/visibility/captures/media?key=`).

**Media stream check (sales roles only, only for a tenant with the setting) — fail-closed.** On these tenants a rep's
capture photo is uploaded to `visibility-media/<client>/u/<userId>/<YYYY-MM>/…` (the key names the uploader). For a
sales caller a photo key is served only when it is (a) a sample image of the active capture form, (b) the caller's
OWN upload of this month (the capture form's read-back before submit — the form shows the phone's local copy first
anyway), or (c) a photo of the current version of a this-month capture that the caller submitted, or of an outlet in
the caller's team while the caller's level is listed. Everything else → 403 "You don't have access to this photo.":
another team's photo, an older month, a level that is not listed, an old-format upload (ownership can't be proven), an
imported old-app photo. *(Superseded 2026-12-22, §22: an OLDER version's photo of a this-month capture the caller may
view is now served — "Previous attempts".)* Gifsy / client admin access is unchanged. Tenants without the
setting keep exactly today's behaviour (same upload key, same media rules) — this was deliberately NOT applied to every
tenant (that would be a platform-wide change needing owner approval). On these tenants a sales caller's photo response
is `Cache-Control: private, max-age=300` (the key never changes and access is re-checked on every request), so the full
view re-uses the thumbnail's download; every other caller keeps `no-store`.

**No borrowed photos.** On these tenants a capture is accepted only when every photo is the rep's own upload or exactly
the photo that field held on the capture's previous version (a carried-forward photo); anything else → 400 "Photo must
be taken in this visit." (so nobody can submit a known photo key and then read it as its submitter). The own-upload
read-back accepts the key's UTC month only between 00:00 and 05:30 IST on the 1st (otherwise the IST month). The
private-cached photo response also sends `Vary: Cookie, Authorization`. Photo links from the sales viewer carry the
capture id (`&c=`), so the check reads that one row and confirms the photo is on it (falling back to the month scan).
A rep whose level is not listed still gets **View photos** on the captures they submitted (`ownCapture` on the list).

**Levels are checked.** Both writers check `salesPhotoViewLevels` against the client's real sales levels
(case-insensitive; stored in the client's own spelling). An unknown code is refused with a plain message. The console
lists only the client's real levels (`GET /v1/visibility/config/sales-levels`).

**Who took which photo.** When a re-take keeps an approved photo from an earlier version, that photo keeps its own
"Taken by" and time (from the version that first held it). The capture line reads "Submitted by X · time" for the
current version. A whole-capture rejection shows its reason once. Once the window has closed, a photo nobody reviewed
reads "Not reviewed".

**Speed.** The Visibility list makes no extra photo reads; photos are fetched per capture on demand. The outlet card
reads the form version(s), the capture's stored versions (by capture id) and, only if a photo needs a location word,
the outlet reference — a fixed number of reads. Each image request = cached settings + cached photo field ids (60 s
per client) + one capture lookup on the (client, window) index + one sales-user read + cached team reach (60 s).

## 19. Re-capture sheet shows the photos (2026-12-10, ⚠️ PLATFORM-WIDE — owner-approved in session: "Approved + flagged photo, all clients" — `feat/recapture-show-photos`)

**Problem.** On "Re-capture flagged photos" (a `CHANGES_REQUESTED` capture with per-photo reviews) the kept photo said
only "Approved — kept from your last submission" and the flagged one only "Flagged for re-capture · <reason>" above an
empty camera box — the rep could not tell which POSM was approved or what was wrong with the flagged shot.

**What the rep sees now (every client, no flag; reviewer side unchanged).**
- **Kept photo:** the approved photo itself as a 64 px thumbnail beside the same "Approved — kept from your last
  submission" words. Tap → the shared full-screen viewer (`SalesPhotoLightbox`, swipe / arrows between the capture's
  photos, status badge, reason, "Taken by"). The viewer header shows the CURRENT form's label for each field (the same
  label as the row), falling back to the stored label.
- **Each flagged photo:** under its red "Flagged for re-capture · <reason>" banner, a small **"Your last photo"**
  thumbnail (tap to enlarge), then the camera as before. Several flagged photos → one row each.
- **States (never block capture):**
  - loading → a fixed 64 × 64 placeholder per row (no layout jump; the sheet still shows the form only once the guide
    settles) + ONE screen-reader live region for the whole list ("Loading your last photos…"), never one per row;
  - the list was **refused** (a 4xx — e.g. the capture is no longer re-capturable) → the server's message shown ONCE,
    plainly, above the photo rows; **no Retry** (retrying cannot change the answer); rows keep their fixed box;
  - the list **failed** (offline / 5xx / 408 / 429 / a cut-off reply) → "Couldn't load your last photos" ONCE above
    the rows with ONE **Retry** for the whole list (one refetch per tap);
  - one image failed → that row alone says "Couldn't load photo · Retry" (reloads that image with a cache-buster);
  - the capture holds no photo for a field → "No photo on record" in the row, and a carried-forward field then reads
    **"Not in your last submission"** (never "kept"); "Approved — kept from your last submission" only where a photo
    exists (or while the list is still loading / failed, when it is unknown).
- Alt text: "Approved photo 2" / "Your last photo 3" (label "Photo N"), otherwise "Approved photo: <label>"; thumbnails
  are buttons named "<alt> — tap to enlarge" (the visual "Tap to enlarge" hint is `aria-hidden`), `loading="lazy"` +
  `decoding="async"`. The media stream's `Cache-Control: no-store` is deliberate (the Cloudflare edge-cache leak) and is
  NOT relaxed for these thumbnails.
- The viewer is portalled to `<body>` (like `GuideImageViewer`): the form sits inside the sheet's
  `hidden={locationGate.blocking}` area, and a viewer inside it could vanish while still holding the body scroll lock and
  focus trap.
- Only the partial re-capture loads photos; a whole-capture REJECTED re-shoot and a fresh capture make no photo request.
  A late answer for an earlier capture id / attempt is dropped.

**Access rule (owner 2026-12-10): anyone who may resubmit the capture may see its photos** — on every client, including
clients with `salesPhotoViewLevels`. `GET /v1/visibility/sales/captures/:captureId/photos` (same endpoint, no new path)
returns the CURRENT version's photos per `fieldId` (the flagged photo is still on the current version, status
`needs_retake`; kept ones `approved`). The **re-capture right** (`mayRecapture`) mirrors `resubmitCapture`'s WHOLE gate
and returns false rather than throwing: Visibility on, a sales caller, the capture is `REJECTED` / `CHANGES_REQUESTED`,
in the CURRENT window, the caller's level is in `allowedSalesLevels`, the tenant is in **photo-approval mode**, the outlet
is in the caller's team AND **still in visibility scope** (`isOutletInScope` — the same `visibilityUniverseWhere` rule as
`loadInScopeOutlet`: a deleted / deactivated / not-interested / parked / out-of-scope-type outlet grants nothing). Checks
run cheap-first: status → level → window (in memory), then the team reach, then mode + outlet scope — reach and scope are
loaded lazily, only when the earlier checks pass.
- **Clients WITHOUT `salesPhotoViewLevels`:** the re-capture right is the ONLY way in. Anything else → 403 "Your last
  photos aren't available — this visit can no longer be re-taken. Close and reopen to refresh." (about the capture, not
  the role — the usual cause is a stale list) — and an unknown / other-tenant capture id gets the SAME 403 (no existence
  probe). The live region mounts empty and inserts "Loading your last photos…" a tick later so screen readers announce it.
  The "own submitter" A3 rule stays a photo-view-client rule.
- **Photo-view clients:** unchanged otherwise — unknown capture → 404, another month → 403 "Only this month's visibility
  photos can be viewed." (checked first), then the submitter (A3), OR the re-capture right, OR a listed level (else 403
  "Your role cannot view visibility photos.") with the outlet in the caller's team (else 403 "This outlet is not within
  your team.").
- **Media stream** (`GET captures/media`): on photo-view clients it accepts the same re-capture right for a key on that
  capture's current version (its row read selects `status` + `windowKey`); team reach and the (mode + outlet-scope)
  result are cached per (tenant, user) / (tenant, outlet) for 60 s. On clients without the setting the stream is a
  no-op, exactly as before.

**Tests.** `api/src/visibility/visibility-sales-photos.spec.ts` (re-capture right: OFF-tenant grant, REJECTED too,
SUBMITTED/APPROVED refused, capture level / team / current window / photo-approval mode / outlet in scope (deactivated,
empty scope) required, submitter alone not enough on OFF clients, OFF-tenant unknown id = the same 403 as denied,
photo-view client with an unlisted level, photo-view 404; every refusal asserted by its message; cheap checks skip the
reach / scope reads; media stream grant + each missing condition + caching + still a no-op on OFF tenants).
`platform/src/components/visibility/__tests__/recapture-photos.test.tsx` (thumbnails, alt text, lazy/async, viewer
current label + portal, one live region, 4xx message once without Retry, 5xx one Retry refetching once, image-failed,
"No photo on record" / "Not in your last submission", stale answer dropped, hook) and `capture-sheet.test.tsx` VCS-P
(requests only on the partial re-capture, failure never blocks submit).

## 20. Forms without a separate GPS field — per-photo locations satisfy the geo-fence check (2026-12-10, ⚠️ PLATFORM-WIDE — owner-approved in session — `fix/form-photo-location-counts`)

**Problem.** With `visibilityConfig.geoFence.enabled`, the Form builder and the Config tab refused to save unless the
form had a GPS Location (`GPS_POINT`) field or "Capture GPS on submit" — `formCapturesLocation()` ignored photos that
record their own location. Bajaj's photos already carry per-photo fixes (`geotag` + `geoFenceRequired`), so its "Geo tag
1/2" fields were redundant but could not be removed.

**Rule now** (`platform/src/lib/visibility-types.ts` `formCapturesLocation`, mirrors the capture service's path choice):
a form records a fence-checkable location when it has a CAMERA field with **both** `geotag` and `geoFenceRequired`
(per-photo path), OR `captureGpsOnSubmit`, OR a `GPS_POINT` field (legacy path). A **geotag-only** photo does NOT count:
with no fence-required photo the server takes the legacy single-GPS path, and with no GPS field there is nothing to fence
(non-gated tenants then refuse every capture: "A valid GPS location is required…"). A fence-required photo without
`geotag` records no fix on most tenants, so it does not count either (the builder links the two checkboxes). The warning
and save messages now tell the admin to tick both photo boxes (or add a GPS field). Server: `validateFormSchema` never
required a GPS field for the fence — unchanged; `captureGpsOnSubmit` still requires a GPS field (it fills GPS fields),
and the builder refuses that combination with "Capture GPS on submit is on but no GPS Location field exists — add one
or turn it off."

**Review screen pins** (`adminGetCapture` → `capture.geo[]`, built from the capture's OWN `formVersion` snapshot, so
captures taken on an older form version keep their Geo tag pins from stored values): each GPS ref now carries
`usedForFence` — true only on the legacy path (no fence-required photo) for the FIRST `GPS_POINT` (the one
`extractCaptureGeo` fences) — and EVERY GPS ref (the fenced one too) carries `ownDistanceMeters`: its OWN distance to
the same fence reference the per-photo badges use (`fenceDistanceMeters`; null when not measurable or when the value is
not a real fix — `isRealFix`, so a 0,0 "no location" value never reads as thousands of km).
- The **fenced** GPS pin keeps the capture's verdict dot (the verdict IS from that field) but shows its OWN distance.
  The stored capture distance / captureLat/Lng can NOT be used for it: on location-gate tenants the stored location is
  re-pointed to a representative fix (`firstRealFix`: a new tagged photo → the submit-time `captureGeo` → a GPS field),
  which can be a different fix from the field — e.g. a GPS form with "Capture GPS on submit" where the submit-time fix
  differs from the field's value.
- Any **other** GPS field (e.g. a Geo tag on a per-photo-fenced form) is labelled "<label> (not used for the geo-fence
  check)", has no verdict dot, and shows only its own distance.
- The **"Capture location"** pin (stored captureLat/Lng + stored distance): with no fenced GPS ref it carries the capture
  verdict as before (the photos' fix); with a fenced GPS ref whose value differs from the stored location it renders
  as "Capture location (saved with the capture; not used for the geo-fence check)" — its own distance, no verdict dot;
  when they are the same fix it is not repeated. The stored columns are Prisma Decimals and arrive as JSON strings —
  the drawer coerces them with `Number()` (previously a string lat/lng rendered "no fix captured").
Per-photo badges unchanged. An older API response without `usedForFence` / `ownDistanceMeters` renders as before.

**Builder warning (non-blocking).** When every geotagged + fence-required photo is optional or conditionally shown
(`visibleWhen`) and the form has no GPS field (`fenceLocationMayBeMissing`), the builder shows an amber
"may have no location" warning: a capture submitted without those photos is saved with no location (flagged
unverifiable when the geo-fence is on). Save stays allowed.

**Consumers checked (no change needed):** submit fence (`visibility-capture.service.ts` per-photo path never reads a GPS
field; captureLat/Lng = worst photo, or on location-gate tenants the first fresh photo fix), `visibility-location.helper.ts`
(tagged photos count as location fields; a GPS field is never required), the capture form ON_SUBMIT fill (no GPS field →
skipped, no wait), the sales capture sheet (`captureGeo` only), export `visibility-captures.ts` (CAMERA columns +
capture-level location only), location-compliance report / digest / operations dashboard (captureLat/Lng + per-photo
`geoFenceRequired`).

**To do after release (Bajaj):** (1) in the Form builder turn OFF "Capture GPS on submit" first (it requires a GPS
field — the builder refuses to save it without one), then (2) delete "Geo tag 1" / "Geo tag 2" and save the new form
version, then (3) on staging open an OLD capture in the review drawer and verify its Geo tag pins still show (they come
from that capture's own form-version snapshot — confirm the snapshot row is present).

**Tests.** platform `visibility-types.test.ts` (formCapturesLocation: tagged+fenced counts, geotag-only / fence-only /
non-CAMERA do not; fenceLocationMayBeMissing), `visibility-form-builder.test.tsx` VISFORM7–10,
`visibility-config-editor.test.tsx` VISCFG4b, `visibility-capture-queue.test.tsx` VISQ37–41 (VISQ40: fenced GPS field
vs a different stored submit-time fix; VISQ41: same fix → one pin); api `visibility-review.service.spec.ts`
(usedForFence / ownDistanceMeters incl. the fenced ref on a location-gate GPS form whose stored fix differs, 0,0 → null,
snapshot version, two-GPS legacy form, no-GPS form), `visibility-capture.service.spec.ts` (zero-GPS form accepted on a
non-gated tenant and on a location-gate tenant, stored fix = first photo), `visibility-form.helper.spec.ts`.

## 21. Form conditions — "is one of" + the Programme (outlet) source (2026-12-15, ⚠️ PLATFORM-WIDE — owner-approved 2026-12-15 — `feat/visibility-in-op`)

**Why.** Bajaj wants Photo 2 shown for sub-programme **Privilege OR TOT**; a single clause could only say "is Privilege".
TOT may be stored as the outlet's **programme** (`Outlet.programName`) rather than its sub-programme, so a programme
source was added too.

**Form conditions (the rules).** A field's `visibleWhen` ("Show only when…") / `requiredWhen` ("Required only when…") is
ONE clause `{ fieldId, op, value, values? }`.
- **Sources:** another form field, or an outlet attribute resolved server-side from the outlet master:
  `__subProgram__` ("Outlet Sub-Program" ← `Outlet.programCategory`) and `__program__` ("Programme (outlet)" ←
  `Outlet.programName`). `OUTLET_CONTEXT_FIELD_IDS = ['__subProgram__', '__program__']` — the api
  (`api/src/visibility/visibility-types.ts`) and platform (`platform/src/lib/visibility-types.ts`) copies MUST match.
  Anti-spoof unchanged: any client-sent `__…__` key is stripped and the server ctx (`outletContextValues`) is injected
  last; ctx keys are never stored in `formValues`.
- **Operators:** `eq` "is", `neq` "is not", `contains`, `gt` / `lt`, and **`in` "is one of"**. The first five keep their
  original EXACT semantics — no saved form changes meaning. ⚠️ In particular **`__subProgram__` "is" stays an EXACT
  match** (same letters and case; saved Bajaj clauses depend on it) — the builder says so under the field and steers
  outlet sources to "is one of". The ONE exception: "is" / "is not" on the NEW `__program__` source compare
  normalised (no saved clause used it; programme names vary in case/spacing across uploads).
- **`in` representation:** the list lives in a separate `values: string[]`; `value` stays a string ('' by convention). So
  every old clause (no `values` key) is byte-identical and valid, and the validator is strict:
  `in` needs 1..100 non-blank strings, distinct after normalisation; any OTHER op carrying `values` is refused
  ("values is only allowed with the "is one of" (in) operator") instead of being silently ignored.
- **`in` match:** `normaliseClauseValue` = trim + collapse internal whitespace + lower-case, on both the source value
  and each listed value; a blank source never matches; a malformed clause (no list) is false, never a throw. An
  ARRAY source (a MULTI_SELECT answer) matches when ANY selected element is listed (`["Rose","Lily"]` in `[Lily]` →
  true). Implemented identically in the api `evaluateClause` (visibility-form.helper) and the platform
  `evaluateClause` — the phone's show/hide + required marker and the server's submit gate / partial re-take list cannot
  disagree. `recaptureMissingFields.clauseValues` carries a multi-select answer as a string ARRAY (not `String(raw)`
  "a,b"), so the phone's re-take evaluates exactly like the capture (`String(array)` is unchanged for the string ops).
- **Excel export "Not applicable":** a photo slot with no photo reads "Not applicable" unless it is VISIBLE AND REQUIRED
  at that outlet — the guide / review gate's `applicableCameraFields` rule (so Photo 2 `requiredWhen __subProgram__ in
  [Privilege, TOT]` at an Elite outlet, or a plain optional slot left empty, is "Not applicable"; a required slot
  left empty stays blank = a real gap). The About legend reads "Blank = a required photo is missing."

**Builder.** The operator list gains "is one of". With an outlet source it shows a checkbox list
(`ScopeMultiSelect`) of LIVE values from `GET /admin/kpis/scope-options` (the same lists the Config tab's program
narrowing uses) — sub-programmes also include the tenant's configured `outletCategories`; with a choice field, that
field's options; otherwise (text/number field, or the live list empty/unavailable) a typed comma list. "Programme
(outlet)" with "is" offers a dropdown of live programmes (free text when none). Enabling a condition on an outlet
source, or picking an outlet source, starts on "is one of" (empty list). Switching to "is one of" seeds the list from
the old value; switching back keeps the first listed value, drops `values` and shows an amber notice naming the
removed values; changing the source under "is one of" clears the list.

**Consumers traced (all go through the ONE `evaluateClause` per side + `outletContextValues`):** capture form
reservedValues (`VisibilityCaptureForm`, now `outletContext={{ subProgram, program }}` from the sales sheet), submit /
resubmit / partial re-take merge (`visibility-capture.service.ts` persistCapture ctx — `loadInScopeOutlet` already
selected `programName`), the rep list's re-take missing fields (`recaptureMissingFor` ← outlet rows with `programName`),
the rep's guide (`getOutletGuide` → `guidePhotoFields`) and the guide preview (`visibility-guide.service.ts`), the
phone guide notice (`guideShownFieldIds`), review drawer context + review guide fields (`visibility-review.service.ts`,
now selecting `programName`), the location gate (`visibility-location.helper.ts`, via the capture service's evalValues),
the Excel export (`exports/kinds/batch1/visibility-captures.ts` "Not applicable" = not (visible AND required) + guide
columns). The points engine,
report / metrics / sales photo views do not evaluate clauses. The Scheme enrollment form engine has its own
`VISIBLE_WHEN_OPS` and is unchanged.

**⚠️ Rollout order:** save a form that uses "is one of" (or the Programme (outlet) source) ONLY after this release is
live on that environment AND reps have reloaded the app — an older cached app build does not know `in` / `__program__`
and would evaluate such a clause as false (hiding / not requiring the photo on the phone, while the server requires it).

**To do after release (Bajaj, owner):** in Visibility → Form, open Photo 2 → "Show only when…" (and "Required only
when…" if used) → choose the source (Outlet Sub-Program, or Programme (outlet) if TOT is a programme) → "is one of" →
tick Privilege + TOT → Save (new form version). Older captures keep their own form-version snapshot.

**Tests.** api `visibility-form.helper.spec.ts` ("is one of" block: normalised match, eq stays exact, Bajaj
`__subProgram__ in [Privilege, TOT]` form, `__program__` form, re-take list, every malformed `in` message, old shapes
still valid), `visibility-capture.service.spec.ts` (`__program__ in` requires Photo 2 at a TOT-programme outlet; other
programme submits one photo; client-sent `__program__` ignored + not stored); platform
`visibility-clause-in.test.ts` (same case table as the api), `visibility-form-builder.test.tsx` VISFORM11–14.

## 22. Previous attempts — photo beside the reason + per-photo attempt history (2026-12-22, ⚠️ PLATFORM-WIDE — owner-approved 2026-12-22 — `feat/visibility-previous-attempts`)

**What.** Within the CURRENT capture window, every sales surface that shows a rejection reason (Visibility list row,
capture sheet, outlet "Visibility — this period" card, Tasks) now shows the rejected photo itself BESIDE its reason
(fixed thumbnail, tap → full screen) and, per photo, a collapsible **"Previous attempts (N)"**: every earlier photo of
that field this window, oldest → newest, each with a decision chip (Approved / Rejected / Waiting / Replaced) + reason.
The partial re-take sheet keeps "Your last photo" and shows the earlier attempts under it (open by default). The admin
review dialog shows each photo's earlier attempts (images, decision, reason, reviewer name, date) under the current
photo so the reviewer can compare. No schema change (old photo files were never deleted).

**Source of truth (pure helper `api/src/visibility/visibility-photo-history.ts`).** An *attempt* = one distinct photo key
of one field across the capture's versions (`VisibilityCaptureSubmission.formValues`, frozen per version); a photo
carried forward unchanged (approved photo kept on a partial re-take) is ONE attempt, dated / attributed to the version
that first held it. Decisions: `VisibilityReviewEvent` is authoritative (PHOTO_APPROVED / PHOTO_REJECTED for that field;
CAPTURE_APPROVED_ALL / CAPTURE_REJECTED_ALL for every photo the version held — a reject-all is mapped onto each photo,
`wholeCapture: true`), events across every version that held the photo first (newest version, newest event wins);
only when no event exists, the version's `photoReviews` snapshot, then (current version) the live row, then (legacy
version) its own `status = REJECTED` + rejection columns. An EARLIER version's decision carries to a later version that
still holds the same photo only when it is an APPROVAL (exactly what resubmit carries) — a rejected photo re-sent
unchanged reads `PENDING`, not "rejected". No decision → `PENDING` for the current photo, `REPLACED` for an older one.
Sales never gets a photo field unknown to every stored form (the media check could not serve it); admin sees it as
"Photo". Reviewer: admin = the event's name snapshot (else the
user's current name; imported capture = the old-app label); sales = the role word "Reviewer" only (the sales read never
selects actor columns).

**API.**
- `GET /v1/visibility/sales/captures/:captureId/history` → `{ captureId, windowKey, currentVersion, status, photos:
  [{ fieldId, label, attempts: [{ attempt, version, mediaKey, viewPath, submittedAt, submittedBy, decision, reasonCode,
  reasonLabel, reason, reasonText, wholeCapture, reviewer, reviewedAt, current }] }] }`. SAME access rule as the
  capture's current photos (`assertSalesCaptureView`, shared with `…/photos`): tenant-scoped; photo-view tenants —
  current month, and submitter OR re-capture right OR listed level + outlet in team; other tenants — the re-capture
  right only (unknown id = the same 403).
- `GET sales/eligible` rows and `GET outlet/:id/status` windows gain `rejectionPhotos: [{ fieldId, label, reason,
  viewPath, previousAttempts }]` — ONLY on a REJECTED / CHANGES_REQUESTED capture the caller may view (the same rule,
  evaluated without per-row reads: the list/card are already team + scope filtered; re-capture = capture level +
  photo-approval mode + current window). CHANGES_REQUESTED → the rejected photos with their own reason; REJECTED → every
  photo, reason null (the capture reason is shown once) unless a photo's own reason differs. Absent otherwise — a
  caller without access (or a tenant with visibility off) gets exactly the payload of before. Cost: ≤ 2 batched reads
  (sent-back captures' answers + their versions), none when nothing is sent back; the outlet card shares its one
  versions read with the photo strip.
- Admin `GET captures/:id` gains `capture.photoHistory` (audience admin) and `submissions[].submittedBy.user.name`.
- Media stream (`assertSalesMediaAccess`, photo-view tenants only — other tenants' sales media rule is unchanged): a key
  not on any current version is looked up in the current-month versions (`capturesHoldingOlderKey`): with the `c` hint,
  that capture's own versions FIRST (no month-wide scan on the normal path); only a wrong / stale hint falls back to the
  month scans (current versions, then versions by exact JSON match, then their captures) and then judged on the CAPTURE by the
  same rule as its current photos. Still 403: another team's capture, another tenant (left to viewMedia's prefix pin),
  another month, a capture the caller can't view. Admin path unchanged.

**UI.** `platform/src/components/visibility/PhotoAttempts.tsx` — `RejectionPhotoList` (thumbnail beside reason +
`PreviousAttempts`), `PreviousAttempts` (disclosure, `aria-expanded`; loads the history on first open — one request per
capture shared by all its photos for 30 s; skeleton / refusal (server words, no Retry) / failure + Retry / "No earlier
photos"), `attemptAlt` ("Attempt 2 — rejected: Photo is blurry / unclear"), full screen via `SalesPhotoLightbox`.
Wired into `VisibilityRejectionNote` (replaces the text photo list when `rejectionPhotos` is present; the outlet card's
photo strip then hides its own per-photo reasons — `hidePhotoReasons`), the Tasks page (`VisibilityTaskItem.rejection`),
the capture sheet (whole-reject banner + partial re-take `previousAttempts` prop) and the admin dialog
(`PreviousAttemptsPanel` in `PhotoCard`, opens full size in a new tab like the current photo).

**Tests.** `api/src/visibility/visibility-photo-history.spec.ts` (assembly: per-photo reject, reject-all, carried
approved photo, multiple rejections, event precedence, reviewer wording, rejectionPhotos), `visibility-sales-photos.spec.ts`
(history endpoint access, list/card `rejectionPhotos`, older-photo media access incl. non-team / not-listed / other
month / look-alike / other tenant), `platform/.../__tests__/photo-attempts.test.tsx`, `admin/__tests__/visibility-capture-queue-attempts.test.tsx`.

**Independent audit (2026-12-22).** Access rules: no finding. Fixed from it: the hinted older-photo read ran a
month-wide scan first (per image); approvals-only carry-forward; legacy-version fallback; sales unknown-field drop;
Tasks subtitle no longer repeats the per-photo reasons shown beside the photos; history-cache race; thumbnail state
reset on a new photo (`key={viewPath}`).

**Follow-up (2026-12-22, same branch, after merging develop `aff160d2`) — the known gaps closed:**
1. Whole-capture re-take sheet: each photo field of the full form shows its rejected photo ("Your last photo", tap →
   full screen) + earlier attempts (open) inline above the camera (`RejectedFieldHistory`, form prop
   `rejectedRetake`) — the same layout as the partial re-take; the banner keeps only the reason.
2. Admin dialog photo-height rule counts the attempts panels: the tallest `[data-attempts-panel]` + the "no current
   photo" block are MEASURED (ResizeObserver; `ATTEMPTS_PANEL_EST_PX` estimate before layout) and come off the photo
   height with the guide space (`photoExtraPx`). No earlier photo anywhere → classes byte-identical.
3. Admin dialog: a field with earlier photos but NO current photo is listed under the photos ("<label> — no current
   photo") with its attempts (own "Earlier photos" section when the capture has no current photo at all).
4. Outlet card (photo-view managers): each photo appears ONCE — the rejected ones beside their reason, the strip shows
   only the rest (no strip at all when nothing is left — never "No photos in this capture").
5. Sales list + outlet-card `photoReviews` carry `status / reasonCode / reason / reviewedAt` only — the reviewer's user
   id is admin-only (`salesPhotoReviews`). Tenants without visibility never reach these endpoints (unchanged).

**Known limits.** Current window only (by design).

## 23. Approve-override — approve a rejected photo (2026-12-23, TENANT-SCOPED — Bajaj — `feat/vis-approve-override`)

**Owner ask.** A Gifsy reviewer can OVERRIDE a rejection and approve a photo / capture that was already rejected —
Bajaj only; every other tenant (LIVE Deoleo) byte-identical.

- **Switch:** `visibilityConfig.allowApproveOverride` (boolean, default OFF, strict `=== true`; the effective config
  carries the key ONLY when `true`). Edited on **Admin → Visibility → Config → "Review" card** ("Allow reviewers to approve
  a rejected photo (override)") via `PUT /v1/visibility/config` (GIFSY_ADMIN, `visibility:write` — same gate as every
  other visibility switch). ABSENT key on either writer (`setConfig` and the generic `PUT /admin/settings`) carries the
  stored value; stored only when `true`.
- **Server (`VisibilityReviewService.approve`):** body `{ overrideRejected: true, expectedVersion }` (DTO
  `ApproveCaptureDto`; today's `{}` unchanged). Honoured only when the switch is ON (read FRESH, cache busted) AND the
  capture is `CHANGES_REQUESTED` / `REJECTED` AND `expectedVersion === currentVersion` (else 409 "reload"). Switch OFF /
  flag absent → today's refusal text exactly. APPROVED → still refused. Every present photo → APPROVED, status derived
  exactly as a normal approve (a required-but-missing photo still keeps it SUBMITTED) through the same
  `persistReview` (status/version/updatedAt lost-update guard).
- **Downstream:** approval has NO inline payout/invoice/TDS trigger — every consumer reads `VisibilityCapture.status`
  (points engine `points-engine-visibility.loader.ts`, report, Excel, dashboards, digest). The override writes the same
  row state as a normal approve, so it counts identically (unit-proven: "PAYOUT PARITY").
- **History:** `CAPTURE_APPROVED_ALL` + `reasonCode 'APPROVE_OVERRIDE'` + reason listing the overridden photos → "Approved
  (overriding an earlier rejection)". Per-photo approve of a rejected photo (`reviewPhoto`) was ALREADY allowed on every
  tenant and stays so; with the switch ON its `PHOTO_APPROVED` event also carries the marker.
- **UI:** `VisibilityCaptureQueue` footer shows "Approve anyway (override rejection)" next to Reject only when the
  detail carries `allowApproveOverride: true` (added by `adminGetCapture` only when ON) and the capture has a rejected
  photo on a Needs re-take / Rejected version → confirm step → approve with the override.
- **Window must be open (owner 2026-12-23):** an override (approve-all with `overrideRejected`, and — switch ON only — a
  per-photo approve of a REJECTED photo) is refused with 400 "This window has closed — a rejected photo can no longer be
  approved by override." once the capture's window has closed. "Closed" = `windowClosedSafe` (`visibility-metrics.ts`,
  the same rule behind "Not approved — window closed"; a key the current frequency lacks counts as closed). Switch OFF:
  per-photo unchanged on every tenant; normal approvals never window-checked. UI: "Approve anyway" (and, switch ON, a
  rejected photo's per-photo Approve) shows disabled with that reason when the detail's `windowClosed` is true.
- **Audit fixes (2026-12-23):**
  - **Stale view → 409** "This capture changed — reload and review again": every override (approve-all AND per-photo)
    must carry `expectedVersion` + `expectedUpdatedAt` + `expectedRejectedFieldIds` (the CAMERA fields holding a photo whose
    review is REJECTED, as the screen lists them); any mismatch / missing value → 409, nothing written. The UI then
    closes the confirm, reloads the detail and shows the message.
  - **Override must approve:** if the derived status after an approve-all override is not APPROVED (a required photo was
    never captured) → 400 "A required photo is missing — the rep must add it before this can be approved.", nothing written.
  - **Owner-only switch:** `PUT /visibility/config` refuses a CHANGE to `allowApproveOverride` from anyone but GIFSY_ADMIN
    (403; unchanged / absent passes) and writes a dedicated audit row (`visibilityConfig.allowApproveOverride`, before →
    after, actor). The generic `PUT /admin/settings` refuses any change to it (403). The Config toggle is disabled for a
    non-owner with "Only a Gifsy Admin can turn this on or off."; the editor sends the key ONLY when changed in-session.
  - **Strict booleans:** `overrideRejected` accepts only boolean `true`; `allowApproveOverride` only a real boolean (raw
    value — the global implicit conversion would turn the string "false" into true).
  - **Excel:** "Approved by override" (Yes / blank) after "Overall remark" — ONLY when the tenant switch is ON (Deoleo's
    workbook unchanged); one batched `visibility_review_events` read per page (override-marked approvals of the current
    version).
- **⚠️ PLATFORM-WIDE (owner-approved 2026-12-23, relayed by the coordinator): a REJECTED photo can no longer be approved
  with the switch OFF.** `reviewPhoto` APPROVED on a photo whose review is REJECTED → 400 "This photo was rejected — the rep
  must re-take it before it can be approved." on every tenant without the switch (incl. Deoleo); the per-photo Approve is
  hidden on rejected photos. With the switch ON it is an override (stale-view guard, window open, marked, behind the same
  confirm as "Approve anyway"). Approving a pending photo and rejecting are unchanged.
- **Override grace period (owner 2027-01-01, TENANT-SCOPED — Bajaj = 3, `feat/override-grace`):**
  `visibilityConfig.overrideGraceDays` (integer 0–10, default 0; the effective config carries the key ONLY when 1–10 is
  stored, so every other tenant is byte-identical). The override (approve-all AND per-photo, switch ON only) stays allowed
  until the END of IST day `window last day + N` — e.g. the December window (last day 31 Dec) with N=3 → allowed through
  3 Jan 23:59:59.999 IST, refused from 4 Jan 00:00 IST with the same 400 text. N=0 = exactly the rule above. Helpers:
  `overrideGraceDates` / `isOverrideGraceOver` in `visibility-window.helper.ts` (reuse `windowBoundsForKey`, the same window
  end as `isWindowClosed`). `windowClosed` (queue / report / Excel "Not approved — window closed") is UNCHANGED; rep
  re-take / resubmit rules are UNCHANGED (they never used this check). `adminGetCapture` adds `overrideGrace:
  { windowClosedOn, allowedUntil }` (IST dates) ONLY while the switch is ON, the window closed and the grace is running;
  the dialog then keeps "Approve anyway" enabled with "This window closed on 31 Dec — override allowed until 3 Jan, 11:59
  pm IST (grace period)." Setting: Admin → Visibility → Config → Review card "Override grace period (days after the window
  closes)" — owner-only (GIFSY_ADMIN; 403 otherwise), dedicated audit row `visibilityConfig.overrideGraceDays`, sent only
  when changed; the generic `PUT /admin/settings` refuses a change and carries an absent key. No points-calc change —
  compute the month's points only after the grace ends (help text says so). Also fixed: a not-allowed "Approve anyway"
  (footer + per-photo) is now visibly disabled (grey, no hover, not-allowed cursor, `aria-disabled`, described by the reason).
