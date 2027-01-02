# Visibility campaigns + client Visibility Auditor (Deoleo) — DESIGN (backend Phase 1+2 + FE lanes A/B/C built and integrated on `feat/visibility-campaigns`; audit fix round + owner from-month decision on `feat/vc-fix` — both unpushed; staging still to do)

Status: ✅ APPROVED by owner 2026-12-31 ("yes, approve as recommended") as a PLATFORM-WIDE change, with ONE change:
open question 4 → **per-campaign photo form** (each campaign has its own form, created as a copy of the tenant form
and edited in the existing form builder; captures use the campaign's form version). All other open questions = the
recommendations below. ⚠️ PLATFORM-WIDE (shared visibility module; Bajaj live) — additive, per-tenant switch
`visibilityConfig.campaigns`, dormant by default. Build on branch `feat/visibility-campaigns` (from origin/develop);
nothing goes to staging without the owner's OK.

## Owner decisions (2026-12-29 … 12-31)
1. Outlets enter visibility via the outlet master (existing scope rules).
2. Campaigns live inside the visibility module. Both Gifsy admins and the Deoleo CLIENT_ADMIN create/edit; every change audited.
3. Capture: always once a month per campaign outlet.
4. Capturing sales levels: one tenant-wide setting (existing `allowedSalesLevels`).
5. No overlap: an outlet is in at most one live campaign at a time; an overlapping add is refused, naming the clash.
6. Client-side Visibility Auditor sees all of the tenant (filters: region, campaign, month); Approve / Reject / On hold. On hold → CLIENT_ADMIN decides.
7. Reject → rep can re-take (same month window).
8. Payouts stay on Excel upload.

## Owner decisions 2027-01-01 — SUPERSEDE the filter model wherever this doc says otherwise
1. **ADDITIVE model (restates decision 1).** "The outlets mapped for visibility in the outlet-level configuration will
   anyways be there for visibility. Campaigns are for specific months where ADDITIONAL outlets will have this
   visibility." Scope for month M = STANDING (today's rule, unchanged) ∪ (outlet guards + a live campaign membership
   covering M) — only for months inside a recorded campaign period. A campaign never removes a standing outlet.
   Campaign-only outlets keep every outlet-level guard (same tenant, not removed / deactivated, KYC-approved, not Not
   interested / Parked) but need not be of a standing outlet type or programme. Sales levels allowed to capture stay
   tenant-wide. No "not in a campaign" banner / section / refusal any more.
2. **Two captures.** A standing outlet that is ALSO in a live campaign for M is captured TWICE that month: one STANDING
   capture (tenant form, campaignId null) and one CAMPAIGN capture (the campaign's form). Uniqueness + frequency 1/month
   are per stream: partial unique indexes (client, outlet, window) WHERE campaignId IS NULL and (client, outlet, window,
   campaign) WHERE campaignId IS NOT NULL (migration `20270101110000_visibility_capture_streams` — builds two unique
   indexes on `visibility_captures` and drops the old one: QUIET WINDOW). The rep list shows such an outlet in the
   standing section AND under its campaign card (rows keyed `rowKey`, each with its own capture); submit / sales form /
   outlet status / guide take `campaignId` (= the stream; absent = standing; refused 400 when the switch is off).
   Audit queue, report, Excel, dashboards and reminders count per (outlet, window, stream) — two rows for that outlet,
   Campaign column "Standing" vs the campaign name; filters: a campaign or "Standing (no campaign)" (`STANDING`).
3. **Q3** Head office may add ANY active outlet of the client to a campaign (standing or not); the overlap rule is
   unchanged (one live campaign per outlet).
4. **Q4 Reviewer.** The client's Visibility Auditor queue shows ALL the tenant's captures (standing + campaign); hold /
   approve / reject / notifications per capture (campaign tenants only). For campaign tenants **Gifsy is VIEW-ONLY**:
   trigger = the tenant has campaign scope info (switch on OR recorded campaign periods — `hasCampaignScopeConfig`).
   Gifsy's own review queue shows their captures read-only (`reviewReadOnlyReason`; approve / reject / photo-review →
   403 `GIFSY_VIEW_ONLY_MESSAGE`); an assumed Gifsy admin on the audit page (`/admin/visibility-audit`; API `/v1/visibility/audit/*`) can view but not decide. Bajaj and every
   non-campaign tenant: Gifsy reviews exactly as today.
5. **Q5 Switch-off mid-month.** Campaign outlets stop being ADDED from that month (the open period closes at the
   previous month); standing never changes; captures already taken stay recorded; earlier campaign months are never
   rewritten (reports / Excel keep their campaign outlets).
6. **Q6 Points.** The points engine uses ONLY the standing capture over the standing universe, exactly as today;
   campaign captures feed reports and Excel only.
7. **Team-view score (owner confirmed).** In the sales team view an outlet counts as done only when EVERY stream due
   that window (standing and/or campaign) has an approved capture; the denominator stays distinct outlets.
