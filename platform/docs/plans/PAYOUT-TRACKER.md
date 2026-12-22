# Payout tracker — daily client report + Mon–Sat email

**Status:** LIVE on prod since `44341503` (owner-deployed + verified 2026-11-27 22:45 IST; staging since 20:57 IST).
Recipients editor + Compute payment file (§9a) in prod since `c9967185`.
Bajaj prod `payoutTracker` setting written 2026-11-27 (358 recipients, 10:00 Mon–Sat); emails start once the Cloud
Scheduler job `payout-tracker-prod` exists. Current state lives in [`RESUME.md`](RESUME.md) §1. First user: **Bajaj**. Inert for every other tenant (no setting row ⇒ nothing runs).
Code: `api/src/reports/payout-tracker/` (each file's header comment is the detailed contract).

## 1. What it is

An outlet-level "where does each outlet stand on this month's payout" report in the client's own format (Bajaj's
**Book4** outlet sheets + **Book3** summary tables), e-mailed to the client's configured recipients every scheduled day
with the workbook attached and the full summary tables in the email body. The figures are **month-to-date and
provisional** — a preview, not a credit.

- Tenant-scoped feature on shared code. The shared pieces (owner-approved 2026-11-27): `Msg91Service.sendEmail`
  gained optional text / attachments / opt-in ambiguous-delivery detection (byte-identical for every existing caller),
  and one additive table `tenant_report_runs`.

## 2. Data sources

- **Points / payouts:** `PointsComputeService.previewCompute` — the same read-only preview the Compute page uses
  (monthly period, plus the FY quarter for the Ws consistency bonus). The tracker never re-implements the rules.
- **Refusals before any compute:** the tenant's points-engine **first live month** (`settings.pointsEngine.firstLiveMonth`)
  must be set, and the month must not be before it (imported months from the old system are never computed); the
  engine's own `importedMonths` flag is checked again. Prod and staging Bajaj: `firstLiveMonth = 2026-11`.
- **Outlets:** only outlets whose KYC is **currently** approved (latest submission via `resolveEffectiveKycStatus`);
  re-KYC / suspended / pending / never started drop out. Excluded counts by status go to the ops note; the About sheet
  says so.
- **"Sales up to":** `SalesDaySet.lastDay` (last invoice day in the applied DMS file); when the file was applied on the
  same IST day as its last invoice day, the day before (a same-day file is partial — the 27-Nov prod file had 4
  same-day invoice lines → "26 Nov 2026"). No day set → "data applied <date>".
- **Month:** the current IST month, or the previous month when the current one has no applied sales yet.
- **Visibility:** approved / attempted captures for the month (summary columns J–M).

## 3. Workbook and email

Sheets: **Summary · retail · Ws · Exceptions** (only when non-empty) **· About**. Codes (Customer Code, SAP Code, CODE)
are always text; every string passes the formula-injection guard.

- **retail** (RLP): Zone … Beat Name, Program, Sub-Program, Outlet Type, Sub Channel; Total / ADHO / Non ADHO / FB /
  Line target, achieved, %; Payout per Window, Potential Payout, Visibility Status, WORKING, Approved Visibility Payout,
  ECO, WOA; Performance / Visibility / Line / Total Payout; Reason; Gifsy Approval.
- **Ws** (wholesale): hierarchy, CODE, Customer / WH Name, Target, Ach, Ach %, Ach WOA, Total / FB1 / FB2 Cases, Base /
  FB1 / FB2 / Total Points, Reason, Consistency Bonus (<quarter>), Final Points, Gifsy Approval.
- **Summary** (also the email body): RLP lines by zone / SM HQ / ASM HQ — outlets, outlets over 100% (WOA), value
  target / achieved / %, visibility eligible / attempted / approved / %, lines over 100%, a score
  `0.3·WOA + 0.3·Ach% + 0.2·Vis approved% + 0.2·Lines%` and its rank; plus a "not billing" table (retail / Ws outlets
  with no sales this month and last month).
