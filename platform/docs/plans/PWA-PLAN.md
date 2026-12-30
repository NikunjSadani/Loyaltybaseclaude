# PWA Plan — installable sales + partner apps (per-tenant, with Web Push)

> **Scope (owner, 2026-06-27):** FULL PWA incl. Web Push, **per-tenant icon pipeline now**, for the
> `/sales/*` and `/partner/*` shells ONLY. `/admin/*` and `/gifsy/*` are desktop-operator tools — explicitly
> OUT of scope (no install/icons/push). Supersedes the deferred sketch in `POST-GO-LIVE-BACKLOG.md` §F.
>
> **Precondition MET:** UAT of the sales/partner screens is **done → screens are stable**, so the service
> worker (which must not run over churning UI) is now safe to build. Owner confirmed minor future tweaks are
> expected — handled by the SW update strategy below (content-hashed assets + versioned precache + update prompt).

## Notification reminder — Bajaj only (owner 2026-11-19) — ✅ LIVE on prod `1fa2305c`
A reminder after login / on app open for users who haven't allowed notifications, with **device-specific steps**
(wording = the Bajaj training deck). No WhatsApp. **TENANT-SCOPED** — gated on slug `bajaj` exactly like
`PushSubscriptionManager`; Deoleo + every other tenant keep the old one-line bar / generic sentence, unchanged.
- **Where:** `components/pwa/NotificationReminder.tsx` (modal: heading focused on open, Escape/× close,
  focus trapped + restored, polite live region), content from `lib/pwa/notification-guide.ts`, device from the
  location gate's `currentLocationPlatform()` (+ an iOS-version read for the 16.4 floor). Mounted only by
  `PushSubscriptionManager`'s Bajaj branch — it **replaces** the old bottom bar for Bajaj (never both).
- **States:** default → "Enable notifications" (requestPermission from the tap, subscribe on grant) · iPhone browser
  tab → "Add the app to your Home Screen first" steps, no Enable · iPhone Home Screen app → Enable · iOS < 16.4 → one
  line · denied → numbered Android / iPhone / desktop re-enable steps + "Done — check again" (re-reads
  `Notification.permission`, subscribes if now granted, says "Still blocked" otherwise) · no Push API → one line ·
  granted → nothing (silent re-sync as before).