8. **Wording (owner sign-off).** Campaign-only outlet on the standing stream: `Capture this outlet under the campaign
   "X".` · not a member: `This outlet is not in the campaign "X" this month.` · Gifsy view-only message as written
   (`GIFSY_VIEW_ONLY_MESSAGE`). Excel About "On hold": only head office decides (Gifsy is view-only).
9. **Duplicate photo.** Kept across streams (and outlets); every flag shown to reviewers names where the photo was used
   before — the other capture's outlet code, stream ("Standing" / campaign name) and window: Gifsy review detail
   (`duplicateMatches[].stream`), the client audit drawer (`duplicateMatches`), the ops-dashboard fraud list
   (`duplicateOf[].stream`) and the Excel "Duplicate photo" cell ("Yes — same photo as …", first 3 + "+N more").
   Campaign-history tenants only; Bajaj keeps today's shapes and "Yes"/"No".

## Current state (verified)
- (Pre-build, 2026-12-29.) Review was Gifsy-only: `visibility-review.controller.ts` `@Roles('GIFSY_ADMIN')`. As built:
  campaign-history tenants are reviewed by the client (Visibility Auditor + head office) and Gifsy is view-only (Q4).
- One scope helper decides who can be captured: `visibility-scope.helper.ts:49` `withVisibilityProgramWhere`, `:72` `visibilityUniverseWhere` (used by rep list, reports, Excel, dashboards, reminders, guide, points loader).
- Capture statuses: SUBMITTED | APPROVED | REJECTED | CHANGES_REQUESTED; one capture per (client, outlet, window `YYYY-MM-Pn`).
- Name clash to avoid: `VisibilityGuideCampaign` (schema :2239) already exists (Bajaj display-only guide).
- Points engine counts only APPROVED; SUBMITTED = pending.
- Deoleo prod: visibility OFF. Deoleo staging: visibility on at 2 captures/month (must become 1 for campaigns).

## Design
### Switch + Bajaj-unchanged guarantee
- `visibilityConfig.campaigns: true` — stored only when true; GIFSY_ADMIN-only to change, with its own audit row; refused unless `frequencyPerMonth === 1` (frequency locked while on).
- A tenant that NEVER had campaigns (no switch, no `campaignHistory`, no `campaignPeriods` — Bajaj) ⇒ scope helper returns the identical object; no campaignId written; hold columns untouched; new routes 403; payloads/Excel identical. Existing routes, DTOs and specs unchanged. (A tenant switched off AFTER campaigns keeps the lasting marker `campaignHistory: true` — owner 2027-01-02: Deoleo keeps reviewing, Gifsy stays view-only, past campaign months keep their campaign stream; only adding campaign outlets stops.)
- Proof: existing specs pass with no expectation edits (diff = additions only); new flag-off parity golden spec per consumer; Excel parity (Bajaj-shaped); route-table spec; migration-shape spec; Bajaj staging smoke.

### Data (4 additive migrations)
- `VisibilityCampaign` (name, startMonth, endMonth — whole months, instructions, up to 3 sample images, archivedAt, created/updated by + role).
- `VisibilityCampaignOutlet` (campaign × outlet, fromMonth/toMonth, added/removed by/at; partial unique active membership). Removing an outlet that already has a capture ends its membership at the previous month (history stays valid).
- `VisibilityCampaignEvent` append-only history (+ AuditLog row).
- `VisibilityCapture` + `campaignId`, `holdAt`, `holdByUserId`, `holdReason`; submission + `campaignId`; review event + `actorRole`; enum value `CAPTURE_ON_HOLD` (own migration).
- `VisibilityAuditorGrant` (copy of ScratchApproverGrant).
- On hold is NOT a new capture status: a held capture stays SUBMITTED (+ hold columns), so every existing "pending" consumer stays correct.

### Campaigns
- Fields: name, start month, end month (inclusive), rep instructions, reference images; its own photo form (owner 2026-12-31, open Q4 — copied from the tenant form; storage decision pending, see "API contract").
- Status derived: Scheduled / Live / Ended / Archived. Archive only before start; "End now"; a started campaign may move its end month (≥ current month), not its start.
- Add outlets by Excel (outlet code) or by filter (state, zone, outlet type, programme, sub-programme) → preview (Will add / Already in / Unknown code / Not applicable / KYC pending-Parked warning / Duplicate / Clash with named campaign) → confirm; refused rows listed + downloadable.
- Overlap check under an advisory lock on confirm, date edit, End now, un-archive. Message names the outlet, the other campaign and both month ranges. A date edit causing clashes is refused whole (first 20 listed + total).

### Scope + capture
- ⚠️ SUPERSEDED (owner 2027-01-01 — see "Owner decisions 2027-01-01"): scope is ADDITIVE (standing ∪ live campaign
  members in campaign months); there is no "not in a live campaign" refusal and no "N outlets … not in a campaign" banner.