- **Summary tables + order (owner 2026-12-21, Bajaj mock "Summary RLP"; same numbering in Excel and email):**
  1 Zone Summary – RLP (RLP columns **+ Retail on ₹0 (this month) · Retail % · Last month ₹0 – Retail**, same
  definitions as the not-billing table) · 2 **Zone Summary – BSC** · 3 Zone Summary – Outlets Not yet Started Billing
  (kept) · 4 SM Summary – RLP · 5 **SM Summary – BSC** · 6 SM Summary – Outlets Not yet Started Billing · 7 Bottom 10
  ASM HQs. **BSC (wholesale) tables** — columns Zone / SM HQ · Outlet Count · Outlets > 100% (`Ach WOA` = 1, i.e. Ach ≥
  Target > 0) · WoA (÷ outlets) · Value Target · Value Ach (Σ Ws Target / Ach, ₹) · Ach % · **Score =
  `0.5·WoA + 0.5·Ach%`** (weights row 50% / 50% above WoA / Ach %) · Rank (same competition-rank rule) · WS on ₹0 ·
  WS % · Last month ₹0 – WS; Total row recomputed from sums. Approved WS outlets only. Row lists: Zone BSC = the same
  zones as the not-billing table (retail ∪ WS; a zone with no wholesalers shows 0 with blank ratios / score / rank);
  SM BSC = exactly the SM RLP list + order (vacant SMs included; an SM with no wholesalers = a 0-outlet line), then
  the wholesale-only SMs (South, "(no SM)") appended by zone, so no wholesaler counted in the Total is missing from
  the rows. Same section header colours, number formats and RAG / colour scales as the RLP tables (WS % lower-is-better,
  rounded up). Captions / About state the formula with no range ("Score = 50% WoA + 50% Ach %" — Ach % is uncapped, so
  a score can exceed 1). About sheet carries a BSC note. The month-end payment file (§9a) shares the Summary writer,
  so it shows the same 7 tables. Summary sheet: title row + label column frozen; prints A4 landscape, 1 page wide.
- **Email size — Gmail clips at 102 KB** (hides everything after the cut: last tables, footer). With the BSC tables
  the old per-cell inline CSS made Bajaj's email ~115 KB; the table markup is now compact (grid via `cellspacing="1"`
  on a border-coloured table, padding / nowrap / font at table level, per cell only `align` / `bgcolor` / a short
  `color`, `<b>` on Total rows) → ~48 KB at Bajaj's real row counts. A spec renders a Bajaj-scale summary and fails at
  ≥ 90 KB. The client **data notes box sits right after the intro** (above the tables) so it can never be clipped.
- Numbers use **Indian grouping** (1,23,456).
- An outlet that cannot be placed on either sheet is never dropped silently — it goes to **Exceptions**.
- **Errored outlets are held back:** a per-outlet rule/config problem (engine ERROR rows etc.) removes only those
  outlets; the client email carries a note with the count, ops get the per-outlet list. A tenant-wide problem still
  fails the whole run.
