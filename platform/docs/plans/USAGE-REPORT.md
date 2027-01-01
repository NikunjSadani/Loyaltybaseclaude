# Usage Report — design note

**Status:** ✅ LIVE on prod `7ba69566` (2026-11-19 ~00:30 IST; migration `20261118190000_user_activity_usage` applied). Staging-verified 2026-11-18 (phone-app ISR 132 s, browser SO 66 s, background-only traffic added 0; Excel + About sheet). Duration / medium data count from the prod ship date.
**Scope:** ⚠️ PLATFORM-WIDE — owner-approved 2026-11-18, shipped in the 2026-11-19 prod release (all tenants incl. Deoleo).
**Next (`release/2026-11-21`, not on prod):** ASM / Zone / State / City columns in the Usage report and the App
installed-users export (owner-approved for all tenants); full gates green 2026-11-21; **staging-verified 2026-11-21**
(see "Area columns — staging check" below).

## What the owner asked for

"A user-based report… who is using the app or browser. The medium should also be captured and the duration should
also be captured. Don't need a 'still here' signal." Approved rules: duration = time from the first to the last real
action in a visit; a new visit after 30 minutes idle; it is a minimum ("at least X minutes"); counts from the day it
ships (no backfill).

## Tracking (API)

- **Where:** `JwtStrategy.validate` (every authenticated request) → `ActivityTrackingService.markActive(userId,
  clientId, {medium, device})` — fire-and-forget, returns synchronously, never throws, never awaited
  (`api/src/activity/activity-tracking.service.ts`).
- **Row shape:** the existing `user_activity_day` (one row per user per IST day) gains six additive columns
  (migration `20261118190000_user_activity_usage`): `visits`, `activeSeconds`, `appUsed`, `browserUsed`, `phoneUsed`,
  `computerUsed`. `firstSeenAt` / `lastSeenAt` already existed. `visits = 0` marks a day recorded before this shipped
  (it still counts as an active day; it has no duration or medium).
