# RESUME — Loyaltybase: current state, what's next, known traps

> **The single living source of truth.** Read this first in every session (it is the restart prompt after a
> context compaction). Working agreements, gates and guardrails live in the root **`CLAUDE.md`** (auto-loaded);
> the index of every other doc is **[`../DOCS-INDEX.md`](../DOCS-INDEX.md)**.
>
> **Maintenance rule:** update this file **at every release** (prod or staging) and whenever a "current state",
> "what's next" or "trap" fact changes — in the same commit/PR as the change. Replace stale lines; don't append dated
> banners on top of old ones. History goes to the release log in `DOCS-INDEX.md` and to
> [`archive/RESUME-ARCHIVE-2026-11-15.md`](archive/RESUME-ARCHIVE-2026-11-15.md) (the full chronology up to 2026-11-15,
> incl. the CUTOVER LEDGER #14–#52). **Never trust a SHA written here over `git log` + the serving image (§7).**
>
> Last updated: **2026-12-15** — `develop` = **`456aaf0b`** (pushed 2026-12-15, deploying to staging): adds the scratch `amountNumber` token, the per-client "one redemption per outlet" switch and Gifsy edit/delete of an unpaid scratch redemption (§3 scratch row). Earlier state (2026-12-12): prod = `main` = **`a538dcd4`** (released 2026-12-10 14:12 IST; main since reset to `9ef959c5` = a538dcd4 + 8 non-ZTMSE fixes by the releasing session — no reverts, so ZTMSE returns with the next normal develop→main merge). `develop` = ZTMSE phase 1 + ⚠️ ZTMSE/allocation storm-race fix `6c55324b` (staging-verified 2026-12-11) + ⚠️ PLATFORM-WIDE sign-in hardening `0b79f3a7` (owner-approved; server refuses stale-tab saves, full-screen other-tab notice, no demo admin persona — release notes §6). ⚠️ `0b79f3a7`'s staging deploy was skipped by a flaky pglite connection drop in `overview-kyc-scope.pglite.spec.ts` (CI run 48963928316) — needs a re-run before staging verification. Run pre-release-db-tests before the next develop→main merge.

Multi-tenant FMCG **trade-loyalty** platform. Operator **Gifsy**; live clients **Deoleo** (since July 2026) and
**Bajaj Consumer Care** (go-live November 2026). Backend `api/` (NestJS + Prisma 7 — owns the DB and ALL business logic)
· thin frontend `platform/` (Next.js; proxies `/api/*` → backend `/v1/*`). Repo `C:\Users\nikun\Loyaltybaseclaude`;
work on **`develop`** (auto-deploys to staging); prod ships from **`main`** by a manual workflow.

---

## 1. Where things stand (2026-12-08)

| | SHA | Since | Notes |
|---|---|---|---|
| **Production** = **`main`** | **`a538dcd4`** | 2026-12-10 | **Serving `a538dcd4`** (released 2026-12-10 14:12 IST = develop `4dd9b0d1`; migrate OK 14:37 IST, 6 scratch migrations applied; no api errors or ScratchOnly lines in the 4 h after — checked by the scratch session). Full release record is with the releasing session. Before that: **Now serving `e52081b4`** (seen 2026-12-09 09:33 IST: api + frontend images) = `fb14bdf5` + 2 cherry-picks (payout-tracker wording `b0d59429`, CI jest worker recycling `e52081b4`); release record for it is with the releasing session. Before that: Release of `1231b8d6..fb14bdf5` (25 commits; contents below). **No migrations** in the range. Includes the 2026-12-07 hotfix `46fa90da`. Scratch cards still dormant on prod. `develop` is ahead by the Pladis scratch batch (§3). |
| Hotfix | `46fa90da` | 2026-12-07 | Visibility rejection reason shown to reps (item 1 below) — `1231b8d6` + this fix; merged back into `develop` (`171db764`) so the 12-08 release was a fast-forward. |
| Previous prod | `1231b8d6` | 2026-12-05 (owner-dispatched) | Verified 2026-12-05: api + frontend + exports + sales-import + migrate images `1231b8d6`, revisions `gifsy-api-00112-rhc` / `gifsy-frontend-00101-vlm` at 100%; `gifsy-migrate-zhpnz` succeeded, applied `20261203100000_scratch_payout_export_card_utr`, `20261203120000_scratch_cards_paid_utr_idx`, `20261204100000_scratch_request_keys`; no API/frontend errors after the deploy; Cloudflare fix LIVE on prod (anonymous `.xlsx`/`.csv` on bajajloyalty + deoleo → 401 `private, no-store`, CF BYPASS); Bajaj + Deoleo login pages render their own branding. Backup before: `1796406775725`. `voucher-dispersal-drain-prod` paused for the deploy and resumed (ENABLED). | Scratch cards stay OFF on prod (flag off, edge worker NOT deployed). |
| Earlier prod | `c9967185` | ~2026-12-03 | Points-engine payment release (release log in [`../DOCS-INDEX.md`](../DOCS-INDEX.md)). |

**Shipped in `fb14bdf5` (2026-12-08) + hotfix `46fa90da` (2026-12-07)** — every item ⚠️ platform-wide, owner-approved in session:
1. **Visibility rejection reason for reps** (`732d3df3` / hotfix `46fa90da`): sales list + outlet-card endpoints add
   `rejectionReasonText` ("Code label — note"; "Other (no details given)"; "No reason recorded") and `flaggedPhotos`;
   shown once per rep screen (list, capture sheet, re-capture form, outlet card, Tasks). Display-only.
2. **Visibility location** (`89ce4fe0`): GPS fields hidden for the outlet (`visibleWhen`) never block submit; the photo
   shutter fix waits up to 15 s (`GEO_ACQUIRE_PHOTO_MAX_MS`, precise-GPS tenants; others 5 s) and keeps a reading taken
   during that wait. → [`LOCATION-GATE.md`](LOCATION-GATE.md)
3. **Same-store sales growth on Overview** (`45f099cd`, `1b4ea08d`, v2 `08abd0a7`): MoM/QoQ/YoY, growth bridge with hover
   definitions and % of current sales per step; NEW split into **Newly onboarded** (earliest KYC approval on/after the
   per-tenant `newOutletCutoffDate` — Gifsy-admin setting, no future dates) vs **Restarted**; no cut-off → one "Started
   billing" step; in-progress months read "1–N Mon"; Excel has a Bridge sheet.
4. **Camera-blocked guide on all six cameras** (`8dccfd67`, `fb14bdf5`): shared `lib/camera-guide.ts`,
   `CameraErrorPanel`, `CameraBlockedGuide` — two levels (phone + browser), device-aware, a "most likely" hint only when
   the browser proves it, **Retry camera**, inline "Watch how" video from the Help guide "Allow camera access (Android)"
   or "(iPhone)", picked by device. → [`HELP-VIDEOS.md`](HELP-VIDEOS.md) entries 3 / 3b
5. **Re-KYC fix** (`150ed301`, `6062275d`): a doc slot / required text field with nothing (valid) on file is editable +
   required even if not flagged; on-file items stay locked + carried forward; the server computes on-file docs + text
   issues; a read failure shows a blocking Retry. Opened slots are recorded `NOT_ON_FILE` and tagged "Newly captured"
   for reviewers. Option A: a missing cheque is demanded only when payment details change, a missing registration doc
   only when GST/PAN change. **Payment details = one group** (any payout flag opens bank + UPI + cheque; the flagged field
   is highlighted; the form opens on the flagged rail). A changed bank account/IFSC needs a NEW cancelled cheque (server
   400 + wizard); UPI sends no cheque. Legacy drafts keep per-field filtering at approval.
6. **Admin Outlet Wallet statement** (`86e49c68`, `3e7b0dc7`): month-range statement + Excel/PDF with payout lines.
7. **Tests + CI** (`d4ab03b5`, `ecbd2788`, `36e80636`): develop pushes run the suites once; **required pre-release
   real-Postgres DB tests** in the prod deploy (`pre-release-db-tests.yml`, `npm run test:db`; `skip_db_tests` = emergency
   only — §6); local gates capped at 3 workers.
8. Scratch-card module changes (old-app look, Allocate rebuild, Approvals tab) — still **dormant** on prod.

**Shipped in `c9967185` — Points-engine payment work for Bajaj** (→ [`POINTS-COMPUTE-ENGINE-DESIGN.md`](POINTS-COMPUTE-ENGINE-DESIGN.md) §3e–§3g, [`PAYOUT-TRACKER.md`](PAYOUT-TRACKER.md) §9a):
- ⚠️ Platform-wide, always on: the engine pays **KYC-approved outlets only**; held-back outlets are lost for that month.
- **STRICT one payment per month per period.** The only correction is a Gifsy-admin void
  (`POST /v1/admin/points-compute/releases/:id/void`). A file release stays **PENDING until its export is READY**.
- Held-back outlets from the data check **block the payment-file download** (pre-check
  `POST /v1/admin/points-compute/payout-tracker/check`). An outlet on the Exceptions sheet blocks only if it could lose
  money (non-zero award or an engine ERROR row) — `c9967185`; the 39 SSS_TOT "TOT" outlets no longer block.
- Compute → **"Download payout report"** for Bajaj = the client-format tracker workbook. The old generic layout is
  **"Download working file (internal)"**.
- Same range also brought: daily tracker email To/CC editor (Gifsy console + client admin Settings), one shared Month
  picker on every admin dashboard, Visibility Guide, fulfilment sheet v2 + POD uploads, scheme copy, fund UTR optional,
  scratch-card Phase 1a code (dormant on prod: flag off, edge worker not deployed). Detail: release log.

**Bajaj November 2026 payout file** sent to the client from prod: export `cmx76lfsm009501s6pa78cpj1`, total ₹12,27,788;
checked — 0 per-outlet mismatches.

**Shipped in `1231b8d6` (2026-12-05) — the batched release** (owner brought it forward 2026-12-04, before Pladis UAT). It contains:
- Scratch Phase 1b — `552ab78f`, `0f95794b`, `d06ee1b2`; migrations `20261203100000_scratch_payout_export_card_utr`,
  `20261203120000_scratch_cards_paid_utr_idx`, `20261204100000_scratch_request_keys` (with the 2026-12-04 fixes `3df76022`). → [`SCRATCH-CARD-MODULE-PLAN.md`](SCRATCH-CARD-MODULE-PLAN.md)
- 🚨 `19d8f279` **Cloudflare fix** — API responses default to `private, no-store` (§8). LIVE + verified on prod 2026-12-05.
- `29d6d8ee` / `dba638f2` / `4413a50e` **Off-portal upload preview**: "TDS for this file" tile + "Download rows to fix
  (Excel)" (⚠️ platform-wide, owner-approved 2026-12-03). → [`OFF-PORTAL-PAYMENTS-DESIGN.md`](OFF-PORTAL-PAYMENTS-DESIGN.md)
- `a7972f72` / `308b6f1a` / `763bcd9b` **Dashboards** (⚠️ platform-wide, owner-approved 2026-12-04): Overview = one
  filter bar; Outlet type filter on KYC + Program Health. → [`BAJAJ-GO-LIVE-DECISIONS-LOG.md`](BAJAJ-GO-LIVE-DECISIONS-LOG.md) §7b
- `5410aee9` + `8803d800` cancel out (Unnati TOTAL change made and reverted) — no net change.

**Prod Bajaj payout tracker setting** (written 2026-11-27, owner-approved): `bajaj / payoutTracker` = enabled, 10:00 IST,
Mon–Sat, sendOnHolidays true; recipients now editable in the Gifsy console and on client admin Settings. Emails need
the Cloud Scheduler job `payout-tracker-prod` (§4 item 0b). Runbook: `PAYOUT-TRACKER.md` §8.

Earlier releases — contents, migrations and verification are in the release log in
[`../DOCS-INDEX.md`](../DOCS-INDEX.md); the long per-release write-ups that used to sit here are in git history
(`git show 44341503:platform/docs/plans/RESUME.md`) and in each feature's own doc. Still-relevant facts from them are
kept in §4 (owner queue) and §8 (traps).

## 2. Tenants

- **Deoleo** (`deoleo`; hosts `deoleo.gifsy.in`, `deoleoloyalty.gifsy.in`) — live since July 2026 (tenant created 2026-07-01). Must stay
  **byte-identical** for every Bajaj-driven change unless the owner approved a platform-wide change.
  TDS method: GROSS_UP everywhere (₹0 withheld; no `tdsPolicy` row → default 194C + gross-up). Off-portal upload done
  (1,054 incentive rows, ₹11,68,817, payments 20–23 Nov). September visibility batch `CB-2026-09-001` (6 rows, ₹12,000,
  paid inside October) CANCELLED by the owner 2026-12-03. Fund reconciliation: no opening balance yet (§4 item 0d).
  Reversal engine: the LEGACY engine was retired for every tenant
  (owner 2026-11-21, platform-wide, approved; shipped in release/next2, prod 2026-11-22). Deoleo had nothing to backfill (98 wallets, zero wallet transactions — prod dry run 2026-11-21).
- **Bajaj** (`bajaj`; prod hosts `bajajloyalty.gifsy.in` + `bajaj.gifsy.in`; staging `uat-bajaj.gifsy.in`) — prod data
  imported and verified 2026-11-12/13 (outlets/KYC/docs, visibility, wholesaler points, payout history, partial vendor
  TDS, targets + achievements Apr 2025 → Oct 2026): [`BAJAJ-PROD-OUTLET-IMPORT.md`](BAJAJ-PROD-OUTLET-IMPORT.md).
  **November 2026:** sales applied on prod via Sales Import; the November payout file was built on prod (needs the
  month CLOSED in Sales Import) and sent to the client (§1). BSC points credit for November is NOT done yet (§4). Customisations: [`BAJAJ-CUSTOMIZATIONS.md`](BAJAJ-CUSTOMIZATIONS.md); decisions:
  [`BAJAJ-GO-LIVE-DECISIONS-LOG.md`](BAJAJ-GO-LIVE-DECISIONS-LOG.md); prod set-up: [`BAJAJ-PROD-GO-LIVE-CHECKLIST.md`](BAJAJ-PROD-GO-LIVE-CHECKLIST.md).

## 3. In progress (not on prod — do not describe as shipped)

| Work | Branch / worktree | State | Read |
|---|---|---|---|
| **Spin-the-Wheel module** (switch `spinWheel`, wheel-only `spinOnly`; ⚠️ PLATFORM-WIDE shared pieces, owner-approved in session) | `feat/spin-wheel` (worktree `spin-wheel`), **on staging**: phase 1 2026-12-29 (`85a2a9b4`), phase 2 2026-12-30 (`86565b60`) — **NOT on prod** | Phase 1 staging-verified on Bajaj staging (only client with the switch on). Phase 2 (claim checking, editing, delivery, messages): All claim and delivery steps tried on staging 2027-01-01 with 5 made-up shops (send back + correction, edit, cancel, failed, returned, lost + replacement, undo, proof files, bulk files with refused rows); stock and both report files agree. Found: parcel and proof dates showed a false "12:00 am"; fixed, on staging (`351d5148`). Phase 3 reports (deliveries, summary, gift stock, winners for the CA) on staging 2027-01-01 (`6eff6942`). No real event before it is live and the CA has answered | [`SPIN-WHEEL-MODULE-PLAN.md`](SPIN-WHEEL-MODULE-PLAN.md) |
| **GPS freshness 20 s + 15 s manual / submit-time fix** (geo-fence tenants only — `preciseGps` = `outletMasterGeo`, i.e. Bajaj; owner-approved 2026-12-10). Reps' phones deliver readings only intermittently indoors: `GEO_ACQUIRE_FRESHNESS_MS` 10 s → 20 s (matches Kwality); the visibility GPS field's manual Capture / Re-capture and the submit-time fill now wait up to 15 s (`GEO_ACQUIRE_PHOTO_MAX_MS`) like the photo; a failed Re-capture says "Couldn't refresh your location — your earlier location is kept." The KYC board photo (also Bajaj) gets the 20 s window too (its cap stays 5 s). Deoleo: unchanged (no watch; same `getCurrentPosition` call + copy). FE-only — the server's fix-age rule stays ≤ 60 min. | `fix/geo-freshness-20s` (worktree `geo-fresh`), committed, **not pushed** | Built + targeted vitest + tsc green; needs staging verify on Bajaj (indoor re-capture) | [`VISIBILITY-POSM-DESIGN.md`](VISIBILITY-POSM-DESIGN.md) "Photo-GPS overlap" |
| **Hide achievement-only KPIs** (case KPIs BSC / FB1 / FB2 Cases, `KpiDef.achievementOnly`) from sales / partner screens + offers — ⚠️ PLATFORM-WIDE helper, owner-approved | `feat/payout-tracker` (worktree `rel-next5`), **uncommitted** | Built; audit fixes were in progress on 2026-11-27. No commit for it found in git on 2026-12-04 — status unknown, check the worktree | this row |
| **Scratch cards module** (Pladis `pladisindia`; tenant-scoped, flag `scratchCards`) — Phase 1b + Pladis batch | merged into `develop`; worktree `scratch-cards` (`feat/scratch-cards`) | Phase 1a + 1b code is on prod (`1231b8d6`, 2026-12-05) but dormant (flag off, edge worker NOT deployed, no Pladis tenant on prod). **2026-12-08: the Pladis batch `fc174e6b` is LIVE ON STAGING and `develop` contains it** (MIS approve right, Card history, head office Outlet list / Employee hierarchy / Downloads, no delivery status for sales, resend by channel, the two Pladis switches, 194R carry-over for no-ID outlets, bulk allocation by Excel). Verified per role on staging: 8/8 PASS. Both Pladis switches OFF everywhere. Prod-ready from the scratch side. **Its prod migrations are additive only (6):** `20261207100000_scratch_approver_grants`, `20261207120000_scratch_card_history_idx`, `20261207140000_scratch_outlet_beats_isr_mapping`, `20261208100000_scratch_outlet_tds_same_as`, `20261208120000_scratch_outlet_name_keys`, `20261208140000_scratch_allocation_bulk_key_unique`. **2026-12-15: `develop` = `456aaf0b` (pushed, deploying to staging)** with: the `amountNumber` template token (amount without ₹, for templates that already print ₹) `3f656b0c`; the per-client switch `scratchOneRedemptionPerOutlet` `2fa0d563` (one redemption per outlet per campaign; OFF everywhere until turned on); Gifsy-admin edit/delete of an unpaid scratch redemption `766ad387` (additive migration `20261215100000_scratch_redemption_delete_edit`; design §5.2c, UAT guide §14D); and a fix for the pre-existing same-key reveal race (advisory lock per redemption + key). **Next:** (1) after the staging deploy, turn ON once-per-outlet for Pladis staging and runtime-verify delete / edit mobile / edit outlet; (2) finish the WATEST WhatsApp test — approve the ₹10 card once the owner has scratched it, then switch WATEST off; (3) run the pre-release DB tests before the next develop→main. Then Pladis UAT (guide `platform/docs/SCRATCH-CARD-UAT-GUIDE.md`) → the next batched prod release from `develop` (owner go); Pladis go-live steps = `SCRATCH-RELEASE-NOTES.md` §2.7 | `SCRATCH-CARD-MODULE-PLAN.md` RESUME row (+ `SCRATCH-RELEASE-NOTES.md` for release) |
| **Scratch: "Measure outlets by: Cases / Sales value (₹)" per campaign** (Pladis request 2026-12-17; ⚠️ PLATFORM-WIDE shared scratch code, owner-approved in session; default Cases ⇒ Bajaj unchanged; no migration) | worktree `scratch-cards` (`feat/scratch-cards`), **on staging 2026-12-18** (`d2968ac9` + `78a9173c` "sales value" wording; staging-verified with real logins on test campaign INRTST, now switched off) — **NOT on prod** (prod = `af20dde2`) | Staging-verified; training deck + 7 videos updated to ₹ "sales value"; Pladis business points open (GST, invoice vs MRP, rupees vs paise, ₹ club minimums + band counts) | [`SCRATCH-CARD-MODULE-DESIGN.md`](SCRATCH-CARD-MODULE-DESIGN.md) §4.3b, [`SCRATCH-RELEASE-NOTES.md`](SCRATCH-RELEASE-NOTES.md) §8 |
| **Overview = approved-KYC outlets only** (owner 2026-12-09: "show all the information as per the approved outlets only in the Overview") — ⚠️ PLATFORM-WIDE, owner-approved in session ("All clients", incl. Deoleo) | `feat/overview-approved-only` (worktree `.claude/worktrees/overview-approved`), 2 commits (build + audit/owner-decision round), **not pushed** | Every Overview card is filtered ON THE SERVER to outlets whose KYC is currently approved (the canonical points / payout gate — `api/src/admin-core/dashboards/overview-kyc-scope.ts` reusing `loadOutletPayability` / `isPartnerPayable`): Monthly billing progress (+ comparison, "slower than usual", behind-pace / bucket drill-downs + Excel), Same-store growth (+ Excel), Key metrics (active partners, points liability / owed, pending visibility) + Payout summary incl. pending payouts (the /kpis figures use ONE SQL subquery `approvedPartnerIdsSql` — no id lists; proven against the JS gate on real Postgres in `overview-kyc-scope.pglite.spec.ts`), the card's **Download Target vs Sales** (`kycScope=APPROVED`; same not-approved number as the card, bucket-accurate for bucket downloads; the Reports page is unchanged) and the **Daily Ops Digest** billing block (owner 2026-12-09 "approved only everywhere"). **Pending KYC tile is NOT scoped** (the approval queue). Every scoped tile/card says "Approved-KYC outlets only" (+ "N outlets with KYC not yet approved are not counted"; drill-downs say how many would have been in that list); notes only when the API returns `kycScope`. Not changed: the Dashboards sub-pages (KYC / Program Health / Operations / Finance). Disclosed, left as-is: money figures (liability, payouts) follow TODAY's approval; per-owner latest-submission rule for multi-outlet owners (prod has 0); userId-only legacy submissions ignored (same as the engine). Next: gates → staging runtime check on Bajaj → owner go to push | this row |
| **Visibility Guide: campaign "Can replace" photo + rep top card removed** (D5a / D2a) — ⚠️ shared code, owner-approved 2026-12-09 (only Bajaj has a guide) | `feat/guide-campaign-slot` (worktree `.claude/worktrees/guide-slot`), committed, **not pushed** | Built + targeted tests green. Each campaign names the photo it can replace (Photo 1 / Photo 2 / Any photo; started campaigns may change it); resolver, reviewer strip, rep per-photo lines and Excel "Expected POSM" follow it; the rep's "What to photograph this month" card is gone (per-photo lines + a small notice only when there is no photo to put it on). **One additive migration:** `20261209100000_visibility_guide_campaign_replace_slot` (`replaceSlot INTEGER DEFAULT 1` — existing rows incl. live "ADHO Abhyanga Snan" → Photo 1). Next: full gates, audit, staging check as Bajaj (rep + reviewer + editor), then the batched release | `VISIBILITY-GUIDE-DESIGN.md` D2a / D5a |
| **Visibility Guide: campaign "Can replace" photo + rep top card removed** (D5a / D2a) — ⚠️ shared code, owner-approved 2026-12-09 (only Bajaj has a guide) | `feat/guide-campaign-slot` (worktree `.claude/worktrees/guide-slot`), committed, **not pushed** | Built + targeted tests green. Each campaign names the photo it can replace (Photo 1 / Photo 2 / Any photo; started campaigns may change it); resolver, reviewer strip, rep per-photo lines and Excel "Expected POSM" follow it; the rep's "What to photograph this month" card is gone — each camera field has a fixed-height guide box (skeleton while loading, so no button moves), and a notice just above Submit lists guide photos whose field isn't shown, campaigns for a photo the outlet doesn't take, unplaced campaigns and load errors. Audit round 1 fixed (hidden-field photos, layout jump, editor/end-now edge cases, reviewer "Photo 1: …, or <campaign>" rows, preview mirrors the form). **One additive migration:** `20261209100000_visibility_guide_campaign_replace_slot` (`replaceSlot INTEGER DEFAULT 1` — existing rows incl. live "ADHO Abhyanga Snan" → Photo 1). Next: full gates, audit, staging check as Bajaj (rep + reviewer + editor), then the batched release | `VISIBILITY-GUIDE-DESIGN.md` D2a / D5a |
| **Visibility Guide: campaign "Can replace" photo + rep top card removed** (D5a / D2a) — ⚠️ shared code, owner-approved 2026-12-09 (only Bajaj has a guide) | `feat/guide-campaign-slot` (worktree `.claude/worktrees/guide-slot`), committed, **not pushed** | Built + targeted tests green. Each campaign names the photo it can replace (Photo 1 / Photo 2 / Any photo; started campaigns may change it); resolver, reviewer strip, rep per-photo lines and Excel "Expected POSM" follow it; the rep's "What to photograph this month" card is gone — the sheet shows "Loading…" until the guide settles (≤ 4 s) and then the whole form: a plain guide box per camera field ("Expected: …" + image, "or: <campaign>" + image), and above the form the notice (no-guide banner, photos the outlet hides, "doesn't apply here" campaigns, also-valid, warnings) + load error/Retry. Reviewer strip = compact text summary. Audits r1 + r2 fixed. **One additive migration:** `20261209100000_visibility_guide_campaign_replace_slot` (`replaceSlot INTEGER DEFAULT 1` — existing rows incl. live "ADHO Abhyanga Snan" → Photo 1). Next: full gates, audit, staging check as Bajaj (rep + reviewer + editor), then the batched release | `VISIBILITY-GUIDE-DESIGN.md` D2a / D5a |
| **Points rule versions keep their own window** (publishing v3 from 1 Dec CLOSES v2 to 30 Nov and keeps it published, so November recomputes still resolve to v2; same/earlier start still archives) — ⚠️ PLATFORM-WIDE, owner-approved 2026-12-10. Needed for Bajaj's December SAMT versions (visibility gate back) while paid November keeps its no-visibility version | `feat/rule-version-keeps-window` (worktree `.claude/worktrees/rule-versions`, from `develop` `4dd9b0d1`), committed, **not pushed** | Built; targeted tests green (api points-engine + payout-tracker + tracker kind; platform rules dir; both type-checks). `planSupersede()` in `points-engine.service.ts`: later start → close + keep; same/earlier start → archive; refused (400, nothing written): a new end date that would leave the prior's later dates uncovered, a monthly mid-month start or quarterly mid-quarter start over an earlier prior. VERSION_GAP 412 + `confirmGap` retired (body still accepted). Archive does NOT reopen the earlier version (confirm says so). Builder: hand-over preview, "Versions of this rule" panel, "Ended — superseded by vN", Edit-as-new-version only on the latest version + defaults to next month's 1st; list shows windows in words + Active/Scheduled/Ended. Next: full gates, independent audit (money path → dual), staging check as Bajaj (publish a Dec version over a Nov one; recompute Nov + Dec), then the batched release. ⚠️ Before Bajaj publishes the Dec SAMT versions on prod, confirm the 4 current versions start on/before 1 Nov and are open-ended | `POINTS-COMPUTE-ENGINE-DESIGN.md` §3d "Version hand-over" |
| **Re-capture sheet shows the photos** (kept/approved photo as a thumbnail + "Your last photo" under each flagged reason; tap → full-screen viewer) — ⚠️ PLATFORM-WIDE, owner-approved in session 2026-12-10 ("Approved + flagged photo, all clients") | `feat/recapture-show-photos` (worktree `.claude/worktrees/recap-photos`, on top of `feat/overview-approved-only` + the guide changes), committed, **not pushed** | Built + audit round 1 fixed; targeted tests green (api `src/visibility` 27 suites / 669; platform visibility dirs 13 files / 189; api + platform type-check clean). API: `GET sales/captures/:id/photos` + the photo-view media stream also accept the **re-capture right** (`mayRecapture` = the FULL resubmit gate: sent back, current window, capture level, photo-approval mode, in team, outlet still in visibility scope — owner: anyone who may resubmit may see the photos) — every client; no new path; on clients without `salesPhotoViewLevels` an unknown capture id = the same 403 as denied. FE: `RecapturePhotos.tsx` (`useLastCapturePhotos`, `LastPhotosNotice`, `LastPhotoRow`) in the partial re-capture form only; fixed 64 px placeholder + one live region; 4xx = server message once, no Retry; offline/5xx = one list Retry; per-image Retry; "Not in your last submission"; viewer portalled with current labels. Next: full gates, independent re-audit, runtime check as a Bajaj rep on staging (CHANGES_REQUESTED capture; also a Deoleo-like client without `salesPhotoViewLevels`), then the batched release | `VISIBILITY-POSM-DESIGN.md` §19 |
| **Forms without a separate GPS field** (per-photo locations satisfy the geo-fence save check; review pins of a Geo tag field no longer show the photos' verdict as their own) — ⚠️ PLATFORM-WIDE, owner-approved in session 2026-12-10 | `fix/form-photo-location-counts` (worktree `.claude/worktrees/geotag-builder`, from `develop` `34fe2f3e`), committed, **not pushed** | Built; targeted tests green. `formCapturesLocation` counts a CAMERA field with `geotag` + `geoFenceRequired` (geotag-only does not — the server would take the legacy GPS path). Review detail `geo[]` gains `usedForFence` + `ownDistanceMeters` on EVERY GPS ref (from the capture's own form version; null for a 0,0 non-fix); a non-fenced GPS pin reads "<label> (not used for the geo-fence check)", no verdict dot, own distance only; the fenced pin keeps the verdict dot but shows its OWN distance, and a stored capture location that differs from it (location-gate re-pointing to the submit-time fix) gets its own "Capture location (saved with the capture; …)" pin. Builder shows a non-blocking amber warning when every fence-required photo is optional/conditional and there is no GPS field. Audit fixes committed. **Bajaj can now drop Geo tag 1/2 — to do after release: turn OFF "Capture GPS on submit" first (it requires a GPS field), then save a new form version without Geo tag 1/2, then on staging verify an OLD capture still shows its Geo tag pins (form-version snapshot present).** Next: full gates, independent audit, staging check as Bajaj (form builder save without Geo tags; reviewer drawer on an old + new capture), then the batched release | `VISIBILITY-POSM-DESIGN.md` §20 |
| **Programme T&C PDF per tenant** (owner request 2026-12-14; shared code, tenant-scoped in effect) — Gifsy admin uploads a PDF + version label per client (confirm step; labels unique ignoring case); WITH a document, a "Read the Terms & Conditions (PDF)" button under the KYC consent checkbox and the partner profile "Terms & Conditions" row open it via a 15-min signed `/api/help/media?token=` URL minted on tap (no proxy change); the KYC consent sends the offered document id — a mismatch → 409 "terms were updated", OTP not consumed; a changed document unticks the consent and Verify waits for re-agreement; ConsentRecord cites the version "offered at consent" + document id + sha256. Deploy note: ship code first, upload after; reps with an old page open must reload. WITHOUT a document both screens are byte-identical to before. **One additive migration:** `20261214100000_program_terms_documents`. First tenant Deoleo (upload after deploy), Bajaj later | `feat/program-terms-link` (worktree `.claude/worktrees/dec12-fixes`), committed, **not pushed** | Built; audit rounds 1 (6 items) + 2 (4 items) fixed; targeted jest/vitest + both type-checks green. Next: full gates, re-audit, staging check as Bajaj + a doc-less tenant (upload as Gifsy admin; open as rep + partner incl. an iOS home-screen app; consent row shows the version; replace the doc mid-KYC → 409 then re-verify the same OTP), then the batched release | [`PROGRAM-TERMS.md`](PROGRAM-TERMS.md) |
| **My Team money line + sort + team totals; every sales target view = KYC-approved, active outlets** (owner requests + decisions 2026-12-15) — ⚠️ PLATFORM-WIDE, owner-approved in session (all clients incl. Deoleo) | `feat/team-money-line` (worktree `.claude/worktrees/dec12-fixes`, from `develop` `15a54bbf`), 5 commits, **not pushed** | Built + audit rounds 1–3 fixed; targeted jest (`src/sales`) + vitest (sales components / team / dashboard / leaderboard / kyc) + both type-checks green. **Population = `isSalesTargetOutlet`** (canonical payable owner via `outletPayability` / `resolveEffectiveKycStatus` / `isPartnerPayable` + same client + `Outlet.isActive` + listed; re-KYC flags don't exclude) on My Team (% + ₹), RLP vs BSC Trend Comparison (ratio + ₹), Target Achievement card, 6-month trend card, Ranks leaderboard (+ unused `getTeam` targetPct) — each labelled "KYC-approved, active outlets" (trend views add "based on each outlet's current KYC/active status"). **Never a silent drop:** LISTED excluded outlets' target AND sales stated in one line grouped by reason (`salesTargetExclusion` / FE `excludedNote`), incl. the all-excluded cases (card + trend explain). **API additive:** team-view `kpis[].unit/rollup`, `moneyKpi`, member + summary `total` (+ `summary.kpiValues`) incl. `excluded{Target,Outlets,Sales,SalesOutlets,Reasons}`; trade-comparison buckets same + `kpiRollup`; `/sales/targets` `excluded[]`; `/sales/target-trend` `outletCount` + `excluded`. Team total = ONE aggregate over the root's UNIQUE outlets. **FE:** money line, "✓ Total met · N outlets still short", returns (toward zero), "No sales yet" once per card, team strip + "counts once" hint, per-KPI totals, Sort row in the URL. Next: full gates, independent re-audit + UI/UX lane, staging check as Bajaj (ASM → SO drill-down, BSC/RLP filters, 375 px; dashboard card + trend + Trend Comparison + Ranks), then the batched release | [`BAJAJ-CUSTOMIZATIONS.md`](BAJAJ-CUSTOMIZATIONS.md) §17 |
| **KYC dashboard: "Approved in <month>" card replaces "In Pipeline"** (owner 2027-01-02) — ⚠️ PLATFORM-WIDE, owner-approved | `feat/kyc-approved-card` (worktree `.claude/worktrees/prod-batch`, from `develop`), committed, **not pushed** | Built; targeted tests + both type-checks green; no migration. Same number as the "Processing SLA" box (`approvedInMonth`), split first-time / re-KYC / not known (`approvedInMonthSplit`), click → the outlets (`GET admin/dashboard/kyc/approved-outlets`, 25 per page). The one top-row card that follows the Month filter. A KYC since sent back for re-KYC leaves its month's count until approved again; an outlet only flagged by the bulk re-KYC upload stays counted until its KYC is filed again. `headline.inPipeline` stays in the API but no screen shows it. Next: audit, staging check as Bajaj; on prod, Dec 2026 should read Bajaj 16 (11 + 5), Deoleo 1 | rules: `api/src/admin-core/dashboards/kyc-approved-in-month.ts` |
| **MSG91 webhook "Add Condition"** (receive only portal reports) | — | Owner deferred 2026-11-19. ⚠️ Can't simply filter on `crqid`: scheme sends and some untracked paths carry none (their reports would be lost). Needs a design. | this row |

Everything listed here on 2026-11-24 (delivery address on the fulfilment sheet etc.) shipped in `fe7900af`; the target
"to go" display rules listed on 2026-11-27 shipped in `06c6e484`.

## 4. What's next / waiting on the owner

0. **Cloudflare download-cache leak** — code fix LIVE on prod since `1231b8d6` (§8). Still optional for the owner:
   Cloudflare zone Cache Rule "bypass cache for `/api/*`" + Purge Everything (pending).
0a. **Next prod release = develop as ONE batch** (now: the Pladis scratch batch `fc174e6b`, READY; owner 2026-12-08: goes in the NEXT prod release — NOT in the `e52081b4` release (main got the payout-tracker + CI fixes as cherry-picks); release = clean merge of develop; handover = `SCRATCH-RELEASE-NOTES.md` §2) — owner
   decision 2026-12-04; no cherry-pick release (§1). Exception made: hotfix `46fa90da` (2026-12-07).
0b. **Payout-tracker go-live steps 3–4** (owner creates the prod scheduler `payout-tracker-prod`; Bajaj WhatsApp
   templates in the console) — status not re-recorded here since 2026-11-27; check before relying on it.
0c. **Bajaj December points rules (do in this order):** first finish November (BSC points credit not done yet). Only
   then publish December versions of the 4 SAMT rules WITH the visibility gate, effective 2026-12-01. The SAMT rules
   have had no visibility gate since 1 Nov. With `feat/rule-version-keeps-window` live, a version effective 1 Dec
   closes November's version to 30 Nov and keeps it paying November (an effective-from of 1 Nov or earlier would
   REPLACE it — check the date); on a build WITHOUT that branch, publishing archives November's versions. Unnati TOTAL rule
   v5 (= v3) on prod is the only rule that reads visibility.
0d. **Deoleo fund reconciliation:** no opening balance and no receipts yet → low-balance e-mails are paused until an
   opening balance exists. The opening date must be **on or before 1 Sep 2026**, or Aug–Oct payouts drop out.
0e. **Pending prod one-offs after the 2026-12-08 release** (owner go for each — prod writes):
   - **Bajaj `newOutletCutoffDate` = 2026-05-01** (Gifsy Settings card) — until set, prod same-store shows one "Started
     billing" step instead of Newly onboarded vs Restarted.
   - **Two camera help guides + videos on Bajaj prod**: "Allow camera access (Android)" + "Allow camera access (iPhone)".
     Prod still has the single old-text "Allow camera access" guide with no video, so "Watch how" doesn't show — copy
     both via the Gifsy console (`HELP-VIDEOS.md` entries 3 / 3b).
1. **Open owner decisions (2026-11-27):**
   - KYC business-document change — estimate only so far.
   - October cases for the Oct–Dec (Q3) consistency bonus.
   - Beat names missing for approved outlets.
   - Bajaj cash-redemption WhatsApp message.
   - Zomato ₹1,001 item.
   - Test outlet `11111111`.
   - WhatsApp number formatting (`12535` vs `12,535`).
   - Disable the staging legacy KPIs.
   - Excel / email formatting request (coloured header sections + conditional formatting on summary values) — tracker
     workbook part shipped in `06c6e484` (`dbc30731`); check with the owner whether anything else was meant.
2. **Added 2026-11-24 (still open unless the owner says otherwise):**
   - **Fund reconciliation data per client**: opening balance + as-of date, agency fee (% or flat), discount per voucher
     item, low-balance threshold + recipients (Gifsy console → client → Fund); and whether to switch client alert
     e-mails ON (`FUND_ALERTS_LIVE=true` in `deploy.yml`, then a deploy).
   - **Hubble prod webhook** never called → ask Hubble to register
     `https://gifsy-api-4d4n5mc6yq-el.a.run.app/v1/hubble/webhook` (+ the shared signing secret). The 2-min re-check
     covers it meanwhile.
   - **MSG91 WhatsApp report webhook** auto-paused 2026-11-24 (burst from direct MSG91 campaigns). Prevention options,
     none chosen: keep 2 API instances warm / schedule the missed-report reconcile / big campaigns from a separate number.
   - **Program Health (optional)**: "Redeemed (period)" includes imported vendor burns; held balances are not in the
     liability. Offered: split the card / show held next to liability. *(2026-12-09, branch `feat/voucher-code-permission`,
     not yet pushed: "Redeemed" is now NET of redemption-order refunds, with a "deducted − refunded (N failed orders)"
     sub-line; each refund comes off the month of its DEDUCTION (OTP confirm), never the order's creation month, so
     net ≥ 0 by construction; un-nettable refunds are shown as "not subtracted" — definition in `GO-LIVE-ISSUE-LIST.md`
     (dashboards row) + `program-health-dashboard.service.ts`. Imported vendor burns are still inside the gross.)*
   - **Edge**: estimate only — needs screenshots of what client users see.
3. **Bajaj TDS method — decide BEFORE the first live Bajaj credit payout.** With no `tdsPolicy` row Bajaj resolves to
   the default `{SEC_194C, GROSS_UP}` (`api/src/tenant/tenant-settings.service.ts`). Owner to confirm on Gifsy → TDS
   Treatment. (Not re-checked since 2026-11-24.)
3a. **Central TDS system (owner 2026-12-08) — for the TDS work stream.** The owner wants TDS to be ONE central system
   that applies the client's Deduct / Gross-up selection across EVERY benefit type (loyalty incentives, cash
   redemptions, gifts, visibility, off-portal payments, scratch-card prizes), not per module. Scratch prizes (an
   incentive, additional to the other types) are recorded today with "TDS method not yet recorded" and shown at the
   client-borne gross-up figure — nothing blocks Pladis go-live. Current state, code pointers and the open questions:
   [`SCRATCH-CARD-MODULE-DESIGN.md`](SCRATCH-CARD-MODULE-DESIGN.md) §6A.8.