- **When:** only after the session is CONFIRMED live (background-tagged `GET /api/auth/me`) — a page about to bounce
  to login never reminds, auto-asks or uses up the flag. Once per session (`sessionStorage['pwa-notif-reminder']` =
  the confirmed user id; a different user in the same tab sees it again). The flag is written ONLY after the reminder
  has been on screen ≥ 3 s, or on a dismiss / Enable / "check again" — never at render: on a brand-new session the
  service worker's first `clients.claim()` fired `controllerchange` ~1 s in and `ServiceWorkerRegister` reloaded the
  page, which used to burn the flag on exactly the first open (fix `fix/notif-reminder-sw-reload`, 2026-11-19). Since
  2026-11-21 that first-install claim no longer reloads (it doubled the first dashboard load); an UPDATE's claim, or a
  tap on the "New version — Refresh" banner, still reloads (incl. an update later in a rep's very first session). The
  dwell rule was chosen over "wait for a pending SW claim" because a pending first claim can't be detected reliably
  and the dwell rule also survives any other early reload; the cost is the reminder may flash ~1 s then re-appear
  after that reload. "Remind me later" / × / Escape = rest of the session (a backdrop tap does NOT dismiss); back on
  the next app open until allowed.
- **App name in the steps** comes from the install manifest (`pwaAppName()` → the manifest `name`/`short_name`):
  "Bajaj Consumer Care Ltd" on /partner, "Bajaj Consumer Care Ltd Sales" on /sales — what the phone lists. Never
  hard-coded.
- **Auto-ask at load:** kept on Android/desktop, raced with an 8 s timeout (Chrome's quiet chip / an ignored bubble
  never resolves) — on timeout the reminder shows, and a late Allow subscribes + closes it. Skipped on iPhone/iPad
  (iOS needs a tap → the Enable button). Enable trusts `Notification.permission` over the promise: 'denied' answer
  but permission still 'default' (Chrome embargo) → "Chrome is blocking the prompt for now…", not the Blocked steps.
- **Browsers:** Android steps per browser — Chrome (⋮ → Site settings), Samsung Internet (≡ → Settings → Sites and
  downloads / Site permissions), others generic ("your browser's site settings"). iPhone in Chrome: Share is in the
  address bar / ••• (iOS 16.4+), Safari as fallback. iPad Home Screen app with an unknown iOS version → neutral line.
- **No stacked modals:** `InstallPrompt` publishes its open state (`lib/pwa/install-dialog-state.ts`, no UI effect);
  the reminder waits while the install modal is up and opens after it closes. While open: body scroll locked, rest
  of the page `inert` + `aria-hidden`.
- **3-day snooze:** NOT used for Bajaj (neither read nor written) — it would hide the reminder for 3 days, which
  conflicts with "every app open". Non-Bajaj keeps it.
- **Profile → Notifications** (`PwaAppSettings`): for Bajaj, "blocked" shows the same device steps + "Done — check
  again" instead of the generic sentence; if permission is granted but the subscription fails it shows "Off" + an
  honest note (never "On").
- **Not yet done:** real-device runtime check on Bajaj staging (Android Chrome + Samsung Internet + iPhone Safari tab
  + iPhone Home Screen app).

## Status — PWA ROUND COMPLETE + DEVICE-VERIFIED ON STAGING (2026-06-29)
**2026-06-29:** the PWA round is **DONE on staging** (gate-green api jest 1246 / FE vitest 1694 / tsc 0; audited where security-relevant; runtime-verified incl. a real push delivered to the owner's Android):
1. **Sales push notifications** (`f11d5d1`, audit SHIP) — global `SalesNotificationsService` enqueues PUSH to the sales team on 4 POST-COMMIT, fire-and-forget, tenant-scoped triggers: new KYC assigned → assigned rep (aggregated per-rep across bulk upload + on reassign) + routed approver up-chain; KYC rejected/RE_UPLOAD → responsible rep (via active SalesUserAssignment); targets uploaded → assigned XSR + first active manager (SO) per outlet, de-duped. Owner: KYC=rep+approver, targets=XSR+SO.
2. **Reliable delivery via Cloud Scheduler** (`f11d5d1`) — Cloud Run CPU-throttles between requests so the `@Interval(30s)` worker idles; added `@Public POST /v1/push/drain` (FAIL-CLOSED, `PUSH_DRAIN_SECRET` header, constant-time compare) pinged every 60s by Cloud Scheduler job `push-drain-staging` (secret `PUSH_DRAIN_SECRET_STAGING` in Secret Manager → gifsy-api-sa, wired into `deploy-staging.yml`). Runtime-verified end-to-end.
3. **PWA adoption tracking** (`c6dd001` BE + `cf14992` FE) — new `pwa_install` table (additive migration `20260629120000_add_pwa_install`); `POST /v1/push/installed` beacon (fires when standalone; platform Android/iOS/Desktop) + tenant-scoped `GET /v1/push/adoption`; new admin **App Adoption** page (`/admin/app-adoption`, nav-visible to CLIENT_ADMIN + GIFSY_ADMIN).
   - **2026-12-30 — "installed" definition widened + beacon retry** (⚠️ PLATFORM-WIDE, owner-approved; branch `fix/app-installed-signal`). The ONE definition now lives in `api/src/push/installed-users.ts` (`loadTenantInstalledUsers`) and is used by the App Adoption page, the installed-users Excel and the Session Report's App Installed column: installed = a `pwa_install` row (`tenantInstallWhere`) **OR** ≥ 1 `user_activity_day` row with `appUsed = true` (`tenantAppActivityWhere`: activity clientId = tenant, user.clientId = tenant, user not deleted), each user once; two tenant-wide reads (install rows + one `groupBy userId`). Activity rows only ADD users with no beacon row (a beacon user keeps its exact `installedAt` / `lastSeenAt`); activity-only users have no recorded platform → "Not recorded" (page By-OS bucket + Excel Platforms Installed; one device each) / plain "Yes" (Session Report) — never guessed — and their Excel First Installed / Last Seen are the first / last IST DAY seen using the installed app (`min/max activityDate`, date-only cells; `firstSeenAt`/`lastSeenAt` are whole-day times in any medium, so not used). `InstallBeacon` now marks the session sent only after `res.ok`, skips signed-out routes (`/auth`, `/auth/*`, the public scratch microsite `/sc`, `/sc/*`), and — as a safety net — retries on client-side route change + `visibilitychange` (one in flight). Cause: the old beacon wrote its once-per-session sessionStorage flag BEFORE the POST; opening the installed app on the login screen fired it there, got a 401, and the flag survived the FULL page reload that login does (`auth/login/page.tsx` `window.location.href`), so it never retried (prod: 63 of 1,360 Bajaj app users had no `pwa_install` row). Known limits: (L2) activity is stamped with the JWT's active clientId, so a Gifsy operator's un-assumed app use counts them as installed in their home tenant only; (L6) the activity aggregate filters on `clientId + appUsed` without a dedicated index (`@@index([clientId, activityDate])` is used). The Session Report applies the same rule but lists no deactivated logins. Where the bullets below say "≥1 `pwa_install`" / "`tenantInstallWhere`", read this union.
   - **2026-11-16 — "Download installed users (Excel)"** (branch `feat/app-adoption-export`, owner-requested): `GET /v1/push/adoption/installed-users` (same roles + same JWT-clientId tenant scope as `GET adoption`; optional `?roleGroup=sales|partner|admin` + `?since=YYYY-MM-DD` IST first-install) = export kind `app-installed-users` (always light → streamed instantly). One row per user with ≥1 `pwa_install`, newest first install first: Name · Phone (last 10 digits, text) · Role (the tenant's own `SalesHierarchyLevel.name` → Bajaj rung label → role; partner outlet-type display e.g. Retailer) · Role Group · Zone · State · City (area columns, 2026-11-20 — `reports/area/user-area.ts`) · Employee ID (`SalesUser.employeeCode`; blank for anyone without a sales employee record, as Outlet Code is blank for sales users — added 2026-11-21, owner-approved all tenants, branch `feat/adoption-employee-id`) · **<level> ID × up to 5** (2026-11-23, owner-approved PLATFORM-WIDE incl. Deoleo, branch `feat/tvs-report-columns`: the tenant's levels ranked 1..5 by `level`, lowest first, header = the tenant's own `SalesHierarchyLevel.name` + " ID" — Bajaj ISR ID · SO ID · ASM ID · SM ID · ZH ID; Deoleo prod XSR ID · SO ID · ASM ID · RSM ID · ZNM ID; a clash with a fixed header gets the level code appended. Employee codes only, no names / phones. Sales user: own code at own level + every manager above via reportingTo, blank below, "Vacant (code)" for a vacant/inactive manager, "Not set" for an unfilled level above, all blank above rank 5 / no level. Retailer / wholesaler: ONE chain per ACTIVE rep covering the primary outlet (outlet / owner / parent group), identical chains de-duplicated and ordered by their codes from the lowest level up; every column lists the chains in the SAME order joined " | " (the n-th value in each column = the same rep; "Not set" holds a rep's slot below its level); a covering rep with no level / above rank 5 → an all-"Not set" chain; "Not set" in all when no active rep; group head with no own outlet → blank. "Vacant (code)" covers vacant, inactive or removed managers. The About sheet uses this file's own area wording (three area columns). Admin / Gifsy / vendor → blank. Same tenant-wide loads as the area columns — `UserAreaResolver.resolveIds`; About sheet explains blanks per row type. **The ASM (name) column was REMOVED 2026-11-23.**) · Outlet Code · Outlet Name · Platforms Installed · First Installed (IST) · Last Seen (IST) · Notifications Enabled (has a `push_subscription`) · User Status. **Population = `tenantInstallWhere` (push/pwa-adoption.service.ts), shared with the page's "Installed to home screen" count** so page number = unfiltered file row count: the user must belong to the tenant (Gifsy operators' assumed-in installs excluded) and not be soft-deleted (removed users' phones never circulate; inactive/suspended kept). xlsx-safe (shared stream writer); all rows are built in memory, then ONE `AuditLog` EXPORT/`APP_ADOPTION` row (actor, tenant, exact rowCount, filters) is written **before any byte of the file** — a failed audit write = JSON 500, no file. 0 matches → 404 "0 users matched these filters." (no file, no audit; the page shows it as a neutral note). The light-export stream now answers a pre-first-byte failure with a JSON `{success:false,error}` envelope (HttpException → its own status/message; other → 500) instead of a text body under xlsx headers. Button + role/since filters on the App Adoption page; panel disabled with a reason when installed users = 0.
4. **Real Deoleo icon** (`a468b93`) — owner's white wordmark composited on the #16a34a brand-green tile via `scripts/generate-pwa-icons.ts` (source `public/logos/deoleo.png` gitignored; only generated `/icons/deoleo/*` committed). Replaces the "D" monogram.
5. **Install-prompt snooze + Profile entry point** (`449d510`) — install/notification banners snooze **3 days** instead of permanent dismissal (shared `lib/pwa/install-prompt-store.ts`); new `PwaAppSettings` card in partner+sales Profile (Install / iOS instructions + Notifications enable/turn-off/"blocked → re-enable in browser settings"). After a browser hard-block we can never re-prompt programmatically — only the settings path recovers.

**PROD activation remains CUTOVER-COUPLED** — replicate the staging wiring (FE flags, api env/secrets, scheduler job, migration) on prod at/after cutover; exact steps in [`runbooks/CUTOVER-RUNBOOK.md`](runbooks/CUTOVER-RUNBOOK.md) § "PWA / Notifications — prod activation".

## Status — STAGING ACTIVATION DETAIL (2026-06-29) · device-test RESOLVED, icon swapped
**2026-06-29:** push FE-subscribe (E) built (`c1b70dd`) + the **whole PWA activated on `gifsy_staging` only** (`d6f91de`→`ce95a83`):
VAPID keypair → `VAPID_{PUBLIC,PRIVATE}_KEY_STAGING` secrets + `PUSH_WORKER_ENABLED=true` + `VAPID_SUBJECT`; `build:sw` emits `/sw.js`
via **esbuild** (devDep); the 3 `NEXT_PUBLIC_PWA_*` flags = `true` in the **staging FE build only** (prod `deploy.yml` untouched = OFF).
Runtime-verified on the live Deoleo edge: `/sw.js` 200 (push+notificationclick), vapid-public-key served, manifests 200, push-worker
dispatched a real test push. Two bugs caught+fixed at runtime: `/sw.js` 307'd by the auth middleware (added `sw.js|offline.html` to the
`proxy.ts` matcher); manifest `start_url=/{portal}` 404'd (set to `/{portal}/dashboard`). **✅ RESOLVED (see the COMPLETE block above):**
device-verified on the owner's **Android** (scheduler-driven push delivered, queue SENT); the PWA icon was swapped to the real Deoleo
art (`a468b93`). **PROD activation = cutover-coupled:** replicate the staging wiring on `deploy.yml` at/after cutover.

## Status — Wave 1 DONE (2026-06-27, `185c548`, gate-green + audited + runtime-verified + pushed)
Built + integrated + pushed to `develop` (ships DISABLED): **F1** installable shell (per-tenant
manifests + iOS meta) · **F2** sharp icon pipeline (monogram placeholders for deoleo/clientb/gifsy)
· **F3** Serwist SW (flag-OFF) · **F4** install UX (`InstallPrompt`: Android `beforeinstallprompt`
+ iOS A2HS banner, `NEXT_PUBLIC_PWA_INSTALL_ENABLED` default OFF; `1b8d349`) · **F5 backend**
(PushSubscription + endpoints + sender + drain worker OFF + 3 triggers). Gate: api jest **1191**
(+5 push) · nest 0 · FE vitest **1628** (+4 install) · tsc 0.
Three load-bearing learnings baked in:
1. **Manifest = Route Handler, NOT the metadata-file convention.** `app/sales/manifest.ts` (nested
   `manifest` metadata file) **404s** — that convention is root-only. Use
   `app/<scope>/manifest.webmanifest/route.ts` returning `application/manifest+json`. (Caught at
   runtime; tsc/build would not have.)
2. **🔴 SW cache must be COOKIE-aware, not just header-aware.** The app authenticates server
   navigations via the `token` COOKIE, not an `Authorization` header — so SW rules keyed on
   `/api/*` + the auth header DON'T catch RSC/HTML/`/_next/data`. A naive `defaultCache` would
   NetworkFirst-cache those tenant-rendered responses → cross-tenant leak on shared devices.
   Fix (post-audit): ALL server-rendered responses are **NetworkOnly**; cache only content-hashed
   static + public icons. Re-verify this before EVER flipping the SW flag on.
3. **Next 16 builds with Turbopack by default; Serwist's webpack plugin is ignored.** To ship the SW
   post-cutover, emit `/sw.js` with a **standalone esbuild bundle** (proven in the dry-run below —
   `npx esbuild src/app/sw.ts --bundle --format=iife --minify --outfile=public/sw.js`, ~100ms), then
   set `NEXT_PUBLIC_PWA_SW_ENABLED=true`. esbuild sidesteps both the Turbopack/webpack split and a
   pre-existing `next build --webpack` blocker. (Our SW caches nothing it shouldn't, so it doesn't
   need Serwist's injected precache manifest — only `/offline.html` is precached, via the explicit
   `fallbacks` entry, regardless of build path.) The `withSerwist`/`PWA_SW_BUILD` path in
   `next.config.ts` is left as an inert fallback. **`next build --webpack` is currently BLOCKED** by
   an unrelated Next strict-page-export violation (`src/app/sales/kyc/[id]/page.tsx` exports a
   `RejectionModal` component) — Turbopack (staging/prod) ignores it, so it doesn't affect deploys;
   it would only bite the unused webpack path. Tracked as a hygiene fix.

## Local Web Push dry-run — 2026-06-27 (pre-cutover de-risk; `186` ⇒ next commit)
Owner asked for a local end-to-end push dry-run before committing to the cutover activation. Results:
- **✅ Backend send path proven** via `api/scripts/push-dryrun.mjs` (real `web-push` lib → a local
  HTTPS mock endpoint): the request on the wire is a valid **VAPID-signed** (JWT `aud`=endpoint,
  `k`=our public key, unexpired), **AES128GCM-encrypted** Web Push POST with a TTL header; a **410
  Gone surfaces as `statusCode 410`**, driving `PushSenderService`'s dead-subscription prune. So
  VAPID signing + ECE encryption + transport + 410 handling all work with the real library.
- **🔴→✅ Found + fixed an SW gap:** `sw.ts` had **no `push` handler** — a delivered push would reach
  the SW and display NOTHING (Stream C built the SW for caching only). Added `push`
  (→ `showNotification` from the `{title,body,url}` payload) + `notificationclick` (focus existing
  client on the URL, else open it) handlers. tsc-clean; present in the esbuild bundle.
- **✅ SW artifact builds** standalone via esbuild (139kb, contains both handlers).
- **Only remaining unproven link** = vendor relay (FCM/Mozilla) → real-device notification display +
  `pushManager.subscribe()` from a live browser. That's standard web-push behaviour (not our code)
  and is the cutover smoke (install on a real Android/iOS device, send, observe). Push-FE subscribe
  (E) is still to build, as part of the cutover activation bundle.

Per-tenant manifests **runtime-verified on the live Deoleo staging edge** (`uat.deoleoloyalty.gifsy.in`:
/sales + /partner manifests 200 with real Deoleo branding + correct scopes; icons 200). **F4 install
UX DONE** (`1b8d349`). **Push FE subscribe (E) DONE (2026-06-29)** — `lib/pwa/push.ts`
(`subscribeToPush`/`unsubscribeFromPush`/`getVapidPublicKey`/`urlBase64ToUint8Array`) + gated
`PushSubscriptionManager` (permission only on a user gesture; granted→idempotent re-sync), mounted in the
root layout; `logout()` best-effort unsubscribes (raced against a 1.5s timeout) so the next user on a shared
device can't inherit the subscription. Independent audit caught + fixed a HIGH (unsubscribe must use
`getRegistration()`, NOT `serviceWorker.ready` which never resolves with no SW → would hang logout); re-audit
SHIP; gate FE vitest 1664 / tsc 0. Remaining (cutover-coupled): apply `push_subscription` migration (auto at
cutover) + generate VAPID keypair + `PUSH_WORKER_ENABLED=true` + flip the FE flags → live push send/receive
runtime-verify (on STAGING first — real-device install + push, then replicate on prod). The SW ships by emitting
`/sw.js` via esbuild (see learning #3) AND `NEXT_PUBLIC_PWA_SW_ENABLED=true`. **Four** runtime enable-flags, all
default OFF: `NEXT_PUBLIC_PWA_SW_ENABLED` (SW register), `PWA_SW_BUILD` (emit /sw.js),
`NEXT_PUBLIC_PWA_INSTALL_ENABLED` (install prompt), `NEXT_PUBLIC_PWA_PUSH_ENABLED` (push opt-in) — plus the
backend `PUSH_WORKER_ENABLED`.

## Grounding (verified infra — see file:line)
- **Tenant resolution:** `platform/src/proxy.ts:40-81` resolves slug from `x-forwarded-host` (Cloudflare Worker)
  and injects `x-tenant-slug` / `x-tenant-color` / `x-tenant-name`. Registry: `lib/platform/client-registry.ts`
  (`CLIENT_REGISTRY`, per-tenant `branding{displayName, primaryColor, logoUrl, faviconUrl, productBrands}`).
- **Meta/theme today:** root `app/layout.tsx` has `generateMetadata()` + static `viewport` + a dynamic
  `theme-color` meta + per-tenant CSS vars (`buildCssVariables` → `--brand-primary`). **No PWA artifact exists.**
- **Layouts:** `/sales` and `/partner` layouts are **client** components (can't export `metadata`). Root layout
  is a server component → the manifest `<link>` + iOS meta go there, gated to /sales+/partner by pathname.
- **Static assets:** proxy excludes `logos/ favicons/ icons/ images/` → served directly; manifest **route
  handlers** (`app/sales/manifest.ts`) are proven-feasible in Next 16.
- **Push integration point:** backend `api/src/notifications/notifications.service.ts` `enqueue()` →
  `NotificationQueue` (channel enum already includes `PUSH`). Delivery worker is unbuilt (P7). Per-tenant
  template IDs exist for `kycApproved` / `payoutGenerated` etc. FE has a toast provider + a (currently mock)
  partner notification panel.

## Hard dependencies (need from owner)
1. **Source logos** — ✅ **Deoleo provided** (white 512² PNG → real icons, `a468b93`). Gifsy + clientb still use the
   **monogram placeholder** (initials on `primaryColor`); drop their art at `public/logos/<slug>.png` + re-run the pipeline.
2. **VAPID key scope** — single **platform-wide** VAPID keypair (recommended; per-tenant branding lives in the
   payload, not the key) vs per-tenant keypairs. Drives push subscription + sender design.
3. **Push trigger events + copy** — default set: **points earned · redemption confirmed · KYC approved**
   (optionally payout generated, scheme published). Confirm the set + the message text per event.

## Phases (dependency-ordered)

### F1 — Installable shell  ·  SAFE NOW  ·  ~1–2 days
- Dynamic per-tenant manifest routes `app/sales/manifest.ts` + `app/partner/manifest.ts` (read `x-tenant-slug`
  → name/short_name/`theme_color=primaryColor`/`display:standalone`/scope=`/sales`|`/partner`/icons).
- Root layout: inject `<link rel="manifest">` + iOS meta (`apple-mobile-web-app-*`, `apple-touch-icon`,
  status-bar, safe-area `viewport-fit=cover`) **only** for /sales + /partner (proxy injects `x-pathname`).
- Result: "Add to Home Screen" works on Android + iOS. No service worker yet.

### F2 — Per-tenant icon/splash pipeline  ·  SAFE NOW  ·  ~2–4 days
- Build script (sharp) generates per tenant from the source logo: `icon-192/512/maskable`, `apple-touch-icon-180`,
  iOS splash set, `favicon` → `public/icons/<slug>/`. Run at build + on tenant onboarding (hook the
  `createClient` chokepoint that already provisions outlet-type configs).
- Placeholder monogram generator for tenants without a logo yet.

### F3 — Service worker  ·  BUILD NOW, SHIP DISABLED → activate post-cutover  ·  ~3–5 days
- **Serwist** (next-pwa successor). Strategy: **network-first for navigations/HTML**, **NEVER cache `/api/*`**
  (authed/tenant data = security hazard), versioned precache of the static shell (Next content-hashes assets →
  auto-invalidation), offline fallback page. `skipWaiting` + **"new version available — refresh" prompt** so a
  user is at most one load behind, never stuck.
- Scoped to `/sales` + `/partner`. Registered behind a **runtime enable flag (default OFF)** so it cannot affect
  UAT; flip ON after the develop→main cutover.

### F4 — Install UX  ·  with F3  ·  ~1–2 days
- Android: capture `beforeinstallprompt` → custom "Install app" affordance. iOS: instructional
  "Add to Home Screen" banner (no install API on iOS). Dismiss-state persisted.

### F5 — Web Push  ·  backend + migration (joins cutover batch)  ·  ~1–2 weeks
- New Prisma model `PushSubscription { id, userId, clientId, endpoint, p256dh, auth, userAgent, createdAt }`
  (tenant-scoped) → **migration** (lands with the cutover migration set).
- FE: after install, request notification permission (post-install, not on first load), subscribe, POST the
  subscription; unsubscribe on logout.
- Backend: a Web Push sender consuming `NotificationQueue` rows with `channel:'PUSH'` (VAPID-signed); wire
  triggers at the real event points — wallet credit (points earned), redemption confirm, KYC approve.
- iOS caveat: push works only on **16.4+** AND only for a home-screen-installed PWA (degrade gracefully).

## Sequencing & gating
- **Now (UAT-safe, no cutover dependency):** F1 → F2 → F3(disabled) → F4.
- **Cutover-coupled:** F5's migration joins the develop→main migration batch; the SW enable-flag flips ON
  after cutover once mobile flows are confirmed stable on prod.
- Each phase: build (delegate) → independent audit → full gate (api jest · nest · FE vitest · tsc) →
  runtime-verify (install on a real Android + iOS device / emulator; Lighthouse PWA audit) → push.

## Security notes (load-bearing)
- The SW must **never** cache any authed or tenant-scoped response — multi-tenant + JWT means a cached
  response could leak across tenants/sessions. Network-first for navigations, no-store for `/api/*`.
- Push subscriptions are **tenant + user scoped**; a tenant's sender can only target its own subscriptions.
- Manifest `scope` confined to `/sales`|`/partner` so the installed app can't navigate into admin/gifsy.

## Execution & orchestration (what runs simultaneously)

Five streams; dependency shape:
```
            ┌─ A: FE shell (F1 manifest + iOS meta) ─────────→ F4 install UX
start ──────┤
 (parallel) ├─ B: icon/splash pipeline (F2) ──────────────┐
            ├─ C: service worker (F3, flag-OFF) ───────────┤ (I integrate → root layout)
            └─ D: PUSH BACKEND (F5 model+migration+sender+   │
                  triggers) ─────────────────────────────────┴─→ E: push FE (subscribe)
```

**Wave 1 — 4 streams in parallel (one sub-agent each, no cross-block):**
- **A** (FE): F1 manifest routes + iOS meta — new files; I wire root layout.
- **B** (build): F2 sharp pipeline + onboarding hook + monogram placeholder — new script + `public/icons/<slug>/`.
- **C** (FE): F3 Serwist SW (network-first nav · never-cache `/api` · update prompt) registered behind an **OFF flag** — new SW files; I wire root layout.
- **D** (backend): F5 backend — `PushSubscription` model + migration, VAPID config, `web-push` sender on
  `NotificationQueue`, triggers at wallet-credit / redeem / KYC-approve.

**Contracts fixed up front (so parallel streams don't block):**
1. Icon paths `public/icons/<slug>/icon-{192,512,maskable,180}.png` — A's manifest ⟂ B's pipeline.
2. **Root `app/layout.tsx` + `proxy.ts` integration is the orchestrator's** — A and C deliver components/
   snippets, I merge (the only shared FE file). Avoids parallel-edit conflict.
3. `POST /v1/push/subscribe` request/response shape — D builds endpoint, E builds client, in parallel.

**Wave 2 — after Wave 1 integrated + gated:** A→F4 install UX (needs live manifest) + E push-FE (needs shell +
D's endpoint), two parallel agents.

**Per-wave cadence:** integrate shared files → full gate (api jest · nest · FE vitest · tsc) → INDEPENDENT
adversarial audit (focus: SW never caches authed/tenant data; push sender tenant-scoped) → runtime-verify
(install on real Android + iOS · Lighthouse PWA audit · live push send/receive) → push.

**Cutover-coupled:** D's migration ships with the develop→main migration batch; C's SW enable-flag flips ON
**after** cutover once prod mobile flows are confirmed stable.

**VAPID decision rationale (logged):** key scope is an architecture/ops choice, NOT a perf/benchmark one —
message encryption is per-subscription (RFC 8291) regardless of VAPID scope (RFC 8292); tenant isolation is
enforced by the scoped subscription query, not the key. Recommend **single platform-wide VAPID keypair**
(simpler rotation; per-tenant keys force full re-subscribe on rotation, for no payload-security gain). The real
scale concern is send fan-out (worker concurrency, batching, 410-pruning), handled in F5 independent of keys.

## Status bar & safe area — iOS vs Android (2026-07-03)

**The installed-PWA top-bar behavior differs by OS, and only iOS needs per-header handling.**

**Config in play:**
- `viewport-fit=cover` (`src/app/layout.tsx`) — content extends into the notch/safe areas.
- `apple-mobile-web-app-status-bar-style: black-translucent` (`src/components/pwa/PwaHead.tsx`) — **iOS only.**
- Manifest `display: 'standalone'` + `theme_color = branding.primaryColor` (`src/lib/pwa/manifest.ts`).

**iOS (installed PWA) — the app must reserve the inset.** `black-translucent` makes the iOS status bar
(clock/wifi/battery, rendered in **white**) overlay the web content, which starts at y=0. Any sticky top header
therefore MUST pad its top by `env(safe-area-inset-top)` or it collides with the status bar (the original bug).
Per surface:
- **Sales header** (navy `#1A1A2E`): `padding-top: calc(env(safe-area-inset-top) + 0.75rem)` — the navy fills the
  inset; white iOS glyphs read fine on it (immersive). `src/app/sales/layout.tsx`.
- **Partner header** (white): a brand-tinted strip sized to `env(safe-area-inset-top)` sits **behind** the status
  bar so the white iOS glyphs stay readable, with the white header below (owner **Option C**, immersive + tinted).
  `src/app/partner/layout.tsx`.
- **Bottom nav** already used `env(safe-area-inset-bottom)` (`components/layout/nav-bottom.tsx`) — the pattern the
  top headers now mirror. Rule of thumb: any new sticky/fixed top bar on a mobile shell needs the top inset.

**Android (installed PWA) — no overlap, nothing to do.** The Apple meta is ignored. In `display: standalone`
Chrome draws a **native opaque status bar** colored by `theme_color` (the brand color) and the web content starts
**below** it — the OS reserves the strip, so headers never slide under the clock/battery. Chrome auto-picks
readable status-bar icon contrast from the `theme_color` luminance. `env(safe-area-inset-*)` is `0` in standard
Android standalone, so the iOS padding + partner strip are **inert** there (no visual change). If Google's newer
edge-to-edge Android ever exposes insets, the same safe-area code handles it automatically. Cosmetic note: on
Android both portals get a brand-green status bar (from `theme_color`); on iOS sales is navy-immersive and partner
is white + green strip — all readable, just branded per OS.

**Favicon (browser tab).** Per-tenant `favicon.ico` (16/32/48, PNG-in-ICO of the brand mark) is emitted by
`scripts/generate-pwa-icons.ts` → `public/icons/<slug>/favicon.ico`; the root `src/app/favicon.ico` is the Deoleo
default (replaced the old Next.js scaffold icon). The root layout wires per-tenant `<link rel="icon">` so each
tenant's tab shows its own mark. App/home-screen icons remain the per-tenant `/icons/<slug>/icon-*.png`.

## What we are NOT doing (out of scope this effort)
- No PWA for `/admin` or `/gifsy`. No app-store wrappers (F6 TWA/Capacitor) unless separately requested.