- Every caller that rebuilds the config by hand (points loader `scopeCfg`, export, notify, …) is audited and fixed.
- Two capture streams: a campaign capture is stamped with its campaign; a standing capture has none; a re-take keeps
  its stream and clears any hold.
- Sales app: standing outlets + campaign outlets grouped under their campaign card (instructions / images); an outlet
  in both appears in both places, each with its own capture.

### Review
- Approve/reject cores shared with the Gifsy flow (Gifsy behaviour unchanged).
- New `/v1/visibility/audit` controller (MIS_USER with an active auditor grant, CLIENT_ADMIN, assumed GIFSY_ADMIN view-only), for campaign-history tenants (switch on OR the lasting `campaignHistory` marker / recorded periods — it stays after a switch-off): queue of ALL captures (standing + campaign) (month, campaign, state, zone, status incl. On hold), detail, media, approve, reject (existing reasons), hold (reason required).
- Auditor: approve / reject / hold pending; held = read-only "On hold — waiting for head office". CLIENT_ADMIN: decides held (and pending — open Q3). Gifsy: existing queue; approving/rejecting clears a hold.
- Reject after the month ended warns the rep can no longer re-take.
- Notifications (campaign tenants only): CLIENT_ADMINs on hold; rep "Re-take needed" on reject.

### Auditor role (recommended)
- MIS_USER + per-tenant "Visibility Auditor" grant, managed by CLIENT_ADMIN / assumed Gifsy on an "Auditor access" screen; audited; auto-revoked if the user stops being an active MIS user; badge on Users list.

### Screens
- Gifsy: Campaigns tab in /admin/visibility + the switch in the config editor.
- CLIENT_ADMIN: /admin/visibility-campaigns (list, create/edit, outlets, history) and /admin/visibility-audit (queue, On hold badge).
- Auditor: /admin/visibility-audit queue + drawer.
- Reports: campaign filter. Excel (campaign tenants only): Campaign, On hold status, Held by/on/reason, Reviewed by role, About text.

### Points engine / payouts
- No calculation change; APPROVED counts whoever approved; held = pending. Payouts stay on Excel.

## Open questions (recommendations)
1. Campaign dates in whole months — recommended.
2. Auditor = MIS user + grant (keeps MIS read access to other data) — recommended; alternative a separate VISIBILITY_AUDITOR login role (+~8 h, shared role code).
3. CLIENT_ADMIN may approve/reject pending captures too — recommended yes.
4. ~~v1: one form~~ → OWNER: **per-campaign form.** `VisibilityForm` gains nullable `campaignId` (null = the tenant form, unchanged for Bajaj); a new campaign's form starts as a copy of the tenant's current form version; edited in the existing form builder scoped to that campaign (versioned the same way); a capture is validated against and stores the campaign form version; the rep's capture sheet renders the campaign's form. (+~6 agent-hours, +~3 wall-clock.)
5. Deoleo prod enablement (visibility on, photo approval, form, scope, levels, geo-fence, frequency 1, campaigns on) = separate owner-approved prod config step after staging UAT.
6. Notifications: hold → client admins; reject → rep. Campaign tenants only.

## Hour plan (parallel sub-agents)
| Hours | Work |
|---|---|
| H0–1 | Approval + open questions; API contract |
| H1–3 | Schema + 4 migrations; the switch |
| H3–10 | Parallel: scope + capture stamping + sales payload · campaign service (CRUD, upload/filter, overlap, history) · review cores + hold + audit controller + notifications · auditor grant + report/Excel · FE campaign screens · FE auditor/hold/access screens · FE sales app + config/nav/report · tests incl. flag-off parity, route table, concurrency, role matrix |
| H10–11 | Merge, fast gates, full gate #1 |
| H11–14 | Independent audits: backend/security/races · Bajaj-unchanged · UI/UX |
| H14–17 | Audit fixes |
| H17–18 | Full gate #2 |
| H18–21 | Staging (owner OK to push): Deoleo staging end-to-end; Bajaj no-change smoke |
| H21–22 | Docs + UAT guide; full gate #3 if needed |

Totals: ~64 agent-hours, ~22 wall-clock hours, 3 full gate runs.

## API contract (Phase 1)

Status (2026-12-31): Phase 1 foundation (schema + 4 migrations, the switch, this contract) AND the Phase 2 backend
(capture/scope, campaigns + per-campaign forms, review/hold/audit + auditor grants, report/Excel) built on
`feat/visibility-campaigns` — committed locally, NOT pushed, NOT deployed; FE + staging verification still to do. The
as-built endpoint list (with every Phase 2 deviation from the tables below) is in **"As built (Phase 2)"** at the end. TypeScript twin (all copy, labels, helpers, request/response types):
`api/src/visibility/campaigns/campaigns.contract.ts` — lanes import from it; never re-type a message.