4. **Bajaj points (November onward):** rules spec [`BAJAJ-POINTS-RULES-SPEC.md`](BAJAJ-POINTS-RULES-SPEC.md); engine
   first live month = `2026-11` on prod + staging. November payout file sent (§1); November BSC points credit still to
   do — never credit points without the owner.
   **Never run a points compute for Apr 2025 – Oct 2026** (imported, paid by the vendor).
5. **SAMT ADHO / NON ADHO split** (Bajaj RLP card: Total ≠ ADHO + NON ADHO): Bajaj to re-send SAMT targets with the
   split → widen ADHO applies-to on BOTH the KpiDef and the sales KPI definition to Unnati + SAMT (staging first) →
   re-apply November sales. (Status not re-checked since 2026-11-16.)
6. **October files from Bajaj** (rewards + cases) — import when received (cases also feed item 1's Q3 bonus question).
7. **Month-end sales files (300–350 MB):** test a 200 MB+ real Bajaj file on staging before 30 Nov (owner to send it).
8. **Hubble:** ask which of Ajio / MakeMyTrip / Myntra / Uber are claim-code-only → add product ids to
   `HUBBLE_CLAIM_CODE_PRODUCT_IDS`; rotate the Hubble client secret (was shared in a screenshot).
9. **Wallet reversals on Bajaj prod:** the LEGACY engine was retired in release/next2 (prod 2026-11-22). Before the
   first Bajaj reversal, check the credits-screen readiness line (re-run the backfill if it shows un-sequenced wallets).
   → `WALLET-REVERSAL-ENGINE-DESIGN.md`
10. Smaller open items: Bajaj prod ticket-remarks inbox (unset at last check); real-phone location test (Android +
    iPhone); confirm the Cloudflare Workers Paid monthly request budget against the ~30k req/h peak; stray `gifsy`
    `tdsPolicy` row (harmless; delete when convenient); recheck the 4× `/v1/auth/refresh` 503 seen 2026-11-24 17:59 IST
    (refresh-row lock timeout `55P03`, two simultaneous refreshes of one login).

## 5. Owner process rules (adopted — apply to every change)

- **No silent pass-throughs.** Every skip, refusal, fallback or "not applied" is called out in plain words to the
  admin/user on screen (and in logs) — never swallowed.
- **Platform-wide changes need explicit in-session owner approval before building** (root `CLAUDE.md` 🚦; enforced by a
  `PreToolUse` hook on push / prod dispatch). Prefer tenant-scoped.
- **Batch deploys** — GitHub Actions is metered (free tier); bundle work into releases.
- **Prod deploy = the owner clicks "Deploy — Production (main)"**. Never merge to `main`, deploy prod, or run a
  prod/staging DB write without the owner (show the SQL/commands, confirm a backup, wait).
- Staging role tests: log in yourself with `FIXED_OTP` 123456; prod logins stay with the owner.
- Imports: exhaustive source→DB reconciliation + dual audit; copy vendor files to our storage (vendor links expire).

## 6. How to deploy

**Gates (before every push):** `bash scripts/gates.sh` — api jest · api `nest build` (asserts
`dist/main.js`) · platform vitest · platform `tsc --noEmit`; jest + vitest capped at **3 workers** each (`GATES_WORKERS`, owner 2026-12-05) so the laptop stays usable — a full run takes ~40–50 min. Read ITS exit code / `GATES:` line; never a piped exit code.
The committed pre-push hook (`.githooks/pre-push`, enable once with `bash scripts/setup-hooks.sh`) runs the full gates on
any code push. Gates do not boot the DI container — the staging deploy health check is the boot test.

**Pre-release real-Postgres DB tests (2026-12-05):** the `api/test/*.e2e-spec.ts` suites (wallet reversal engine, refresh
race, OTP claim, sales apply jobs/apply, scratch module) — the only real-DB proofs of locking on money + auth paths —
never run per push. They run **before every prod release**: `deploy.yml` calls `pre-release-db-tests.yml` as a REQUIRED
job (throw-away Postgres 15 container on the runner, real parallel connections; no secrets, no GCP); also dispatchable
alone. Locally: `cd api && npm run test:db` (one suite: `npm run test:db -- scratch-draw`) — PGlite unless
`WRE_PG_ADMIN_URL` points at a throw-away local server; on PGlite every case needing parallel connections is SKIPPED with
its reason printed (not concurrency evidence). `skip_db_tests` on the prod dispatch is for emergencies only.

**Staging:** push to `develop` → `deploy-staging.yml`: tests (`needs: test` — a RED suite silently skips the deploy) →
preflight (`SALES_IMPORT_DRAIN_SECRET_STAGING` exists) → build → `gifsy-migrate-staging` → Sales Import + Downloads
worker jobs → jobsExecutor grant → API (1 GiB) → frontend. "Pushed" ≠ "deployed": verify the serving image (§7).

**Production** (owner-gated; each step needs the owner's go):
1. Staging-verified develop SHA, full gates green on that SHA, owner UAT done.
2. **Backup:** `gcloud sql backups create --instance=gifsy-db --project=gifsy-platform --description="pre-release <sha>"`
   and note the backup id (2026-11-15: `1794744368023`).
3. **Prepare main:** bring `main` to that develop SHA (fast-forward). If a main-only revert is ever pending, it must be
   re-applied explicitly — a merge does not undo a revert.
4. **Owner dispatches** GitHub Actions → **"Deploy — Production (main)"** → **Run workflow** (branch `main`) — that is the ONLY
   click since 2026-11-21: the owner unticked **Required reviewers** on GitHub Environment `production`, so the
   `approve` job no longer pauses (it stays in `deploy.yml` as a harmless no-op; tests still gate the deploy).
   `deploy.yml` is `workflow_dispatch`-only; a
   push to `main` never deploys. ⚠️ **Never "Re-run" an older run** — it redeploys THAT run's old commit (2026-11-19:
   a re-run put `71df01f7` on prod for ~1 h). Before the deploy: pause `voucher-dispersal-drain-prod` and ask that no
   sales file is applied; resume the scheduler after verification.
   Order: CI tests + pre-release DB tests (in parallel, both required) → (approve) → **PREFLIGHT** (metadata-only: `HUBBLE_CLIENT_ID`, `HUBBLE_CLIENT_SECRET`,
   `HUBBLE_WEBHOOK_SECRET`, `SALES_IMPORT_DRAIN_SECRET` must exist with an ENABLED version — else stop, prod untouched)
   → build → `gifsy-migrate` → `gifsy-sales-import` + `gifsy-exports` jobs → jobsExecutor grant → API (1 GiB, min 1) →
   frontend → health check.
5. A flaky CI test fails the run **before** anything touches prod: fix the test (test-only commit), re-verify, redeploy.
6. Verify (§7), then update this file + the release log in `DOCS-INDEX.md`.

**Fund reconciliation e-mail switch (in the deploy workflows — `--set-env-vars` REPLACES the env list on every deploy,
so a value set by hand on the service is lost at the next deploy):**
- **Production** (`.github/workflows/deploy.yml`, API step): `FUND_ALERTS_LIVE=false` until the owner decides — one obvious
  line to flip to `true` before cutover (comment above the step). `false` = no client receives a low-balance e-mail (the
  digest and the client view say "switched off on this server").
- **Staging** (`deploy-staging.yml`, API step): `FUND_ALERTS_TEST_RECIPIENT=ops@gifsy.in` — every client alert goes only
  to that internal inbox (subject names who it would have reached); `FUND_ALERTS_LIVE` is never set on staging. The
  address must be on an internal domain (`REPORTS_RECIPIENT_DOMAINS`, default `gifsy.in`) or nothing is sent.

Detailed runbooks: [`runbooks/PROD-CUTOVER-RECORD.md`](runbooks/PROD-CUTOVER-RECORD.md) (preflight + checklist),
[`MIGRATIONS.md`](MIGRATIONS.md), [`ENVIRONMENTS.md`](ENVIRONMENTS.md).

## 7. How to verify

- **Serving SHA** (never branch HEAD):
  `gcloud run services describe gifsy-api --region asia-south1 --project gifsy-platform --account=<owner> --impersonate-service-account=gifsy-ops@gifsy-platform.iam.gserviceaccount.com --format='value(spec.template.spec.containers[0].image)'`
  (same for `gifsy-frontend`; staging = `gifsy-api-staging` / `gifsy-frontend-staging`, tag `staging-<sha>`; prod tag = bare `<sha>`).
  Jobs: `gcloud run jobs describe gifsy-exports|gifsy-sales-import …`.
- Health: API `/health` 200; `deoleo.gifsy.in/auth/login` and `bajajloyalty.gifsy.in/auth/login` render their own branding.
- Runtime: real login per role (staging: `FIXED_OTP` 123456 — accounts in §9), the changed flow end-to-end, an honest
  unhappy path, Deoleo no-change check when the change is platform-wide. Bajaj staging is the default tenant for UI checks.
- Downloads: request a heavy report → QUEUED → RUNNING → READY within minutes; `gcloud run jobs executions list --job=gifsy-exports`.
- After a migration: the `gifsy-migrate` execution succeeded.

## 8. Known traps (read before touching the area)

**🚨 Cloudflare edge-cached API downloads (found 2026-12-03, staging screen pass) — ✅ fixed on prod since `1231b8d6`**
- Status 2026-12-05: the code fix `19d8f279` is LIVE on prod (`1231b8d6`, verified with anonymous requests). Before that, prod (`c9967185`) was exposed. The owner's Cloudflare cache rule + purge is still pending (optional, independent).
- API responses had NO `Cache-Control`, so Cloudflare applied its defaults to any `/api/…` URL ending in a
  "static" extension (`.xlsx`, `.csv`): stored at the EDGE for 4 h keyed by URL only and served to the next caller
  **without a login** (`CF-Cache-Status: HIT` on an anonymous curl of the Pladis redemption-history Excel), and told
  browsers `max-age=14400` (a second user on the same device got the first user's file). Same zone + worker serve
  PROD: routes on `main` with this shape = voucher-dispersal `campaigns/:id/report.xlsx` (voucher codes) +
  `template.xlsx`, sales-import `:id/errors.xlsx` + `:id/unmatched.csv`; scratch adds 5 more (staging only).
- **Fix (owner-approved 2026-12-03, ⚠️ platform-wide):** `api/src/common/no-store-by-default.middleware.ts` = FIRST
  middleware in `main.ts` → every API response defaults to `private, no-store` (handlers that set their own still
  win: branding assets, tenant routing, photo thumbnails); platform `proxy.ts` 401 for `/api` also `no-store`.
  **Plus** a Cloudflare zone Cache Rule "bypass cache for `/api/*`" + Purge Everything (owner, in the dashboard —
  no Cloudflare token with cache permissions exists on the laptop). The zone rule may NOT cover the
  `gifsy-proxy` worker's own `fetch()` to `*.run.app`; the origin header is what closes it for good.
- **Status:** LIVE + verified on staging (`16951e27`, 2026-12-03) and on prod (`1231b8d6`, 2026-12-05, anonymous-curl proof on bajaj/deoleo hosts). Owner's Cloudflare rule + purge: pending.
- **Rule:** never return per-user data without `private, no-store`; never name a download route with a file
  extension unless the response is public. After any deploy touching downloads, prove it with an ANONYMOUS
  `curl -sI https://<host>/api/<download>.xlsx` (no `HIT`, header = `private, no-store`).
- Separate, not yet diagnosed: anonymous `/api` requests sometimes get a 404 page with `x-tenant-valid: false`
  instead of 401 (seen on `uat-pladisindia`).

**Ops access / infra (2026-11-24)**
- The keyless ops identity (`gifsy-ops` impersonation) can read logs, run the read-only probe job and describe
  services, but **cannot create or read secrets, or create Cloud Scheduler jobs**. Those need the owner's own account.
  The owner's PowerShell blocks `gcloud.ps1` (execution policy), so hand them commands using **`gcloud.cmd`**.
- Cloud Run API has **CPU throttling ON** → in-process `@Interval` timers don't run while idle. Every background job
  must be triggered by Cloud Scheduler (push-drain, voucher-dispersal-drain, hubble-sweep, reports-run, expire-sweep).
- Worktrees share packages through junctions. Since 2026-11-24 the REAL `api/node_modules` + `platform/node_modules`
  live in `.claude/worktrees/rel-next4` (clean `npm ci` from the release lock files); `help-videos` and `vd-int` link to
  them. `prisma generate` in any linked worktree replaces the generated client for all — generate from the worktree
  whose schema is the superset, and re-generate before tests.
- ⚠️ **Before deleting ANY worktree, resolve where its node_modules really live** (links chain: A → B → C). Never
  `git worktree remove` / `Remove-Item -Recurse` a folder that holds the real packages or contains a junction — unlink
  junctions with `cmd /c rmdir <link>` first. (2026-11-24: removing merged worktrees deleted the shared packages, which
  sat in `memory-safety` behind a link chain; rebuilt with `npm ci`.)
- A Cloud-Scheduler POST with no body gets **411** from Google's front end — create jobs with `--message-body="{}"`.
- **`gifsy-oneoff-staging` is unusable (2026-11-27):** its pinned image was garbage-collected ("Image not found") and
  `gifsy-ops` cannot update job images (no Artifact Registry download permission). For staging DB one-offs use
  **`gifsy-exports-staging`** (current image, `DATABASE_URL_STAGING`) with a per-execution override
  `--args="^@@@^-e@@@<script>"`; the script must guard `current_database() = 'gifsy_staging'`.
- **Payout tracker "already-done" on staging:** a `tenant_report_runs` row for today (e.g. from an earlier run on old
  code) blocks the day's send. Clearing it is a staging DB write (owner OK + backup print). Staging's "sales up to" date
  follows staging's own (older) sales file, not prod's. → `PAYOUT-TRACKER.md` §8 / §10

**Sales Import / targets**
- Focus product names come from the **target file's SECOND column with the same heading** as the KPI (the first is the
  value, the second the per-outlet names → `OutletTarget.targetValues.__names[kpiCode]`). A missing/misplaced second
  column = no focus names for that month.
- The Sales Import KPI's scope is **INTERSECTED** with the KpiDef's applies-to scope (Targets → KPIs). A sales KPI scoped
  wider than the target KPI still writes only the target KPI's outlets; disjoint scopes write nothing.
- Never compute points for months that were imported as already-paid (Bajaj Apr 2025 – Oct 2026).
- `__names` is the only non-KPI key in `targetValues`; anything enumerating KPI codes must skip it.

**Money / wallets / TDS**
- `CreditPayoutEntry.outletId` is the outlet **CODE** (no FK); the frontend's `outletId` is the Outlet **CUID**.
- A paid `PayoutTransaction` is `status='SUCCESS'` (no `PAID` in that enum).
- A partner's Wallet row is created only at KYC approval — pre-KYC point paths must upsert.
- Absent `tdsPolicy` → `{SEC_194C, GROSS_UP}`; a malformed one throws (fail-closed). **Deoleo has no `tdsPolicy` row**
  → 194C + gross-up, so any off-portal VISIBILITY rows for Deoleo would be refused (gross-up 194C must go through the portal).
- **Points engine pays once per month per period** (since `c9967185`). Released by mistake → only a Gifsy-admin void
  fixes it. Outlets held back (KYC not approved) are lost for that month.
- **Stale pending payouts — process only (owner DECLINED system safeguards, 2026-12-03/04):** never fold an unpaid
  month into the next month's amount; at month-end check Status → Pending; bank-file every field of a batch.
- **Bajaj points-rule versions (branch `feat/rule-version-keeps-window`):** publishing a version that starts LATER
  than the current one closes the current one to the day before and keeps it published — it keeps paying its own
  months (e.g. a November recompute). A version starting on the SAME day or EARLIER replaces the current one (it is
  archived and pays nothing; re-runs of its months use the new version). So check the **Effective from** date before
  publishing (December versions → 1 Dec 2026; "Edit as new version" defaults to the 1st of the current IST month). Read
  the builder's "Heads up" / red box — it shows exactly what publishing will do (§4 item 0c). Only true once this
  branch is deployed — an older build still archives the current version on publish.
- Points and ₹ payouts are credited in **whole units**, rounded half-up once.
- 8 Bajaj wallets are intentionally negative (sales returns); the interim rule refuses points reversals on wallets with debt.
- Liability on dashboards (since `4a48dc0d`) = Σ **positive** balances; "points owed" = how far
  below zero balances are — never net them (owner D1/D2, 2026-11-19). Bajaj prod's 8 imported negatives = −3,549 pts.

**Webhooks / MSG91**
- Every vendor webhook (MSG91 status, Hubble) must be `@SkipThrottle()` — the global 60/min bucket is keyed per IP and
  vendors post from a few shared IPs. MSG91's WhatsApp "On Outbound Report Received" fires for EVERY message on the
  number, incl. campaigns sent from the MSG91 panel, so volume is unrelated to portal sends. On repeated 4xx MSG91
  **auto-disables** the webhook (email "paused"); re-enable at WhatsApp → Webhook → pencil → **Webhook Status** → Update.
  Proof it works: `gcloud logging read … httpRequest.requestUrl:"/v1/notifications/status"` shows 201s.
- Hubble's **prod webhook is NOT registered** — Hubble has never POSTed `/v1/hubble/webhook` (14 days to 2026-11-24).
  The automatic re-check (`RewardsService.sweepHubbleOrders`) is the safety net, driven by Cloud Scheduler
  `hubble-sweep-prod` / `-staging` → `POST /v1/hubble/sweep` (secret `HUBBLE_SWEEP_SECRET[_STAGING]`, in the deploy
  preflight — create it BEFORE deploying; create the job PAUSED, resume after the deploy). The in-process `@Interval`
  tick is OFF in both deploys (`HUBBLE_ORDER_SWEEP_ENABLED=false` — prod CPU is throttled when idle). An order still open
  1 h after hand-off is flagged `HUBBLE_STILL_OPEN_STALE` (also once for anything past the 7-day window); an unflagged
  "no order" gets `HUBBLE_INDETERMINATE` (refundable only by ops Retry). It never refunds on "no order". Runbook §2a.
  Register the webhook with Hubble anyway.
- No manual FORWARD move (→PROCESSING / DISPATCHED / DELIVERED) on a Hubble-handed order without a code (owner
  2026-11-24): `transitionOrder` refuses it (console, dispatch controller, bulk upload row error) and the console hides
  "Advance". Exits: Retry with Hubble / Fulfil manually; reconcile + auto re-check are exempt.
- Hubble: a timeout is **not** a "no". Never refund a Hubble order by hand — use the runbook. Hubble only documents
  order statuses SUCCESS / PROCESSING / FAILED — CANCELLED / RETURNED are OUR redemption statuses, not Hubble's.
- TDS 194R is keyed by the **payee PAN snapshot** (`payeePan`), not the outlet's current owner; every new payout path
  must stamp it (see design doc §9 "import rule"). Any new automatic/timer frontend request must carry
  `X-Background: 1` (`{ background: true }`), or the Usage report counts it as activity.

**Data / Prisma / DB**
- Never `isActive:true` as an "active outlet" denominator (use `deletedAt:null AND deactivatedAt:null`); `isActive:true`
  means approved+active.
- Prisma `{not: X}` / `notIn` drops NULL rows → `OR:[{col:null},{col:{not:X}}]`.
- Bulk write loops in one interactive `$transaction` time out at tenant scale → chunk, or raise the timeout for money paths.
- Re-KYC has two entry paths (in-app flips the submission; bulk upload sets only `Outlet.reKycFlags`) → gate on
  `isReKycActionable(flags, latestStatus)`.
- **Re-KYC on imported outlets:** imported outlets (e.g. the Bajaj prod import) never had an owner photo / address proof
  on file. Before `150ed301` (prod `fb14bdf5`) a re-KYC that didn't flag those slots dead-ended; now any slot / required
  text with nothing valid on file opens as "Not on file — please capture" and is recorded `NOT_ON_FILE`. "On file" is
  computed by the server from the last accepted submission — never re-derive it on the phone.
- **Re-KYC payment details are ONE group:** any payout flag opens bank + UPI + cheque; a changed bank account/IFSC needs a
  NEW cancelled cheque (server 400) — the old cheque is never carried to a new account or a UPI submission.
- **Re-KYC with NO payout method on file (branch `fix/rekyc-payment-open`, owner-approved platform-wide 2027-01-01, NOT
  pushed):** "nothing on file" = no UPI ID AND no account number + IFSC (raw partner columns; a hidden unverified rail
  counts as on file). On a field-flagged re-KYC the payment group then OPENS as if flagged (server `withPayoutNotOnFile`
  in `common/rekyc-fields`; wizard reads `existingKyc.payoutNotOnFile` — never re-judged). The server refuses a re-KYC
  that could set a payout but leaves none (`resolveReKycPayout` rule e); reviewers see getOne
  `payoutMissingAfterApproval` as a red warning. Stale page: the wizard declares `paymentDetails` in
  `reKycOpenedFields`; if a payout was saved meanwhile (payment locked again) the server refuses ("Payment details were
  added for this outlet while you had this form open — nothing was saved. Go back to the KYC list, reopen the outlet and
  submit again.") — never a silent drop; an old cached page gets the same reload wording. Owner 2027-01-01 (audit):
  **ANY payout on file counts** — a UPI ID or a complete bank account on file = payment details, regardless of mandate /
  upiEnabled (the allowed-rails reading was built then REVERTED by the owner); the method for a NEW entry still follows
  the mandate + UPI gate. Payment is required for every client incl. Bajaj (captureBankAtRedemption does not exempt);
  ANY re-KYC submitted with nothing on file (admin-flagged payment, blanket, or the nothing-on-file opening) records
  `payoutOnFileAtSubmit` and approval refuses (409) if a payout was saved since (stripped from every surface); the
  reviewer warning is computed only for KYCs awaiting review, never for the submitting rep, shown only beside Approve and
  only to a viewer who can act now (Gifsy at PENDING_GIFSY / the server's canAct at field stages); the bulk-verify
  preview warns per approving row (a read failure → a loud "couldn't check" row warning). ONE payment column only (cheque-only requests
  accepted as lost; an old "Cancelled Cheque = Yes" row is shown as "Payment details = Yes" with a warning). Re-KYC Excel: ONE "Payment details (Bank or UPI)" column (Yes = the
  five payout text flags → whole group); old files with the six per-field payment columns are still accepted (OR'd).
- ⚠️ **Known, accepted (owner 2027-01-01, not fixed) — re-KYC payment wording/race edges:** (a) the re-KYC Excel template
  + in-app guide choose "Bank OR UPI" vs "bank details" from the browser SESSION's Gifsy settings (`getGifsySettings`),
  not a fresh server read — a just-toggled upiEnabled shows stale wording until reload; per-outlet mandates are enforced
  by the KYC form, not the template text. (b) A payout saved in the milliseconds between create()'s partner read and its
  draft write is not caught at draft time; the approval-time `payoutOnFileAtSubmit` 409 is the backstop.
- ⚠️ **Known issue, OPEN (not fixed) — re-KYC for a multi-outlet partner:** the on-file docs are computed per
  PARTNER, not per outlet; and approval writes the staged address to the
  partner's **PRIMARY** outlet, not necessarily the outlet being re-KYC'd. → [`PARTNER-MULTI-OUTLET.md`](PARTNER-MULTI-OUTLET.md) §2.5b
- Staging and prod share the private-IP Cloud SQL instance `gifsy-db` (DBs `gifsy_staging` / `gifsy_prod`): every
  one-off op guards `current_database()` first. One-off jobs use raw `pg` (Prisma 7 driver adapter: bare `new PrismaClient()` fails).
- Never `prisma migrate dev`. Run `prisma generate` before gating a schema change.
- Migrations: use a plain `SET lock_timeout = '5s';` at the top and `RESET lock_timeout;` at the end — **`SET LOCAL` is
  ignored by `prisma migrate deploy`** (Postgres logged "SET LOCAL can only be used in transaction blocks", 2026-11-18).
  Write new migrations idempotent (`IF NOT EXISTS` / guarded `DO` blocks) so a lock-timeout failure can simply be
  resolved and re-run. Never edit a migration already applied anywhere (checksum).
- Worktrees share `node_modules` (junction): a schema change must make the worktree's `.prisma` / `@prisma/client` local
  before `prisma generate`, or it breaks every other worktree's client.

**Platform / infra**
- Cloud Run throttles CPU between requests → periodic work runs from Cloud Scheduler → internal endpoint, not `@Cron`.
- A new `public/` subdirectory needs the `platform/src/proxy.ts` matcher exclusion; a no-session `@Public` API path also
  needs a `PUBLIC_PATHS` entry. Prove on the real staging edge, not `next dev`.
- Any new GIFSY-wide read uses `platformWide(user)` (assumed operators are scoped to the tenant).
- `FIXED_OTP` disables rate limiting on staging — throttling can only be proven on prod.
- Windows-created secrets can carry a trailing `\r` or a BOM — strip before saving.
- gcloud on the owner's machine may default to another project/account — always pass the account + project. Since
  2026-11-20 `gifsy-deployer` is CI-only (least-privilege); laptop ops use the KEYLESS `gifsy-ops` identity:
  `--account=<owner> --impersonate-service-account=gifsy-ops@gifsy-platform.iam.gserviceaccount.com --project=gifsy-platform`.
- **Cloudflare Workers request quota:** every page view, RSC prefetch and API call through `*.gifsy.in` passes the
  `gifsy-proxy` Worker. On the FREE plan (100k req/day) the cap returned **Error 1027 on every tenant** (2026-11-20,
  87 concurrent Bajaj reps ≈ 30k req/h). Now on **Workers Paid** (10M req/mo). Any change that adds per-screen fetches,
  polling or `<Link>` prefetch on long lists multiplies edge requests — count them.
- A new npm import missing from `package.json` passes gates but crashes at boot (prefer `node:` built-ins).
- **React #418 (hydration mismatch):** hooks whose value differs between server render and the browser
  (`useGifsySettings`, the header date hook, `useAssumedContext`, `useInstallPrompt`) must use `useSyncExternalStore`
  (fix `fix/hydration-418`, shipped in release/next). Gating a redirect on such a hook before it is ready bounces users (an assumed
  GIFSY_STAFF went to `/gifsy` on hard refresh) — wait for a ready flag.
- **Photo GPS:** two photos taken close together share ONE precise-GPS lookup; never reuse a reading older than
  `GEO_ACQUIRE_FRESHNESS_MS` (10 s on prod; 20 s from `fix/geo-freshness-20s`, §3 — FE-only, geo-fence tenants, where
  accuracy wins only among readings ≤ 10 s old and a 10–20 s old one is used only if nothing newer exists);
  PERMISSION_DENIED latches, TIMEOUT / POSITION_UNAVAILABLE are transient (`fix/gps-photo-overlap`, shipped in release/next).
  Exception since `89ce4fe0` (prod `fb14bdf5`): the visibility shutter waits up to 15 s (`GEO_ACQUIRE_PHOTO_MAX_MS`) on
  precise-GPS tenants and keeps a reading taken DURING its own wait even if older than the window; readings from before the wait
  are still rejected. Visibility submit only requires location on GPS fields VISIBLE for the outlet.
- **Camera blocked:** all six cameras share `lib/camera-guide.ts` + `CameraErrorPanel` / `CameraBlockedGuide`. The
  "Watch how" video is found by Help-guide TITLE (camera + allow/access; "iPhone" picks the iPhone guide) and needs a
  guide WITH a video — renaming those guides breaks it (`HELP-VIDEOS.md` §3).
- **Location required ≠ distance blocking.** `requireLocation` only requires a real fix (and records
  `LOCATION_FENCE_BLOCK` audit rows where a fence already blocks). The 200 m block is separate: KYC blocks only under
  `outletMasterGeo`; visibility only under `outletMasterGeo` or the tenant's own `visibilityConfig.geoFence.enabled` +
  radius. The flag lives in the console's **Behaviour flags** section, not "Feature Flags". Since
  `feat/require-location-default` shipped (release/next), an ABSENT key means ON (Deoleo included) — the switch is an
  emergency OFF.

**Visibility (since `release/2026-11-21`)**
- Capture is refused for outlets not KYC-approved / deactivated / Not Interested / Parked (`visibilityUniverseWhere`):
  outlet-status answers 200 `{inScope:false, canCapture:false, reason}`, submit answers 400. A re-KYC outlet (approved
  before, sent back e.g. for an address change) stays in scope — intended.
- The Operations fraud-flag list is Gifsy-only: client roles get counts (`flagDetailsAvailable:false`) and 403 on `/flags`.
- `terraform` config has drifted from live in places — plan first, never blind-apply.

**Tests**
- **CI-runner flakes:** GitHub runners are slower than the dev box. Rules: `findBy`/`await waitFor` for anything that
  appears after a request or an `await` (never a sync `getBy`); never pass a timeout BELOW the suite defaults (RTL 15 s,
  vitest test 30 s, jest 30 s — raise only); no wall-clock budgets (use fake timers); fake timers always restored; dates
  relative to now. Enforced by `platform/vitest.setup.ts` + `vitest.config.ts`, `api` jest `testTimeout`, and the
  `eslint-plugin-testing-library` rules in `platform/eslint.config.mjs` (sweep shipped in the 2026-11-16 release).
- Local gates run jest + vitest at **3 workers** (`GATES_WORKERS`, default 3; owner 2026-12-05). Uncapped vitest (~17 workers) + jest at 50% (9) made the 18-thread laptop unusable and caused load timeouts in heavy specs.
- A local **PostgreSQL 15** (Windows service `postgresql-x64-15`, port **55432**) exists on the dev machine **only for
  disposable test databases** (e.g. the WP7 reversal-engine concurrency suite via `WRE_PG_ADMIN_URL`). Prod and staging
  are Cloud SQL PostgreSQL 15 on `gifsy-db`; never point tests at them.
- Never hardcode a future date in a test; compute relative to `new Date()`.
- **Test clean-up (2026-12-05):** logic-only platform tests (no render/DOM/localStorage) start with
  `// @vitest-environment node` as the FIRST line — skips jsdom setup per file. `platform/vitest.setup.ts` guards its DOM
  patches (`hasDom`), so node-env files are safe; keep the pragma only if the file passes unchanged under node. The A-1
  quarantine (`describe.skip`/`it.skip` on mock-era specs) is cleared — no skipped specs remain; don't add new skips.
  Dead frontend modules + their tests were deleted (messaging lives in the backend `api/src/notifications/`). Debounce /
  loading-delay checks use fake timers, never real sleeps. `*.snap` is pinned `eol=lf` in `.gitattributes`.

## 9. Reference

**Session/auth model:** access token = httpOnly `token` cookie, 60-minute JWT that slides on activity; refresh =
httpOnly `refresh_token`, single-use rotating; the edge proxy injects the backend Bearer; refresh-on-401 single-flight.
Since `4a48dc0d` the refresh race is handled with a 6 s reuse grace + handback when the rotated tip was never used,
and a new `INTERNAL_PROXY_SECRET` (timing table in `P1-sessions-design.md`).
Rolling idle window 30 days per device (`SESSION_TTL_DAYS`, `api/src/auth/auth.constants.ts`); an operator's
assumed-tenant session slides on the same 30-day window (`ASSUMED_SESSION_TTL_HOURS` = 720). Detail: `P1-sessions-design.md`.

**Staging logins (`FIXED_OTP` 123456):** GIFSY admin `9830011252` (clientId `gifsy`); Deoleo admin `6289864191`; Deoleo
partner `7795096288`; sales `9900000041` (ISR) · `9900000002` (SO) · `9900000011` (XSR). API base
`https://gifsy-api-staging-4d4n5mc6yq-el.a.run.app` (POST `/v1/auth/send-otp` → `/v1/auth/verify-otp`; operator
cross-tenant = `/v1/auth/assume-tenant`). Staging hosts `uat-<slug>.gifsy.in`.

**Constraints:** see root `CLAUDE.md` (gates, platform-wide gate, guardrails). Memory (`~/.claude/projects/.../memory`)
holds per-topic history; this file wins on current state.