- **One atomic upsert** (`buildActivityUpsertSql`), so any number of Cloud Run instances stay correct — all maths
  happens inside the row-locked `ON CONFLICT … DO UPDATE` from the row's stored values:
  - gap = now − stored `lastSeenAt`; 0 < gap < 30 min → `activeSeconds += gap` (same visit);
  - gap ≥ 30 min → `visits += 1`, nothing added for the idle time; first write of a day → `visits = 1`;
  - gap ≤ 0 (a slower instance's older request landing late) → nothing added, `lastSeenAt` keeps the later time;
  - medium/device booleans are OR-ed; timestamps are sent as UTC text and cast, so the DB session time zone
    cannot shift them.
- **Throttle:** at most one write per user per 60 s per instance (in memory, reset at the IST day roll) — except a
  request bringing a medium/device not yet sent today writes at once (so the medium is never hidden by the
  throttle). Consequence: ~1-minute resolution — up to about a minute at the end of a visit can go uncounted, which
  is consistent with "at least". Visit boundaries are likewise accurate to about ±1 minute: the gap is measured from
  the last WRITTEN action (each write carries its real request time), so an idle gap of 29–30 minutes may be
  counted as a new visit (review M6 — documented, not modelled).
- **Hot-path guards (review A-M1):** at most 2 activity writes in flight per instance (the Prisma pool is ~10 per
  instance — activity must stay a small share) — beyond that a write is
  DROPPED (never queued; sampled warn log, at most once a minute). A failed write keeps the user's throttle entry
  and backs that user off for 5 minutes (no retry on the next request — a sick DB never gets one write per
  request); sampled warn log. `ActivityTrackingService.stats()` exposes in-flight / dropped / failed counts.
- **Only real actions count (review C1):** a request carrying `X-Background: 1` (strictly `1`) is authenticated as
  usual but `JwtStrategy` does NOT call `markActive` at all — no active day, no visit, no duration, no medium.
  Misuse can only hide the sender's own activity, never inflate anyone's. Sites: see "Background requests" below.
- **Midnight:** each IST day is its own row. A visit spanning midnight is split: day 1 keeps time up to its last
  action before midnight; day 2 starts a new visit at its first action after it (the minutes between those two
  actions are not counted). Nothing is "closed at 23:59:59" — that would invent time.

## Medium (platform → API)

- **App vs browser:** `platform/src/lib/client-medium.ts` patches `window.fetch` once, when
  `components/pwa/ClientMediumHeader.tsx` (mounted in the root layout) is first evaluated — before any page effect
  fires its first request. Every same-origin `/api/*` call gets `X-Client-Medium: app` (display-mode standalone, or
  iOS `navigator.standalone`; same detection as `InstallBeacon`, now shared) or `browser`. Third-party URLs are never
  tagged. The Next proxy (`src/proxy.ts`) copies all request headers (it strips only its own internal ones) onto the
  `/api → /v1` rewrite; the Cloudflare worker forwards all headers. Pinned by `__tests__/proxy.test.ts`.
- **API validation:** the header is untrusted — exactly `app` / `browser` (case/space-insensitive) count; anything
  else (missing, repeated, junk) is `unknown` and records nothing (`api/src/activity/client-medium.ts`).
- **Phone vs computer:** from the User-Agent. Phone = Android / iPhone / iPad / iPod / "Mobi" and other mobile
  markers (tablets count as phones); computer = Windows / Macintosh / X11 / Linux / ChromeOS; else unknown
  (server-to-server calls). Known limit: iPadOS Safari requests the desktop site, so an iPad reports "Macintosh" and
  counts as a computer.
- Server-side calls (e.g. the session refresh server action) carry no medium header → recorded as activity with no
  medium, same as before.
- The shared api client (`lib/api-client.ts`) also sends `X-Client-Medium` explicitly (review A-M3), so api-client
  calls are tagged even if some code captured a `fetch` reference before the global tagger was installed.

## Background (automatic) requests — tagged `X-Background: 1` (review C1)

Owner rule: only REAL actions count. Every automatic request is tagged (`backgroundInit()` for raw fetch,
`api.get(url, { background: true })` for the shared client); the API then skips activity tracking entirely.

| Site | What | Notes |
|---|---|---|
| `lib/notifications/use-notifications.ts` | bell unread-count (mount + every 60 s) | also PAUSES while the tab is hidden; one refresh on becoming visible |
| `components/exports/downloads-nav-badge.tsx` (`fetchExportList(…, { background })`) | Downloads badge count (mount / page change / event / 30 s poll) | all automatic |
| `components/exports/downloads-panel.tsx` | Downloads list auto-refresh timer + tab-return refresh | first load and the Refresh button stay real |
| `app/admin/sales-import/[id]/page.tsx` (`salesImportApi.get(id, { background })`) | import status polling (2 s / 5 s) | the first load is the person opening the page |
| `app/admin/whatsapp-broadcasts/[id]/page.tsx` | live funnel poll (5 s, `silent`) | |
| `app/gifsy/voucher-dispersal/[id]/page.tsx` (`vdApi.getCampaign/rows/process(…, { background })`) | campaign poll + processing nudge | `process` is single-flight: if a real Confirm started it, that real request is the one sent |
| `components/pwa/InstallBeacon.tsx` | installed-app beacon POST | |
| `components/pwa/PushSubscriptionManager.tsx` → `lib/pwa/push.ts` | automatic push re-sync on load / after the automatic permission prompt | the "Enable" tap stays real |

Checked and NOT tagged (they make no network request): the partner dashboard banner carousel (`setInterval` rotates
slides), QR-scanner frame loops (`bank-or-upi-section.tsx`, `SchemeFormRenderer.tsx` — camera frames decoded
locally), OTP / resend countdowns (`sales/kyc/new`, `sales/catalogue`, `SchemeFormRenderer.tsx`),
`lib/platform/tenant-routing-cache.ts` (server-side, no user token). `SessionExpiryGuard`'s silent refresh is a
server action, not an authenticated `/api` call. Any NEW poll/timer must use `backgroundInit()` /
`{ background: true }`.

## Report

- **Page:** `/admin/reports/usage` (listed on `/admin/reports`, Engagement). Page permission `reports:read`
  (inherits `/admin/reports`), same as the Session Report.
- **API:** `GET /v1/reports/usage?from&to&role&program&region&sort&includeInactive&page&pageSize[&format=xlsx]` —
  `@Roles('GIFSY_ADMIN','MIS_USER','CLIENT_ADMIN')` + `reports:read`, exactly the Session Report's gate.
  IST dates, inclusive, default last 30 days, max 366 days. `pageSize` ≤ 200 (page uses 50).
- **Scope:** the caller's JWT `clientId` (CLIENT_ADMIN / MIS → own tenant; Gifsy → the assumed tenant; un-assumed
  Gifsy → their home tenant), users = that tenant's non-deleted users, activity joined by `userId` — identical to the
  Session Report.