- **Client-facing name + wording (owner 2026-12-08 — the client's sales team was confused by "PROVISIONAL"):** the
  daily tracker is the **"RLP and BSC MTD Tracker"** and carries NO provisional / "figures will change" / "not a payment
  file" wording, open or closed month. Subject `RLP and BSC MTD Tracker – <Month YYYY>` (no client name, no sales date);
  intro "Please find below the RLP and BSC MTD tracker for <month> (sales up to <date>). …"; Excel Summary title
  `RLP and BSC MTD Tracker — <month>` (no red provisional line); About sheet has no Status row (keeps "Sales up to");
  attachment `<Client>-RLP-BSC-MTD-Tracker-<YYYY-MM>.xlsx`. The month-end **payment file** (§9a) is unchanged: title
  `<Client> — Payout Tracker — <month>`, About Status row ("FINAL — <month> is closed."), its own file name. Internal
  ops / alert emails ("Bajaj payout tracker NOT sent …") keep the internal name.
- **No daily data-notes heads-up email (owner 2026-12-14: "I do not want this email going forward"):** the internal
  "Payout tracker <client> <month>: N data note(s)" email is REMOVED from both the scheduled send and send-now. Notes
  remain visible: client-audience notes in the client email + workbook About sheet; ALL notes (client + ops) in the
  API log (`warn`), on the scheduler run outcome / send-now response (`notes`), and on the Compute page's payment-file
  pre-check ("Data notes", ops ones marked "(internal)"). No admin screen shows TenantReportRun history, so notes are
  not stored on the run row. The separate payment-file heads-up ("Payment file <client> <month>: N data note(s)",
  `payout-tracker.payment.ts`) is unchanged — pending a separate owner decision.

## 4. Schedule and recipients (config)

Per-tenant `ProgramSetting(clientId, 'payoutTracker')`:

```json
{ "enabled": true, "recipients": ["…"], "cc": ["…"], "sendTimeIst": "10:00", "days": [1,2,3,4,5,6], "sendOnHolidays": true }
```

- Absent / `enabled !== true` ⇒ off. An enabled row with a bad value is a FAILED run + ops alert (never ignored).
- Defaults: `sendTimeIst` `10:00`, `days` Mon–Sat (ISO 1–6), `sendOnHolidays` true. Due = today (IST) is a configured
  weekday AND now (IST) ≥ `sendTimeIst`.
- At most **1,000** distinct to + cc addresses.
- **Editing To / CC** (in prod since `c9967185`; owner 2026-12-02 "gifsy admin and client admin"): Gifsy console →
  client → "Daily payout-tracker email" (`GET/PUT /v1/gifsy/clients/:slug/payout-tracker[/recipients]`; PUT =
  GIFSY_ADMIN only, staff read-only with a tenant grant) and client admin **Settings** (`GET/PUT
  /v1/admin/payout-tracker[/recipients]`; CLIENT_ADMIN or an assumed Gifsy admin; tenant from the session). Only
  recipients + cc change; no row → 422 "not set up" (never creates one); every invalid entry listed (400);
  compare-and-set version → 409 with "Reload and re-apply my changes"; audited. Time, days and on/off stay with Gifsy.
  The generic settings PUT refuses the `payoutTracker` key.

## 5. Endpoints, env vars and secrets

| What | Value |
|---|---|
| Scheduler trigger | `POST /v1/internal/scheduled/payout-tracker`, header `x-reports-run-secret` = `REPORTS_RUN_SECRET` (prod) / `REPORTS_RUN_SECRET_STAGING` (staging). 200 when nothing failed in the call (incl. not-due / already-done); **500** when any tenant FAILED (ops alert already sent) |
| Manual send-now | `POST …/payout-tracker/send-now` `{clientId, month, recipients?}`, header `x-payout-tracker-send-secret` = `PAYOUT_TRACKER_SEND_SECRET`. **Deliberately NOT bound on staging or prod → 403.** Writes a `payout-tracker-manual` run row |
| `PAYOUT_TRACKER_EMAIL_LIVE` | `true` in prod `deploy.yml` → each enabled client's configured recipients. Unset on staging |
| `PAYOUT_TRACKER_EMAIL_TEST_RECIPIENT` | Staging only (`deploy-staging.yml`): ONE internal address (`nikunj.sadani@gifsy.in`); subject names the real recipients. Must be on an internal domain (`REPORTS_RECIPIENT_DOMAINS`) |
| Neither set | Nothing is sent; ops alerted once a day; the day is NOT claimed (it goes once fixed) |
| `PAYOUT_TRACKER_MAX_RECIPIENTS_PER_EMAIL` | Per-message cap, default **50**, allowed 1–500; an invalid value is an error, never a silent default |

## 6. Idempotency, retries, batching

- Table **`tenant_report_runs`** (migration `20261127100000_payout_tracker_report_runs`): unique
  `(clientId, reportKey, runDate)`; `reportKey` `payout-tracker` (scheduled), `payout-tracker-manual` (send-now),
  `payout-tracker-blocked` (once-a-day "could not even try" marker that does not claim the day). Status
  PENDING / SENT / FAILED / SKIPPED.
- The day is **claimed** by inserting a PENDING row before sending — a concurrent scheduler hit loses the claim, so the
  email can never go twice.
- A FAILED day is retried on the next scheduler hits, **max 3 attempts per day**, each failure alerts ops. A retry
  **keeps the month** of the first attempt. Never retried: anything where the email may already have gone (SMTP lost
  after DATA, recording SENT failed, stale PENDING > 30 min).
- **Batching:** to + cc above the cap go as consecutive copies of the same email (first message: configured To, then Cc
  fill; later messages: their chunk in To). Everyone stays visible in To/CC (owner decision). After each chunk the run
  row's `recipients` records `{delivered, uncertain}`, so a retry sends only the chunks not yet sent; an uncertain chunk
  is never retried (UNCERTAIN alert). SENT only when every chunk was accepted. Ops alerts carry exact counts.
- Test mode is ONE email to the test address (subject names the real recipient + message counts).

## 7. Staging vs prod

- **Staging never emails clients:** `PAYOUT_TRACKER_EMAIL_LIVE` unset → only the test recipient. Send-now 403.
- **Prod:** `PAYOUT_TRACKER_EMAIL_LIVE=true`; only clients with an enabled `payoutTracker` row are emailed — none
  configured ⇒ nothing sent. Send-now 403.

## 8. Runbook

**Staging test run** (owner's account — `gifsy-ops` cannot read secrets; use `gcloud.cmd` on the owner's PowerShell):

```bash
SECRET=$(gcloud secrets versions access latest --secret=REPORTS_RUN_SECRET_STAGING --project=gifsy-platform --account=<owner>)
curl -sS -X POST -H "x-reports-run-secret: $SECRET" -H "Content-Type: application/json" -d '{}' \
  https://gifsy-api-staging-4d4n5mc6yq-el.a.run.app/v1/internal/scheduled/payout-tracker
```

The reply lists one outcome per enabled tenant: `sent` / `failed` / `skipped` / `not-due` (before `sendTimeIst` or not
a configured weekday) / `already-done` (today's row already exists).

**Reset a staging day** (owner approval + backup print first — it is a DB write): delete that one
`tenant_report_runs` row (`reportKey = 'payout-tracker'`, the tenant's clientId, `runDate` = today IST) on
`gifsy_staging`, then re-run. Run it through the `gifsy-exports-staging` job with a per-execution override
(`--args="^@@@^-e@@@<script>"`; the job carries `DATABASE_URL_STAGING`); the script must guard
`current_database() = 'gifsy_staging'` and print the row before deleting. Do NOT use `gifsy-oneoff-staging` (§9).

**Prod enable (owner, in order, after the prod deploy of `44341503`):**
1. Confirm prod serves `44341503` (RESUME §7) and migration `20261127100000_payout_tracker_report_runs` applied.
2. Owner approves the prod `ProgramSetting` write `bajaj / payoutTracker`
   `{enabled: true, recipients: [358 addresses], sendTimeIst: "10:00", days: [1..6], sendOnHolidays: true}` — backup
   printed first, script guarded `current_database() = 'gifsy_prod'`.
3. Owner creates Cloud Scheduler job **`payout-tracker-prod`**: `*/15 9-21 * * 1-6`, time zone `Asia/Kolkata`, POST
   `…/v1/internal/scheduled/payout-tracker`, header `x-reports-run-secret` = `REPORTS_RUN_SECRET`,
   `--message-body="{}"` (no body ⇒ 411), attempt deadline 300 s, 0 retries. (`gifsy-ops` cannot create scheduler jobs.)
4. First automatic email target: **Sat 28 Nov 2026 10:00 IST**. Check the run row + ops inbox afterwards.

## 9. Owner decisions (2026-11-27)

10:00 IST Mon–Sat · `sendOnHolidays` true · 358 recipients, all in To/CC · KYC-approved outlets only (current status) ·
errored outlets held back with a client note · MTD provisional figures · Book4 sheets + Book3 summary, full tables in
the email body, Indian number grouping. **Not started:** coloured header sections + conditional formatting on summary
values (owner request, RESUME §4).

## 9a. The same workbook on the Compute page — the month's payment file (owner decision 2026-12-02)

For a tenant with a `payoutTracker` row (any value — pausing the email never changes the format), the Points-engine
Compute page's **"Download payout report (Bajaj format)"** builds THIS workbook for the month chosen on Compute
(`PayoutTrackerDataService.buildInputWithEngine` → `generateTrackerPack`, the email's own code — never re-implemented):
export kind `points-payout-tracker`, run in the Downloads worker, file `Bajaj payout report - Nov 2026.xlsx`. Same rows,
totals, Summary and About as the email for that month (only "Generated at" differs). It is the month's **PAYOUT
release** under the engine's strict pay-once rule (POINTS-COMPUTE-ENGINE-DESIGN.md §3f/§3g): the month must be CLOSED in
Sales Import, the run unfiltered, and after the first download the month is locked until a Gifsy admin voids it. The
standard engine layout stays available as **"Download working file (internal)"** (`points-payout-working`) — never a
payment record. Column meanings for a closed past month: see §3g of the engine design doc.

Round 3 (2026-12-02): the payment file is refused while any outlet is held back / on the Exceptions sheet (the Compute
page lists them first); its About sheet uses month-named wording + the real rule versions + a sales-team-as-of note
(`generateTrackerPack(…, { paymentFile })`); the daily email workbook is unchanged.

`c9967185` (in prod): an Exceptions-sheet outlet blocks the payment file **only if it could lose money** — a non-zero
engine award or an engine ERROR row. Zero earners (e.g. the 39 SSS_TOT "TOT" outlets no KPI covers) are listed in the
ops notes instead. First real use: Bajaj November 2026 payout file sent from prod (export
`cmx76lfsm009501s6pa78cpj1`, ₹12,27,788, 0 per-outlet mismatches).

## 10a. Negative points — returns exceeded sales (owner 2026-12-21; branch `feat/engine-negative-rate-points`, not deployed)

When the tenant turns on `pointsEngine.allowNegativeRatePoints` (POINTS-COMPUTE-ENGINE-DESIGN.md §3h), a BSC rate rule
can give NEGATIVE points. The tracker shows exactly the engine's figure per outlet:
- **Ws sheet:** Base / FB1 / FB2 / Consistency Bonus parts are laid out signed (an engine row with
  `returns === 'DEDUCTION'` — never matched on reason text); Total / Final Points are the signed sum and may be negative;
  the Reason column carries "Deduction — returns exceeded sales" (a negative bonus: "Consistency bonus −40: <reason>").
  Gifsy Approval stays 0 for an outlet whose Final Points ≤ 0. Summary sums are signed. ₹ payouts (retail sheet) never go
  negative. A held-at-0 row is an ordinary 0 with the engine reason "Held at 0 — returns exceeded sales" (every tenant).
- **Data note (client audience — About sheet + email "Data notes"), only when deduction rows reach the report**
  (audit fix 2026-12-21, plain wording, no internal jargon): "Some outlets show negative points because sales returns
  exceeded sales this month. These are shown as calculated; any deduction is applied separately by Gifsy. N outlet(s)
  net negative (−Y pts)" + " (M outlet(s) have a negative part)" when M > N. N / Y = outlets on the report whose Final
  Points < 0 and Σ of those; M = outlets with any deduction part. M > 0 but N = 0 → "No outlet is net negative (M
  outlet(s) have a negative part)." (owner to confirm that variant).
- **Payment file:** a NEGATIVE points award on an Exceptions-sheet outlet does NOT block the ₹ payment file (points are
  not paid by it); such an outlet is listed in its own ops note "N outlet(s) on the Exceptions sheet have a points
  deduction only (no ₹) … CODE (−20 pts; <reason>)", never as "earn nothing". Positive points, any ₹ payout or an engine
  ERROR still block.
  Pay-once paid pairs stay the retail ₹ payouts only; the file hash covers Ws Final Points, so it follows the signed value.
- **Excel:** negative money / points cells use an Indian-grouped negative format (`MONEY_NEG`: -5 · -1,234 · -1,23,456 ·
  -1,23,45,678) and a red font (applied only to cells < 0; others keep `MONEY`). ⚠️ Not yet opened in real Excel —
  check one file. The ₹ sales / target cells' negative grouping (pre-existing) is unchanged.
- The tracker's existing negative SALES display is unchanged. No deduction rows → nothing new (byte-identical).
- Owner to confirm: Gifsy Approval 0 for net-negative outlets; the "No outlet is net negative" note variant.

## 10. Known traps

- **Staging "already-done":** a run row from an earlier (old-code) run blocks today's send. 2026-11-27: the first test
  returned already-done; the owner approved clearing that one staging row (backup printed, 1 deleted) → re-run SENT on
  the new code.
- **Staging "sales up to" lags prod:** staging's latest Bajaj sales file (applied 25 Nov) only reaches 18 Nov, so the
  staging email says "sales up to 18 Nov" — expected; prod (27-Nov file) says "26 Nov".
- **`gifsy-oneoff-staging` is broken:** its pinned image was garbage-collected ("Image not found") and `gifsy-ops`
  cannot update job images (no Artifact Registry download permission). Use `gifsy-exports-staging` (current image) with
  the `--args` override above.
- The tracker refuses to run without `firstLiveMonth` — never "fix" that by computing an imported month.
- Cloud Run CPU is throttled when idle — the tracker only runs when Cloud Scheduler calls it.