### Migrations (additive, dormant)
| Migration | What |
|---|---|
| `20261231100000_visibility_review_action_on_hold` | `ALTER TYPE "VisibilityReviewAction" ADD VALUE IF NOT EXISTS 'CAPTURE_ON_HOLD'` (alone) |
| `20261231100100_visibility_campaigns` | `visibility_campaigns`, `visibility_campaign_outlets` (FK campaign CASCADE, FK outlets CASCADE), `visibility_campaign_events`; partial unique `visibility_campaign_outlets_active_key` (campaignId, outletId) WHERE removedAt IS NULL |
| `20261231100200_visibility_capture_campaign_columns` | nullable `campaignId/holdAt/holdByUserId/holdReason` on captures (+ index clientId,campaignId), `campaignId` on submissions, `actorRole` on review events |
| `20261231100300_visibility_auditor_grants` | `visibility_auditor_grants` (unique clientId,userId) |
| `20261231100400_visibility_campaign_forms` (Phase 2) | `visibility_campaign_forms` (campaignId unique: draft + published pointer + `copiedFromTenantVersion`), `visibility_campaign_form_versions` (campaignId+version unique, immutable snapshots), `visibility_campaign_outlet_previews` (add-outlets preview rows, TTL, single use) |
Guarded by `api/src/visibility/campaigns/visibility-campaigns.migration.spec.ts` (PGlite: migration shape = Prisma shape + only the partial index).

✅ **Per-campaign form storage — DECIDED + BUILT (Phase 2): the separate-tables option recommended below.** Tenant form
tables are untouched. A capture taken under a campaign stores the CAMPAIGN form's version number, so every reader of
"the form a capture was taken against" resolves `(campaignId, formVersion)` in `VisibilityCampaignFormVersion` on a
campaigns tenant — capture, review detail / per-photo / approve completeness, audit detail, Excel export and the
fraud-flag loader, all through `api/src/visibility/campaigns/campaign-form.helper.ts`. A missing campaign snapshot
resolves to "no form", never the tenant form. Switch off → every reader uses the tenant form exactly as before (a
leftover campaignId is ignored). Original analysis, kept for the record: adding `campaignId` to `VisibilityForm` means
dropping its `clientId @unique`; every tenant-form read (`findUnique({ where: { clientId } })` in admin, capture, review,
guide, metrics, export) would have to become `findFirst({ where: { clientId, campaignId: null } })`, and
`VisibilityFormVersion` (unique clientId+version, `findMany({ where: { clientId } })`) would mix campaign versions into
tenant reads. That changes Bajaj query shapes and breaks existing spec mocks (they mock `findUnique`), which Phase 1 may
not do. Recommended instead: separate `VisibilityCampaignForm` (campaignId unique, draft + published schema, version) +
`VisibilityCampaignFormVersion` (campaignId+version unique) — tenant form tables untouched. The endpoint shapes below are
storage-agnostic.