- **Builder:** `api/src/reports/usage/usage-report.ts` — 5 reads (users, outlets, sales assignments, ONE grouped SQL
  aggregate per user over the range, tracking start date). Shared by JSON and Excel so they never disagree.
- **Totals** (over the filtered population; the "no activity" toggle changes the list, never the totals): users
  active of in scope, average days active, total minutes (at least) and the average per user WITH TRACKED DAYS
  (users whose only days predate tracking are left out of that average — M1), installed-app vs browser users, phone
  vs computer users (a user can be in both). Totals are dimmed (`aria-busy`) while new filters load (M5).
- **Population (M4):** enabled accounts matching the filters, plus deactivated/suspended accounts that WERE active in
  the range. Deactivated/suspended accounts with no activity are left out and shown as one separate number
  ("N deactivated/suspended not counted").
- **Rows:** name, role, mobile, programme, region, days active, visits, minutes (at least), average minutes per
  *tracked* day (pre-ship days excluded), app days, browser days, phone / computer / both, first seen, last seen.
  Sort: minutes (default) / days / last seen / name. "Show users with no activity in this range" lists enabled
  accounts that did not use it. The table has a screen-reader caption.
- **Performance (M3 + final round):** each request builds the report once with 5 reads run SEQUENTIALLY (one pooled
  connection at a time, never 5 in parallel; the per-user aggregate first). The aggregate is ONE grouped SQL
  statement in its own transaction with `SET LOCAL statement_timeout = 20 s`. A statement timeout (57014) or Prisma
  P2028 (the transaction could not start — pool busy) → the same clear 503 "took too long… try again, or choose a
  shorter range". Paging re-runs the build (no cross-request cache) — fine at Bajaj scale (~9k users, one grouped
  aggregate); revisit only if it shows up as slow. The page debounces filter / date / page changes (400 ms; the first
  load is immediate) and ABORTS a superseded request (AbortController), so flicking through filters sends one request.
- **Missing migration (A-M2):** if the columns are not there, the report answers 503 "The usage report is not
  available yet: its database update has not been applied…" (Postgres 42703 / 42P01 mapped), never a bare 500.
- **Programme / region (what exists):** retailers — `Outlet.programName` / `Outlet.state` of outlets they own (incl.
  outlets of a group they head); sales staff — `SalesUser.region` when set (dormant today), else programme/state of
  outlets **directly** assigned to them; managers without direct assignments, admins, Gifsy staff and vendors have
  none, so a programme or region filter leaves them out. The page says so.
- **Excel:** export kind `usage-report` (light → streams) writes every filtered row, plus an "About" sheet with the
  duration note, the tracking start date, the programme/region rule, the background rule and the filters (M2); 0 rows → 404 "0 users matched
  these filters." (neutral note on the page); one `AuditLog` (EXPORT / USAGE_REPORT) before any byte, because mobile
  numbers leave the system — same pattern as the installed-users export.
- **Page note:** the duration rule, "at least", and "Tracking started on <date>" — the first IST day with tracked
  activity for this tenant (read from the data, so it is the real ship date per environment).
- **Area columns (owner 2026-11-20):** ASM (header = the tenant's own ASM level name) · Zone · State · City, right
  after Role — on the page, the Excel and the App-installed-users Excel. One shared resolver
  `api/src/reports/area/user-area.ts` (4 tenant-wide reads, never per row; on the usage report run under the same
  statement-timeout / friendly-503 guard and cached per tenant for 60 s). ASM = walk SalesUser.reportingTo to the ASM
  rung (an ASM = own name, even if deactivated; above ASM = "Above ASM level"; vacant ASM = "Vacant (code)", NOT the
  next active manager; none = "Not set"). Zone/State/City = the outlet master (the hierarchy upload carries no
  geography; SalesUser.zone/region are dormant): partners → primary own outlet + the ASM of each ACTIVE rep covering
  it (outlet / owner / parent-group assignment; a rep above ASM → "Above ASM level — Name (level)"); a group head with
  no own outlet → "Group — N outlets"; sales users → outlets covered by them and their active downline (SalesUser.zone
  wins). Inactive / vacant reps are ignored. Excel writes full lists; the page shows 5 + "+N more" (tooltip + click to
  expand). Admin/MIS/Gifsy → "Not in sales hierarchy". The Region column now also follows parent-group assignments.
- **Above-ASM counts (owner 2026-11-21, platform-wide approved):** rows ABOVE the ASM rung (same rank rule as the ASM
  column — the tenant's own level numbers, else the canonical code order) show City as "<N> cities" when they cover 2+
  cities (one city / "Not set" as-is) and State as "<N> states" only when > 5 states; Zone unchanged; everyone else
  unchanged. Applied in the resolver (`summariseAboveAsm`), so both Excels write the count; the page shows the count
  with the full list in the tooltip (`cityAll` / `stateAll` on the row). A 4th About / notes line explains it. Both
  Excels add an **"Areas (full)"** sheet (User · Mobile · Role · State · City full lists) for exactly the summarised
  rows (sheet omitted when there are none), so nothing is lost. A sales user with NO / an unranked hierarchy level
  counts as above ASM when the login role is SALES_HO or SALES_STATE_HEAD (a known level always wins).

**Area columns — staging check (2026-11-21, real logins):** ASM / Zone / State / City filled in both the App
installed-users export and the Usage report; admin rows read "Not in sales hierarchy"; users above ASM read "Above ASM
level". HO / State-head **City** cells listed hundreds of cities — owner decided 2026-11-21: "N cities" (see above).
Deoleo: both exports work with its level names XSR / RSM / ZNM / NSM. The Mobile column shows full numbers
(pre-existing behaviour, unchanged). Bajaj staging has no MIS_USER, so MIS checks used Deoleo's.

## Runbook — deploy / migration (review A-M2)

- **Order (confirmed):** `.github/workflows/deploy.yml` step "Run DB migrations (production)" and
  `deploy-staging.yml` step "Run DB migrations (staging)" run the migrate Cloud Run job (`prisma migrate deploy`,
  `--wait`) INSIDE the deploy-api job, BEFORE the new API revision is deployed; a failed migration fails the deploy, so
  new code never serves against the old schema. The OLD revision keeps serving safely against the migrated schema
  (additive columns with defaults; its Prisma upsert ignores them).
- **When:** low traffic. `ADD COLUMN … DEFAULT` is metadata-only but needs a brief ACCESS EXCLUSIVE lock on
  `user_activity_day` (written on every authenticated request); `lock_timeout = 5s` makes it fail fast instead of
  queueing requests behind it.
- **If it fails on `lock_timeout`** (the deploy stops at the migrate step; the old API keeps serving): Prisma
  records `20261118190000_user_activity_usage` as FAILED, so the next `migrate deploy` refuses to run until it is
  resolved. Back up, then (owner-approved, via the in-VPC migrate job)
  `npx prisma migrate resolve --rolled-back 20261118190000_user_activity_usage`, then re-run the deploy at low
  traffic. Safe: the SQL is idempotent (`ADD COLUMN IF NOT EXISTS`), so a partial earlier run is harmless.
  Always deploy this release at low traffic.
- **If the new API ever runs without the migration:** requests are unaffected; activity writes fail (backed off per
  user, sampled warn `activity write failed … column "visits" does not exist`) and the report shows the clear
  "not available yet" 503. Active-day stamps stop until the migration runs (a gap in the Session Report too), so
  treat that warn as urgent.

## Session Report

It still counts `user_activity_day` rows per month, and the throttled writer still creates exactly one row per user
per IST day. **One behaviour change:** background requests (`X-Background: 1`) no longer stamp activity, so a day on
which a user's only traffic was automatic (e.g. a tab left open with the bell polling, a push re-sync) is NO LONGER
an active day — Session Report active days now count real use only.

**App Installed + level-ID columns (⚠️ PLATFORM-WIDE, owner-approved 2026-11-24 for all clients incl. Deoleo; branch
`feat/session-report-ids`).** Screen and Excel columns are now: (Excel `S.No ·`) User/Name · Role · Mobile ·
**App Installed** · **`<level> ID` × ≤ 5** · Last Login · 13 month columns (the Excel keeps its existing
Name · Mobile · Role order, so the new columns sit after Role, right before Last Login).
- **App Installed** = "Yes — Android, iOS" / "Yes" / "No": the user is in the shared installed-user population
  (`loadTenantInstalledUsers`, `api/src/push/installed-users.ts` — the SAME population as App Adoption's "Installed to
  home screen" and the installed-users Excel); platforms worded/ordered by `platformLabels` (shared with the
  installed-users Excel). **Definition widened 2026-12-30 (⚠️ PLATFORM-WIDE, owner-approved; branch
  `fix/app-installed-signal`):** installed = a `pwa_install` row (`tenantInstallWhere`) **OR** ≥ 1 `user_activity_day`
  row with `appUsed = true` (`tenantAppActivityWhere`: activity clientId = tenant AND user.clientId = tenant AND user
  not deleted), each user once. Two tenant-wide reads (install rows + ONE `groupBy userId` min / max `activityDate`),
  never per user; activity only ADDS users with no beacon row. A user seen ONLY via activity has no recorded platform
  (activity rows store no UA) → plain **"Yes"** here, **"Not recorded"** on the App Adoption page's By-OS list and in
  the installed-users Excel's Platforms Installed column (one "device" each in the page's device count; First
  Installed / Last Seen = first / last IST DAY, date only) — never guessed as Android. The Session Report applies the
  same rule as the App Adoption page but lists no deactivated logins, so its "Yes" count can be lower. Why: the
  `InstallBeacon` wrote its once-per-session sessionStorage flag BEFORE the POST, so a user who opened the installed
  app on the login screen / with an expired cookie got a 401, and the flag survived login's full page reload — the
  install was never recorded (prod: 63 of 1,360 Bajaj app users had no `pwa_install` row). The beacon now marks sent
  only on `res.ok`, skips signed-out routes (`/auth/*`, public `/sc/*`), and retries on route change +
  `visibilitychange` as a safety net (one in flight at a time).
- **Level-ID columns** = exactly the App Adoption installed-users Excel's columns: `UserAreaResolver.resolveIds` /
  `idLevels` (reports/area/user-area.ts) — the tenant's levels ranked 1–5, headers = tenant level name + " ID" (Bajaj
  ISR · SO · ASM · SM · ZH; Deoleo XSR · SO · ASM · RSM · ZNM), headers de-duplicated by `installedUsersIdHeaders`
  (also against the Session Report's own headers + month labels). The resolver is read FRESH per request
  (`loadUserAreaResolver`, not the Usage page's 60 s cache, so it matches the installed-users Excel right after a
  hierarchy upload) — 4 tenant-wide reads, never per row.
- The Excel gains an **About** sheet: the App Installed note, the installed-users level-ID notes (same wording, via
  `levelIdAboutRows`), and the active-days note.
- JSON adds `idHeaders` (top level) and per row `appInstalled`, `appPlatforms`, `levelIds`. The page has no paging /
  sorting (it renders every row, as before); a caller with no tenant gets empty new columns and no extra reads.
- Tests: `api/src/reports/reports.service.spec.ts` (sessionReport → App Installed + level-ID columns),
  `platform/src/app/admin/reports/session/__tests__/session-page.test.tsx`; the installed-user definition also in
  `api/src/push/pwa-adoption.service.spec.ts`, `api/src/exports/kinds/batch2/app-installed-users.kind.spec.ts`
  (page count == file row count incl. activity-only users) and
  `platform/src/components/pwa/__tests__/install-beacon.test.tsx` (401 → retry after navigation).

**Outlet ID + Outlet Name columns (⚠️ PLATFORM-WIDE, owner-approved 2026-12-23 for all clients incl. Deoleo; branch
`feat/session-outlets`).** Both sit right after Mobile — Excel: S.No · Name · Mobile · **Outlet ID** · **Outlet Name** ·
Role · …; screen: User · Role · Mobile · **Outlet ID** · **Outlet Name** · App Installed · ….
- Which outlets = the User Accounts page's "Outlet ID +N more" rule (`admin-core/user-outlet-ids.helper.ts`): the
  login's OWN live non-parent partner's non-deleted outlets (primary first, then oldest, then id), then each login-less
  sibling partner of the same `groupId` whose phone ends with the login's last-10 digits (oldest partner first) with
  its ACTIVE outlets. Both screens go through one `assemble` function, so they never disagree; the users page's
  "+N" is now derived from the same list.
- Values = `Outlet.outletCode` and `Outlet.name`, joined with **"; "** (owner 2026-12-23 — not a comma, because outlet
  names can contain commas, e.g. "Shree Traders, Pune") in the SAME order in both columns (Nth ID = Nth name) — on
  screen, in the Excel and in the JSON strings (`SESSION_REPORT_OUTLET_SEPARATOR`). A ";" inside an outlet NAME is
  shown as "," (`sessionReportOutletNameEntry`, audit B F7) so the split always lines up. Blank (Excel) / "—"
  (screen) for staff, sales, admin and vendor logins, and for parent (group-owner) logins (parents are excluded
  from the read). The on-screen info note carries one line about these columns.
- ONE tenant-wide `channelPartner` read (`resolveTenantLoginOutletLists` — no per-row query, no 10k-id `IN` list);
  tenant re-checked in memory too. The About sheet gains an "Outlet ID / Outlet Name" note. JSON adds per row
  `outletIds` + `outletNames` (strings, '' when none).

**Deactivated logins hidden (⚠️ PLATFORM-WIDE, owner-approved 2026-12-24 for all clients incl. Deoleo; branch
`feat/session-hide-inactive`).** The Session Report no longer lists logins with `User.status = 'INACTIVE'` — on
screen, in the Excel and in the JSON (one `status: { not: 'INACTIVE' }` on the tenant user read in `sessionReport`;
`User.status` is a non-null enum, so no NULL rows are dropped). SUSPENDED and PENDING_VERIFICATION logins still show.
Their activity days are not read (that read is `userId IN <listed users>`); the tenant-wide install / level-ID /
outlet reads are unchanged and simply produce no row for them. Not silent: the
on-screen info note and the Excel's About sheet ("Logins listed") both say "Deactivated logins are not listed."
(`SESSION_REPORT_INACTIVE_NOTE`). The Usage Report and App Adoption reports are unchanged.

Also: the notification bell's unread count no longer polls while the tab is hidden; it refreshes once when the tab
becomes visible again (then every 60 s while visible).

## Tests

- `api/src/activity/client-medium.spec.ts` — header parsing, UA phone/computer, never throws.
- `api/src/activity/activity-tracking.service.spec.ts` — throttle, medium bypass, day roll, never blocks/throws; the
  real SQL on PGlite (real Postgres in a forked child, `api/test/pglite-harness.cjs` +
  `api/src/common/testing/pglite-testkit-spec.ts`): consecutive actions, 30-minute gap, midnight split, late older
  write, interleaved writers, insert race, legacy row, time-zone independence, migration idempotent.
- `api/src/auth/strategies/jwt.strategy.spec.ts` — request context passed; validate resolves when the write hangs or
  throws.
- `api/src/reports/usage/usage-report.spec.ts` — params, totals, filters, sorting, pagination, tenant isolation,
  inactive toggle, 9k-user scale, aggregate SQL on PGlite, service, Excel kind (audit before bytes, 404).
- `api/src/reports/reports.controller.spec.ts`, `api/src/exports/kinds/round-trip.spec.ts`.
- Platform: `lib/__tests__/client-medium.test.ts`, `__tests__/proxy.test.ts`,
  `app/admin/reports/__tests__/usage-report.test.tsx`, `lib/__tests__/route-permissions.test.ts`.

## Not verified yet

Runtime on staging (real login per role, an installed PWA on a phone vs a desktop browser, a tab left open with the
bell polling → no minutes added, Excel download incl. the About sheet) — to do when the release is on staging.
Added tests for the review round: `lib/__tests__/background-requests.test.ts` (bell header + hidden-tab pause, api
client headers, badge / push / sales-import / voucher-dispersal tags), `jwt.strategy.spec.ts` S5d (background → no
markActive), `client-medium.spec.ts` (strict `X-Background`), activity spec (backoff, in-flight cap),
`usage-report.spec.ts` (M1/M4 totals, statement timeout, 42703/57014 → 503, About sheet), page test (M5 dimming,
503 message, caption).