### The switch
`visibilityConfig.campaigns` — `PUT /v1/visibility/config` (existing route, existing roles) accepts optional
`campaigns: boolean`. Stored/returned only when true; absent = carried over. Errors: 403 non-GIFSY_ADMIN change
("Only a Gifsy Admin can turn "Visibility campaigns" on or off. Nothing was changed."); 400 turn-on at frequency ≠ 1
("Campaigns need one capture a month. Set Capture frequency to 1 first."); 400 frequency ≠ 1 while on ("Turn off
campaigns before changing the capture frequency."). Own AuditLog row `metadata.key = 'visibilityConfig.campaigns'`
(before/after/actorRole/actorName). The generic `PUT /v1/admin/settings` refuses any change to it (403), carries a stored
true and keeps the frequency lock.

### Common rules
- Every route below: 403 "Visibility campaigns are not turned on for this client." when the switch is off (checked
  fresh, after the existing visibility-enabled + PHOTO_APPROVAL gates). Tenant = caller's (assumed) clientId only.
- Months are `YYYY-MM` IST (`currentIstMonth`), whole months, end inclusive. Status derived (`deriveCampaignStatus`).
- Every campaign write appends a `VisibilityCampaignEvent` + an AuditLog row (entityType `VisibilityCampaign`).

### Campaigns — `/v1/visibility/campaigns` (GIFSY_ADMIN, CLIENT_ADMIN)
| Method + path | Request | Response | Errors |
|---|---|---|---|
| GET `/` | `CampaignListQuery` (status, q, page, limit) | `CampaignListResponse` | — |
| POST `/` | `CreateCampaignRequest` | `CampaignResponse` (+ CREATED event) | 400 name required/too long, invalid month, end before start, month in past, >3 images |
| GET `/:id` | — | `CampaignResponse` | 404 not found |
| PATCH `/:id` | `UpdateCampaignRequest` (absent = unchanged) | `CampaignResponse` (+ UPDATED event) | 400 start locked after start, end < current month; 409 `CampaignClashError` (whole edit refused, first 20 + total — body `{ success:false, error, details: { clashes, totalClashes } }`); 400 ended/archived read-only |
| POST `/:id/end` | — | `CampaignResponse` (+ ENDED) | 400 only a live campaign; ⚠️ exact end month for "End now" (current vs previous month) is for the campaign lane to propose |
| POST `/:id/archive` | — | `CampaignResponse` (+ ARCHIVED) | 400 only before start |
| POST `/:id/unarchive` | — | `CampaignResponse` (+ UPDATED) | 409 clash |
| POST `/sample-images` | multipart `file` | `SampleImageUploadResponse` | 400 type/size |
| POST `/:id/outlets/preview` | multipart `file` (.xlsx, column "Outlet code") OR JSON `OutletFilterPreviewRequest` | `OutletPreviewResponse` (rows: WILL_ADD, ALREADY_IN, UNKNOWN_CODE, NOT_APPLICABLE, NOT_CAPTURABLE_WARN, DUPLICATE_IN_FILE, CLASH) | 400 no "Outlet code" column |
| POST `/:id/outlets/confirm` | `OutletConfirmRequest` | `OutletConfirmResponse` (+ OUTLETS_ADDED); re-checks clashes under an advisory lock | 400 preview expired / nothing to add |
| GET `/:id/outlets/preview/:previewId/refused.xlsx` | — | xlsx of refused rows (`private, no-store`) | 404 |
| GET `/:id/outlets` | `CampaignOutletListQuery` | `CampaignOutletListResponse` | — |
| POST `/:id/outlets/remove` | `OutletRemoveRequest` | `OutletRemoveResponse` (+ OUTLETS_REMOVED; captured memberships end at previous month) | — |
| GET `/:id/history` | — | `CampaignHistoryResponse` (newest first) | — |
| GET `/:id/form` | — | `CampaignFormResponse` (first read copies the tenant form's current version into the draft) | — |
| PUT `/:id/form/draft` | `SaveCampaignFormDraftRequest` | `CampaignFormResponse` | 400 `validateFormSchema` errors (same as tenant form) |
| POST `/:id/form/publish` | — | `CampaignFormResponse` (+ FORM_PUBLISHED) | 400 no draft |

### Audit — `/v1/visibility/audit` (MIS_USER with a live auditor grant, CLIENT_ADMIN, GIFSY_ADMIN)
| Method + path | Request | Response | Errors |
|---|---|---|---|
| GET `/captures` | `AuditQueueQuery` (month, campaignId or `STANDING`, state, zone, status incl. ON_HOLD, q, page) | `AuditQueueResponse` (ALL captures — standing + campaign; superseded "campaign captures only", owner 2027-01-01) | 403 no grant |
| GET `/captures/:id` | — | `AuditCaptureDetailResponse` (canApprove/canReject/canHold, readOnlyReason, monthEnded) | 404; 400 not a campaign capture |
| GET `/captures/media?key=` | — | image (auth-gated, tenant-pinned) | 403/404 |
| POST `/captures/:id/approve` | — | `AuditDecisionResponse` (clears hold) | 400 already decided; 403 held + auditor |
| POST `/captures/:id/reject` | `AuditRejectRequest` (existing reason codes) | `AuditDecisionResponse` (warning after month end) | as approve |
| POST `/captures/:id/hold` | `HoldCaptureRequest` (reason required) | `AuditDecisionResponse` (+ CAPTURE_ON_HOLD event, actorRole) | 400 reason required/too long, only pending, already on hold |
Auditor: approve/reject/hold PENDING; HELD is read-only ("On hold — waiting for head office"). CLIENT_ADMIN: decide
pending + held. Gifsy (existing queue): approving/rejecting clears a hold.

### Auditor grants — `/v1/visibility/audit/grants` (CLIENT_ADMIN, GIFSY_ADMIN)
| Method + path | Request | Response | Errors |
|---|---|---|---|
| GET `/` | — | `AuditorGrantListResponse` (grants + eligible active MIS users) | — |
| POST `/` | `GrantAuditorRequest` | `AuditorGrantResponse` | 400 not an active MIS user; 409 already granted |
| DELETE `/:userId` | — | `AuditorGrantResponse` (revoked) | 404 no grant |
Auto-revoke text (`AUDITOR_AUTO_REVOKE_TEXT`) mirrors scratch approver grants.

## As built (Phase 2, 2026-12-31 — `feat/visibility-campaigns`, unpushed)

Every route still sits behind the Common rules above (switch off → 403 `CAMPAIGNS_OFF_MESSAGE`). Copy lives in
`campaigns.contract.ts` plus `api/src/visibility/campaigns/campaign-messages.ts` (Phase 2 refusals the contract did not
carry; each refusal has exactly one wording; nothing in it repeats a contract message). Where a row below differs from the Phase 1 table,
**this section wins**.

### Campaigns — `/v1/visibility/campaigns` (CLIENT_ADMIN of the tenant, or an ASSUMED GIFSY_ADMIN)
| Method + path | As built |
|---|---|
| any | 403 "Open a client first …" for an un-assumed Gifsy admin; 403 for any other role |
| GET `/` | `CampaignListResponse`; every row also carries **`progress`** (`{ month, outletsThisMonth, submitted, onHold, approved, rejected, changesRequested }`, current IST month), an additive field |
| POST `/` | as Phase 1, plus: 400 name already used by this client; 400 the tenant has no published photo form. Create **seeds the campaign form**: draft = copy of the tenant's published form, published as campaign v1 at once (`copiedFromTenantVersion` records the tenant version), so reps can capture from day one |
| POST `/sample-images` | multipart `file` → `SampleImageUploadResponse`; a key not of this tenant is refused on create/edit |
| GET `/:id` · PATCH `/:id` | as Phase 1. Ended / archived campaigns are read-only (400) |
| POST `/:id/end` | "End now" sets the end month to the **current** IST month (the campaign ends after this month). 400 only a live campaign; **400 when it already ends this month** ("This campaign already ends after …") |
| POST `/:id/archive` | 400 only before start (status SCHEDULED); 400 already archived |
| POST `/:id/unarchive` | 400 not archived; **400 once the start month has passed** ("… which has passed. Create a new campaign instead."); 409 clash |
| POST `/:id/outlets/preview` | upload (.xlsx, "Outlet code") or JSON filter. Rows are stored in **`VisibilityCampaignOutletPreview`** (2 h TTL, single use; stale previews are swept). Filter (any active outlet of the client — Q3): 400 no match ("No active outlets of this client match this filter …"), 400 more than 10,000 matches. Upload: 400 unreadable / no code column / no codes. **Re-adding an outlet whose earlier captured membership ended before a gap is refused** (row ALREADY_IN with "… can only be put back in the month it was taken out") |
| POST `/:id/outlets/confirm` | as Phase 1 (re-checks clashes under the tenant lock); 400 expired / used preview |
| GET `/:id/outlets/preview/:previewId/refused.xlsx` | as Phase 1 |
| GET `/:id/outlets` | as Phase 1 |
| POST `/:id/outlets/remove` | **three outcomes per outlet** (`outcomes[]` with `ENDS_AFTER_THIS_MONTH` = captured this month → stays this month, leaves next month · `ENDED_LAST_MONTH` = captured only earlier → ends at the previous month · `REMOVED` = never captured → soft removed), with counts `removed`, `endedAtPreviousMonth`, `endsAfterThisMonth`. 400 none selected; 400 an outlet not (any longer) in the campaign — whole request refused |
| GET `/:id/history` | as Phase 1 |
| GET `/:id/form` | `CampaignFormResponse` incl. **`copiedFromTenantVersion`** (the form was seeded at create — no copy on first read) |
| PUT `/:id/form/draft` · POST `/:id/form/publish` | as Phase 1; publish 400 when the draft equals the published form; **both refused (400) on an ended or archived campaign** |

### Audit — API `/v1/visibility/audit` · page `/admin/visibility-audit` (`?capture=<id>` opens the drawer) (MIS_USER with a live grant, CLIENT_ADMIN, assumed GIFSY_ADMIN view-only)
| Method + path | As built |
|---|---|
| GET `/me` | `{ canAudit, role, reason? }` — the SAME gate as every audit route, answered instead of a 403 (admin nav uses it for MIS users) |
| GET `/campaigns` | `{ campaigns: [{ id, name, startMonth, endMonth, status, statusLabel }] }` — read-only, this tenant, archived left out; same gate as the queue (the audit queue's campaign filter) |
| GET `/captures` · GET `/captures/:id` · GET `/captures/media?key=` | as Phase 1. The detail renders the capture against its **campaign** form version, and carries **`currentVersion`** (send back as `expectedVersion`) + the Gifsy review's **`geo`** / **`geoFence`** (verdict, distance, accuracy) |
| POST `/captures/:id/approve` | body `{ expectedVersion? }` (409 if the capture changed). A required photo of the campaign form still missing → stays waiting + warning "A required photo is missing …" |
| POST `/captures/:id/reject` | `{ reasonCode, reason?, expectedVersion? }`; response adds **`retakePossible: boolean`** (false + `REJECT_AFTER_MONTH_WARNING` once the month has ended) |
| POST `/captures/:id/hold` | `{ reason, expectedVersion? }`. Auditor and head office on a PENDING capture; a HELD capture is read-only for the auditor. An assumed Gifsy admin is VIEW-ONLY here (Q4): approve / reject / hold → 403 `GIFSY_VIEW_ONLY_MESSAGE` |

### Auditor grants — `/v1/visibility/audit/grants` (CLIENT_ADMIN, assumed GIFSY_ADMIN)
| Method + path | As built |
|---|---|
| GET `/` · POST `/` | as Phase 1; **phones are masked to the last 4 digits** (`XXXXXX3210`) in every grants reply (list, eligible users, grant, revoke) |
| DELETE `/:userId` | **optional JSON body `{ reason? }`** (≤ 500 chars, recorded on the revoke); 404 no live grant |

## Audit fix round (2027-01-01 — branch `feat/vc-fix`, unpushed)

### Owner decision 2027-01-01 — campaign months are recorded and never rewritten
Approved wording: "The system records the month campaigns were turned on; the campaign rule applies only from that
month onwards. Earlier months' reports, Excel and points stay exactly as they were. Turning the switch off later
doesn't rewrite campaign months either."
- `visibilityConfig.campaignPeriods = [{ fromMonth: 'YYYY-MM', toMonth: 'YYYY-MM' | null }]` (IST; `null` = still on),
  SERVER-OWNED: written only by PUT `/visibility/config` when the switch changes (`nextCampaignPeriods`, contract):
  - off → on: reopen the last period if it ended last month or later (no one-month gap period is invented), else append
    `{ fromMonth: <this month>, toMonth: null }`;
  - on → off in month M (audit S2, 2027-01-02): if the tenant already has campaign captures in M, the open period closes
    AT M (a period opened in M becomes `{M, M}`) so those captures stay inside a campaign month; otherwise it closes at
    M−1 (a period opened in M is dropped). Either way reps stop getting campaign outlets at once: the live capture
    paths (rep list, outlet status, submit, reminders) drop the campaign keys while the switch is off
    (`liveCaptureScopeConfig` — owner OK'd 2027-01-02). Owner 2027-01-02: in that kept switch-off month only campaign
    outlets ALREADY CAPTURED that month stay DUE — the period is stored with `capturedOnlyLastMonth: true` and every
    due-count (report, Excel Not captured, ops dashboard, team-view score, group roll-up; reminders are off anyway) uses
    `visibilityCampaignDueMembershipWhere` (membership AND the outlet has a campaign capture that month); uncaptured
    campaign outlets are dropped; standing outlets unchanged. Switching on again reopens the period and clears the mark.
  - Frequency: locked at 1 capture a month for any tenant with campaign history (switch on OR the lasting marker /
    periods) — `CAMPAIGNS_HISTORY_FREQUENCY_LOCKED_MESSAGE` on PUT /visibility/config and the generic Settings writer.
  - The lasting marker `campaignHistory: true` (server-owned, set the first time the switch turns on, never removed;
    generic writer refuses changes; Bajaj never gets it) keeps `hasCampaignScopeConfig` true after any switch-off.
  - The generic Gifsy Settings writer carries the stored periods and refuses any change (403). The settings reader
    returns them only when at least one valid period is stored. Bajaj never gets the key.
  - Legacy `campaignsFromMonth` (written only by an unreleased build of this branch) is read as one open period while
    the switch is on, and migrated into `campaignPeriods` on the next config save.
- `campaignRuleApplies(cfg, month)` = the month is inside a period — REGARDLESS of the switch (the switch only controls
  whether NEW campaign behaviour — stamping, campaign screens — is active now). No period but switch on (a tenant
  switched on before periods existed) → only from the current IST month, never earlier (audit S3); the next config
  save seeds `[{ fromMonth: <first switch-on month>, toMonth: null }]` from the earliest switch-on AuditLog row, else
  `campaignsFromMonth`, else the current month (recorded as `campaignPeriodsSeededFrom`). An open period with the
  switch off (inconsistent data) counts only up to last month.
- Consumers: the scope helper (`withVisibilityProgramWhere` = standing OR campaign branch, out-of-scope reason +
  select, closed-window universe) — so the report screen, Excel, dashboards, metrics, reminders and the guide preview
  follow it. (The points loader does NOT: Q6 — standing only.) Month-aware callers pass the month whenever the config carries campaign scope info
  (`hasCampaignScopeConfig`), not only when the switch is on. After a switch-off the campaign columns / filters / stream
  labels stay SHOWN (they follow the marker), so a standing + campaign row of one outlet-month stay distinguishable.

### Fixes
- S1 campaign capture: the in-transaction membership re-check runs under `pg_advisory_xact_lock_shared(hashtext('viscamp:'
  || clientId))` — the same key the campaign service takes exclusively for every membership write.
- S2 submit / resubmit / sales form read the switch fresh (settings cache busted first).
- S4 `visibility_campaign_outlets.endedEarlyAt / endedEarlyById` (migration `20270101100000_…_ended_early`): set by remove
  (ends-after-this-month / ended-last-month); `refit` never extends a marked membership; putting the outlet back clears it.
- S5 Gifsy approve / reject / per-photo responses strip campaignId + hold* when the switch is off (parity spec).
- S6 a decision clears a hold only when the derived status leaves SUBMITTED.
- S7 audit detail: `canApprove:false` + `approveBlockedReason` when a photo is already REJECTED.
- S9 `campaignId` on report / export with the switch off → 400 "Visibility campaigns are not turned on for this client."
  (the export KIND still ignores it at run time — the switch may change between queue and run).
- S10 `FORM_DRAFT_SAVED` / `FORM_COPIED` campaign events (+ AuditLog).
- S11 no second "Re-take needed" for a capture already REJECTED / CHANGES_REQUESTED; a rep without a login is logged.
- S12 a campaign form's `sampleImageKey` must be a guide key of the client, or a sample key of the client's own photo
  form (copied in at create); anything else → 400 on save draft and publish.
- U3 remove at scale = "select all N matching": `GET /:id/outlets` returns `removableTotal`; `POST /:id/outlets/remove`
  accepts `{ matching: { q }, expectedTotal }` (re-counted under the lock → 409 when it changed; > 10,000 → 400).
- U7 `GET /v1/visibility/campaigns/switch-summary` (assumed GIFSY_ADMIN; answered with the switch on or off) →
  `{ campaignsOn, liveCampaigns, liveOutlets, heldCaptures }` for the config editor's confirm dialog.
- U14 `AuditQueueResponse.heldTotal` — every held campaign capture of the tenant, independent of the filters.

### Cutover notes — migrations (S8)
- `20270101110000_visibility_capture_streams` touches the LIVE `visibility_captures` table of every tenant (Bajaj):
  it creates the two partial unique indexes (writes wait while each builds) and then drops the old unique index. Existing
  rows all have campaignId NULL, so the standing index enforces exactly the old uniqueness. ⚠️ Run in the quiet window;
  if the table lock cannot be taken within `lock_timeout` (5 s — busy writers) the file fails cleanly — re-run (idempotent) after `migrate resolve --rolled-back`.
  - ⚠️ Quiet-window / deadlock risk (N7): the file runs as ONE implicit transaction holding SHARE locks on
    `visibility_captures` while both indexes build, then an ACCESS EXCLUSIVE lock for the DROP INDEX. Rep submits /
    reviews in flight wait (or time out); a long-running reader (e.g. an Excel export) can make the DROP wait behind it
    and, with writers queued, deadlock-abort the migration. Recovery: nothing is half-applied (the transaction rolls
    back) → `prisma migrate resolve --rolled-back 20270101110000_visibility_capture_streams`, wait for the quiet window
    (pause the exports worker), re-run `migrate deploy`. Verify afterwards: both partial indexes exist, the old
    `visibility_captures_clientId_outletId_windowKey_key` is gone.
  - Raw SQL that upserts captures (N8): an `ON CONFLICT ("clientId","outletId","windowKey")` no longer matches a
    constraint — it must name the partial index's predicate: `ON CONFLICT ("clientId","outletId","windowKey") WHERE
    "campaignId" IS NULL DO …` (standing rows). The only known user is the one-off Bajaj historic visibility import
    (BAJAJ-DATA-MIGRATION.md) — already run; any re-run must use the new form.
- Every campaigns migration is RETRY-SAFE: `CREATE TABLE/INDEX IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`, FKs in
  `DO $$ … EXCEPTION WHEN duplicate_object` blocks; the enum value stays alone in its own file (`ADD VALUE IF NOT EXISTS`).
  Guarded by `visibility-campaigns.migration.spec.ts` (runs every file twice → same shape).
- Prisma sends each migration file to Postgres as ONE script (an implicit transaction on Postgres — which is why `CREATE
  INDEX CONCURRENTLY` cannot be used in a Prisma migration; see prisma/prisma#9154 and Prisma's pgfence guide). A failed
  file normally leaves nothing applied, but Prisma still records it as FAILED (P3009) and blocks later deploys.
- Run `migrate deploy` in a QUIET WINDOW (no admin saving campaigns / config): `lock_timeout = '5s'` makes a blocked
  ALTER give up instead of queueing behind traffic. If a file fails: read the error, fix the cause, then
  `prisma migrate resolve --rolled-back <migration_name>` and re-run `migrate deploy` (safe — the files are idempotent).
  Use `--applied` only after checking by hand that every object of that file exists.

### Existing routes touched (additive, campaigns-on tenants only)
- `GET /v1/visibility/sales/form?outletId=` — `outletId` is read only on a campaigns tenant (the outlet's live campaign form).
- `GET /v1/visibility/report`, `/report/outlets`, `/report/tenant`, `/report/tenant/outlets` + `GET /v1/visibility/report/export` — optional `campaignId` filter (switch off → 400, audit fix S9).
- Gifsy review detail (`GET /v1/visibility/captures/:id`) — adds `{ campaign, hold }` and renders against the campaign form; switch off → byte-identical payload.
