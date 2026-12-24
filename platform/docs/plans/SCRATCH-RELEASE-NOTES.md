# Scratch cards — release notes (things to do at release, beyond a normal deploy)

## 1. Edge worker forwards the real client IP (⚠️ PLATFORM-WIDE, owner-approved 2026-11-30)

**What changed.** `cloudflare-worker/worker.js` (the `gifsy-proxy` worker in front of every `*.gifsy.in` host —
all tenants, prod and staging, frontends and `api.*` hosts) now, on every forwarded request:

- deletes any client-sent `x-edge-client-ip` and `x-edge-secret` (a client can never smuggle either through);
- when its `EDGE_SECRET` secret is bound: sets `x-edge-secret` (unchanged behaviour) **and** sets
  `x-edge-client-ip` to the value of `cf-connecting-ip` (new);
- when `EDGE_SECRET` is not bound: sets neither (fail closed — the API keeps per-IP limits off);
- everything else (routing, `x-forwarded-host/proto`, stripping `cf-*`, Location rewrite) is unchanged.

The API (`api/src/scratch/public/scratch-public-limits.ts` → `trustedClientIp`) uses `x-edge-client-ip` for the
scratch public page's per-IP limits ONLY when `x-edge-secret` equals the API's own `EDGE_SECRET`. The headers pass
through the Next frontend unchanged (`platform/src/proxy.ts` copies all request headers and does not strip
`x-edge-*`; the `/api/*` rewrite proxies all request headers), so no frontend change is needed.

### Secrets — ONE value, shared

- **Worker:** `EDGE_SECRET` is **already bound** as a worker secret (A-DOMAIN S1, 256-bit) — nothing new to set.
  One worker serves prod AND staging, so there is ONE value for both environments. Only if it is ever rotated:
  `npx wrangler secret put EDGE_SECRET` (from `cloudflare-worker/`), and then the same value everywhere below.
- **Frontends:** already get the same value from the GitHub Actions secret `EDGE_SECRET` (`deploy-staging.yml` /
  `deploy.yml`, frontend `--set-env-vars`).
- **API (NEW):** `gifsy-api-staging` and `gifsy-api` need `EDGE_SECRET` = **that same value**. The API deploy steps
  use `--set-env-vars`, which REPLACES the whole env on every CI deploy, so a manual `gcloud run services update`
  would be wiped by the next deploy. Add it in the workflows instead: append `,EDGE_SECRET=${{ secrets.EDGE_SECRET }}`
  to the API `--set-env-vars` in `.github/workflows/deploy-staging.yml` (gifsy-api-staging) and
  `.github/workflows/deploy.yml` (gifsy-api) — the frontend lines already do exactly this.
  (Not yet done on this branch — workflow edit needs the owner's OK.)

### Deploy order

1. API with `EDGE_SECRET` (staging via develop; prod via the cutover). Safe alone: the worker already stamps
   `x-edge-secret`; with no `x-edge-client-ip` yet, per-IP limits just stay off.
2. Worker (manual, owner's go): `npx wrangler deploy` from `cloudflare-worker/`. Safe alone too: an API without
   `EDGE_SECRET` ignores the new header.

### Verify

1. API boot log (staging, then prod): the warning
   `[scratch-public] EDGE_SECRET is not set on the API — per-client-IP limits … are INACTIVE` is **gone**.
   (This proves the env is set, NOT that it matches the worker — step 2 proves the match.)
2. Staging runtime: from one machine, open a made-up link 21 times —
   `for i in $(seq 1 21); do curl -s -o /dev/null -w "%{http_code}\n" https://uat-<tenant>.gifsy.in/api/public/scratch/not-a-real-token-$i; done`
   → the first 20 answer the normal "link does not work" status, the 21st answers **429** (WRONG_TOKEN_PER_IP =
   20 per 10 min). Then open a real link from a DIFFERENT network (phone on mobile data) → still works (the bucket
   is per IP, not shared). Limits are per API instance, so with several instances the 429 can arrive a bit later.
   If no 429 ever arrives → the API and worker values differ (or the worker isn't deployed).
3. Existing behaviour unchanged: tenant sites load, login works, `api.*` hosts answer.

### Rollback

- Worker: `npx wrangler rollback` (or redeploy the previous `worker.js`) — the API then sees no client IP and per-IP
  limits go back to off (the API logs ONE warning per process: correct x-edge-secret but no x-edge-client-ip);
  per-link limits stay. A mismatched EDGE_SECRET between worker and API also logs one warning per process.
- API: remove `EDGE_SECRET` from the API `--set-env-vars` and redeploy — per-IP limits off, boot warning returns.
  (Do NOT remove/rotate the worker secret or the GitHub secret to roll back — the frontends use it for tenant
  host trust.)

### Tests

- `cd platform && npx vitest run src/__tests__/cloudflare-worker.test.ts` — routing/header suite plus client-IP
  forwarding (spoofs stripped, real IP forwarded, missing/empty secret → neither header); in the platform gate.
  (The former `cloudflare-worker/worker.test.mjs` was ported here and deleted.)
- `cd api && npx jest src/scratch/public` — includes `scratch-public-limits.spec.ts`: edge-secret mismatch and
  missing client-IP each log ONE warning per process (no secret value printed); EDGE_SECRET unset keeps the boot warning.

## 2. Pladis scratch work (release = merge `develop` into `main`; updated 2026-12-09)

**Timing (owner): the NEXT production release.** Word copy given to the owner: `Scratch-Card-Release-Handover-Pladis.docx`.

### 2.1 What to release

- **Production now:** `main` = `e52081b4` (serving since 9 Dec) = `fb14bdf5` + the payout-tracker and CI-memory cherry-picks.
- **Release = merge `develop` into `main`** (tip `ef4a197f` on 9 Dec). Checked 9 Dec with `git merge-tree`: **clean**.
- **What the merge brings (code commits):**
  - Scratch (this work stream): `fc174e6b` Pladis batch · `aaa2421c` Downloads in the scratch menu · `1166acaa` Summary rates/charts + Login history · ⚠️ `be9d61b0` **PLATFORM-WIDE** server-side block for scratch-only clients (owner-approved) · `e5659eed` one-screen Redeem + fixed scratch DB specs.
  - **Other sessions' work, also on `develop` — check with their owners before releasing:** `61ada5f9` / `79c2c937` (rewards: voucher codes masked unless reserved permission), `2a1e3163` / `9f287eb0` (Program Health "Redeemed" net of refunds), `26a5f290` (visibility captures queue order). Already on `main` as cherry-picks: `55f4a65e`, `cb5de4f9` (identical).
  - Everything else in the range is docs only.
- **Scope:** scratch items are behind the scratch-card feature (OFF on production; no Pladis client there yet) — **except** `be9d61b0`, a global check on every request for every client. It only acts on clients marked scratch-only (none on production), so Deoleo and Bajaj behave as before; see §5 for the checks.

### 2.2 What the scratch work adds (all dormant on production until Pladis is set up)

- MIS user with an approve right (head office grants or removes it).
- Card History screen with an "All actions" tab; sales managers see only their own team's steps.
- Client admin can open the Outlet list, Employee hierarchy and Downloads pages (Downloads also in the scratch menu).
- WhatsApp/SMS delivery status hidden from the sales team; resend by WhatsApp, SMS or both.
- Two Pladis-only switches (set by Gifsy, both OFF by default): hide the tier from ISR and outlet; outlet beats + ISR mapping (new outlets by name + beat, without an ID).
- TDS (194R) carry-over for outlets that get their ID later, with Gifsy "same shop" and "undo ID" actions.
- Bulk card allocation by Excel, run in the background.
- Summary: redeemed and scratched rates, people and zone tables, two charts; Login history for head office and Gifsy.
- One-screen Redeem: outlet search by name or ID, Send OTP, Submit verifies the OTP and gives the cards; cards never given before the rep has seen the count.
- ⚠️ Server-side block: staff of a scratch-only client can use only scratch cards and a few shared pages.

### 2.3 Database changes — 6 migrations, all additive

All use `IF NOT EXISTS`; none drop, rename or rewrite existing data.

| Migration | What it does |
|---|---|
| `20261207100000_scratch_approver_grants` | New table `scratch_approver_grants` + 2 indexes |
| `20261207120000_scratch_card_history_idx` | 6 new indexes on scratch tables (Card History speed) |
| `20261207140000_scratch_outlet_beats_isr_mapping` | 3 new nullable columns on `scratch_outlets` + 1 index |
| `20261208100000_scratch_outlet_tds_same_as` | 1 new nullable column on `scratch_outlets` |
| `20261208120000_scratch_outlet_name_keys` | 2 new nullable columns on `scratch_outlets` + 1 index |
| `20261208140000_scratch_allocation_bulk_key_unique` | Partial unique index on `scratch_allocations` for bulk keys only; a pre-check stops it if duplicates exist (none can exist on production — bulk allocation is new) |

Scratch tables on production are empty or near-empty, so the index builds are instant.

### 2.4 Release steps (normal process — nothing extra)

1. Take the usual database backup and note its ID.
2. Merge `develop` into `main` (clean — see §1) and push.
3. Run the production deploy as usual (Actions → "Deploy — Production (main)" → Run workflow on `main`; never re-run an old run). Let the pre-release DB tests and CI run as normal.
4. No new secrets, settings or environment variables are needed for this batch.
5. Do **not** deploy the scratch-card edge worker or set EDGE_SECRET — that is a separate owner go, at Pladis go-live.

### 2.5 Checks after the release

- The serving images (api, frontend, exports, sales-import, migrate) show the released SHA (use the keyless ops identity).
- The migrate job succeeded and applied exactly the 6 migrations above.
- No new errors in the api or frontend logs in the first 15 minutes.
- Bajaj and Deoleo login pages load with their own branding; a Bajaj and a Deoleo login works.
- Scratch cards still OFF on production (no Pladis client exists, feature flag off).
- ⚠️ Server-side block: a Deoleo admin, a Deoleo sales user and a Bajaj partner open their usual screens with no "This brand uses scratch cards only" errors; api logs show no ScratchOnly ERROR lines.
- The pre-release DB-test workflow is green (all scratch PGlite specs pass since `e5659eed`).
- Update RESUME.md (production row) and the release log with the new SHA, backup ID and revisions.

### 2.6 Rollback

- Redeploy the previous production images (`e52081b4`).
- Leave the 6 migrations in place: the old code ignores the new table, columns and indexes, and the partial unique index only covers bulk-allocation keys, which the old code never writes. No database rollback is needed.

### 2.7 After the release — Pladis go-live (each step needs the owner's go)

1. Create the Pladis client (`pladisindia`) and its campaign on production.
2. On the Pladis client page: turn on scratch-only (Gifsy asks to confirm), "Outlet beats + ISR mapping", and "Hide the tier" if Pladis wants it.
3. Load the employee hierarchy and outlet list from Pladis's filled templates.
4. Deploy the scratch-card edge worker and set EDGE_SECRET.
5. Waiting on Pladis: hierarchy file, outlet list, clubs and amounts, WhatsApp templates (approval takes days — urgent), approver names, logo and colours.
6. **Added 2026-12-15 (owner decisions):**
   - On the real campaign, set the outlet ID format to letters + digits: `[A-Za-z0-9]{3,20}` (a new campaign defaults to 5–10 digits).
   - Set the 4 WhatsApp template names — link + link resend `scratch_link_pladis`, amount revealed `scratched`, approved `approved_scratch_pladis`, credited `credit_scratch_pladis` — and productLabel **"Pladis India"**.
   - Turn on "Hide the tier from reps and outlets" and "One redemption per outlet per campaign".
   - **Added 2026-12-16 (owner):** turn on "Outlet name is free text (no character rules)" (outlet names: any characters, up to 100; line breaks removed).
   - Get the OTP and SMS template IDs from Pladis (staging still uses placeholders).
7. **Added 2026-12-17 (owner):** on the real campaign, set **Measure outlets by = Sales value (₹)** in Setup **BEFORE creating any cards** — it locks once the campaign has cards (§8). Settle with Pladis first: value incl. or excl. GST; invoice value vs MRP; whole rupees vs paise; the ₹ minimum per club and card counts per band; denomination mix per club.
8. **Added 2026-12-18 (owner):** on the real campaign's Templates page set **Payout promise text** = "Your prize will be paid to your UPI within 7 working days of approval." (matches the WhatsApp "approved" template; shown to the outlet after scratching; per-campaign setting, no code). Already set on staging PLUAT1 + INRTST.
9. **Added 2026-12-22 (owner):** Pladis T&C PDF (dated 22 December 2026, Gurugram courts) = `platform/public/brand/pladis-scratch-card-terms-v1.pdf`; `/brand/` opens without login. Once it is on prod, set **Terms & conditions link** on the real campaign to `https://pladisindia.gifsy.in/brand/pladis-scratch-card-terms-v1.pdf`. New wording ⇒ add a NEW file (`-v2`) and change the link; never overwrite v1 (caches, and outlets agreed to v1).

10. **Added 2026-12-24 (owner):** Pladis logo. On production upload the four files in Gifsy → Clients → Pladis India → **Brand Assets** (done on staging): Wordmark (white) = sign-in page + side menu; **Wordmark (colour) = outlet scratch page + phone header**; Favicon = browser tab; Logo = square icon. A client without a colour wordmark keeps the text it has today. The phone home-screen icon is a committed file (`platform/public/icons/pladisindia/`), not an upload. ⚠️ Pladis has not yet confirmed the white wordmark and the square "p" (adapted from the image the owner supplied). ⚠️ PLATFORM-WIDE code (scratch screens shared with Bajaj), owner-approved 2026-12-24.

11. **Added 2026-12-24 (owner):** ⚠️ PLATFORM-WIDE (scratch module, every client using it): head office + Gifsy can allocate and retrieve cards while a campaign is switched off or not started, so Pladis cards can be handed out BEFORE launch. Sales team / zonal admins still need it live; ended = closed for all. Cards allocated before launch block cancelling their batch until retrieved (the message names the holders). No migration.
12. **Seen 2026-12-24:** Pladis already EXISTS on production with client code **`pladis-india`** (staging = `pladisindia`); both `pladisindia.gifsy.in` and `pladis-india.gifsy.in` open it. ⚠️ Outlet links use the PRIMARY domain, so `pladisindia.gifsy.in` must be the Primary (matches the SMS prefix). The home-screen icons are therefore committed under both `public/icons/pladisindia/` and `public/icons/pladis-india/`. Switches and the four logos were set by the owner 2026-12-24. Prod = `8c60914e` already has the ₹ measure and free outlet name; the T&C PDF, logo on the outlet page, outlet upload page and item 11 wait for the next release.

### 2.8 Evidence that it is ready

- Full gates green before the batch was pushed (api jest, nest build, platform vitest, tsc).
- Staging deploy green (it builds the same images production will use); verified per role on staging on 8 Dec — 8 of 8 checks passed (approver grant/revoke, Card History scope, client-admin pages, delivery hiding, tier hiding, beats/ISR mapping incl. a no-ID outlet redemption, a bulk allocation run, Bajaj unaffected).
- Independent adversarial audits on every item; dual audits on the money and permission paths, all blockers fixed.
- Real-database proofs (PGlite) for Card History and bulk allocation.
- 9 Dec: Summary/Login history verified per role (HO, SO, XSR1); server-side block verified per role plus Gifsy, Deoleo and Bajaj; one-screen Redeem verified as XSR1 at phone width (new outlet, wrong OTP, double tap = one redemption). Each item had independent reviews (dual for the block), all findings fixed; full gates green on every push.
- UAT guide: `platform/docs/SCRATCH-CARD-UAT-GUIDE.md` (sections 3, 12, 14A, 14B updated 9 Dec).

## 3. ⚠️ PLATFORM-WIDE: server-side block for scratch-only clients (`be9d61b0`, owner-approved 2026-12-09)

Ships with the next production release (it is on `develop`). It is shared code: a global guard that runs on every
request for every client. It only acts on clients with `features.scratchOnly = true` (none on production today —
Pladis is not created there yet), so Deoleo and Bajaj behave exactly as before.

- **What it does:** a scratch-only client's non-Gifsy staff can reach only the scratch screens and 23 named shared
  endpoints (sign-in details, notifications, settings, Employee hierarchy, Downloads — scratch files only); every other
  API returns 403 "This brand uses scratch cards only — this part of the platform isn't available." Gifsy is never
  blocked. No database query per request (in-memory list, refreshed in the background every 60 s).
- **Checks after the release:** Deoleo admin + sales and a Bajaj partner sign in and open their usual screens (no
  "scratch cards only" errors); api logs show no `ScratchOnly` ERROR lines ("could not load the scratch-only list").
- **Verified on staging 2026-12-09:** Pladis HO / MIS / SO / XSR1 — scratch + allowed pages 200, loyalty pages 403
  SCRATCH_ONLY_BLOCKED; Gifsy assumed into Pladis 200 everywhere; Deoleo admin/sales and Bajaj partner unchanged.
- **Rollback:** redeploy the previous images; no database change is involved.

## 4. Also in the next release (scratch module only, verified on staging 2026-12-09)

- **Summary rates + charts and Login history** (`1166acaa`) — no database change.
- **One-screen Redeem** (`e5659eed`) — no database change. Redeem accepts the OTP with Submit (the old verify step still works). Outlet search works with or without the beats + ISR mapping switch.
- **Fixed scratch PGlite specs** — `scratch-redeem-concurrency`, `scratch-reports`, `scratch-history` were stale since the 12-07 "no delivery status for sales" change; all scratch e2e specs now pass, so the required pre-release DB tests are green for this batch.
- **Pladis go-live:** turn ON "Outlet beats + ISR mapping" (Pladis needs it for name + beat new outlets) together with "Hide the tier" if Pladis wants it.

## 5. ⚠️ PLATFORM-WIDE: ZTMSE (zonal admin) phase 1 (`b555bb21`, owner-approved 2026-12-10; verified on staging 2026-12-10)

- **Database (2 additive migrations):** `20261210100000_zonal_admin_role` (`ALTER TYPE "UserRole" ADD VALUE IF NOT EXISTS 'ZONAL_ADMIN'`), `20261210100100_sales_user_zone_znm` (nullable `sales_users."zoneZnmId"` + index + self-FK ON DELETE SET NULL). Both `SET lock_timeout`.
- **Dormant on production until head office turns the ZTMSE level on** (Employee hierarchy → ZTMSE panel, scratch-card clients only). Deoleo/Bajaj: no panel, hierarchy reply unchanged, reports byte-identical.
- **Checks after the release:** migrate job applied exactly these 2 (plus any others in the range); Deoleo admin + sales and a Bajaj partner open their usual screens; Deoleo's Employee hierarchy shows no ZTMSE panel; api logs show no ScratchOnly ERROR lines.
- **Rollback:** redeploy the previous images; leave the migrations (old code ignores the new enum value and column; no ZONAL_ADMIN users exist until the panel creates one).
- **Staging evidence (2026-12-10):** HO enabled the level + created a ZTMSE (NSM auto-set) and gave 6 cards; the ZTMSE gave 3 into the zone, was refused outside the zone and above its stock, took 1 back; every person's counts and the pool reconcile (0 mismatches); NSM Summary rows = NSM received; ZTMSE Summary = ZNM + own; card history + login history show the ZTMSE; redeem / approvals / admin / sales APIs refused; browser login lands on scratch Home and /admin redirects back; Deoleo/Bajaj unchanged.

## 6. ⚠️ PLATFORM-WIDE: ZTMSE storm-race fix + sign-in hardening (owner-approved 2026-12-11/12)

**6a. ZTMSE / allocation storm race (`6c55324b`, on staging since 2026-12-11).** The same request id fired several
times in parallel (double tap / retry) made the twins fail with "You hold only N free cards" instead of replaying —
this pulled ZTMSE from the 2026-12-10 prod release. Fix: a per-key advisory lock + replay check is now the FIRST
statement of allocate and retrieve (screen keys `campaign:actor:key`, bulk keys unchanged). Also closes the same
pre-existing race for SALES/POOL allocate and retrieve (19–20/20 failing → 50/50 on real Postgres). Staging: 6
parallel same-key gives and take-backs as the ZTMSE test login → one movement, five replays, balances unchanged.
Minor known: same-key twins hold a DB connection while they wait (bounded by the first request, normally < 1 s).

**6b. Sign-in hardening (`0b79f3a7`).** Three owner decisions:
1. **Stale-tab saves are refused by the server.** The root layout renders `session-user / -tenant / -partner` meta
   from proxy-verified headers; every mutating same-origin `/api` fetch (and the POD upload) sends
   `x-expected-user / -tenant / -partner`; the global `ExpectedIdentityGuard` (after JWT) answers **409
   `SESSION_IDENTITY_CHANGED`** ("This page belongs to a different sign-in. Reload the page to continue.") on a
   mismatch. No headers ⇒ unchanged (scripts, OTP sign-in, `/sc/*`, webhooks); `/auth/*` and GET exempt. Partner
   outlet compared fail-SAFE. Pages' own 409 handlers skip this 409; background writes never raise the notice.
2. **Another tab of the SAME browser** signs out / signs in as someone else / switches Gifsy client / switches
   partner outlet → the old tab is replaced by a full-screen notice (all six portals). Typed input in that tab is
   lost by design. The tab's own logout / session expiry never shows it.
3. **RequireAuth** (fixes the demo admin persona on bookmarked admin pages): no stored user → `/auth/me` (10 s) →
   one shared refresh on 401 → store + read back → ONE full page load. Storage probe; plain error / slow / storage
   screens. Login checks storage before sending an OTP and ends the session if it can't save it.

**Checks before prod:** staging per role — two tabs sign-out / sign-in-as-other, Gifsy client switch, partner outlet
switch, a stale save → 409 notice (also with a pop-up open), Deoleo + Bajaj normal flows unaffected. **Cloudflare:**
keep the pending cache rule scoped to `/api/*` downloads — pages now carry the user's ids in `<meta>`, so a rule that
cached HTML would serve one user's page to another (stuck reload loop).
**Staging evidence (b9bb9f12, 2026-12-14):** API — no headers / matching headers → normal (400 validation);
wrong user → 409 `mismatch:user`; wrong tenant → 409 `mismatch:tenant`; GET with a wrong header → 200; page HTML
carries `session-user` + `session-tenant` (+ `session-partner=own` for partners). Browser (Bajaj partner, two tabs):
tab B signs out → tab A "You've been signed out", tab B itself goes straight to sign-in (no notice); tab B signs in
as another partner → tab A "Someone else is signed in — Demo Owner"; a save from tab A → 409 "This page belongs to a
different sign-in"; the same save from tab B passes the check. Pladis HO: user cleared, cookie kept, bookmarked
`/admin/hierarchy?x=1#team` → real name "Pladis Test Admin", same URL incl. `#team`, no demo name, not stuck.
**Found on staging + fixed (`8cc43879`, re-verified on staging 2026-12-14 — the notice is on top with the reminder open):** the Bajaj "Notifications are blocked" reminder (z 2147483645) sat on top
of the notice and greyed it out → the notice now uses the top z-index (2147483647).
**Rollback:** revert `0b79f3a7` (no migration).

## 7. Also in the next release (scratch module only, on `develop` `456aaf0b`, pushed 2026-12-15)

- **Amount without the ₹ sign in messages** (`3f656b0c`) — new template word `amountNumber`, for WhatsApp templates whose text already prints "₹". No database change.
- **One redemption per outlet per campaign** (`2fa0d563`) — a per-client switch, set by Gifsy, OFF for every client until turned on; when on, an outlet (by ID, or name + beat) can be redeemed only once per campaign, and rejected redemptions still count. No database change.
- **Gifsy admin can edit or delete an unpaid redemption** (`766ad387`) — fix a wrong mobile or outlet, or delete the redemption so its cards go back to the rep; refused once any of its cards is in a payment file. One additive migration: `20261215100000_scratch_redemption_delete_edit`. Also fixes a pre-existing race where two identical scratch taps on the outlet page could clash.
- **Checks after the release:** the migrate job applied `20261215100000_scratch_redemption_delete_edit`; Deoleo and Bajaj unaffected (scratch is off for them).
- **Rollback:** redeploy the previous images; leave the migration (additive — the old code ignores it).

## 8. ⚠️ PLATFORM-WIDE: "Measure outlets by: Cases / Sales value (₹)" per campaign (owner-approved in-session 2026-12-17; on staging 2026-12-18 — `d2968ac9` + wording `78a9173c`; not yet on prod)

- **What it does:** a per-campaign Setup choice (Gifsy). In ₹ mode clubs, bands and the cap use the outlet's total sales value in INR instead of total cases; the rules are unchanged. Every label, error, column header, Excel header and value shows rupees (₹1,00,000); input accepts `1,00,000`, `₹ 1,00,000.50`, `Rs 15000` (≤ 2 decimals, ≤ 8 integer digits). Locked once the campaign has cards. Design §4.3b.
- **Why platform-wide:** shared scratch code (Bajaj uses it too). Default = Cases (a campaign without the setting) ⇒ Bajaj and every other campaign byte-identical. Deoleo doesn't use scratch.
- **Database:** none — stored in the campaign `settings` JSON (`measure`); field names (`cumulativeCases`, `minCases`, …) unchanged.
- **Checks after the release:** a Cases campaign (Bajaj / PLUAT1) shows "cases" and still refuses commas; Pladis go-live step §2.7 item 7.
- **Rollback:** redeploy the previous images (old code ignores `settings.measure` and would treat a ₹ campaign's numbers as cases — so roll back only before a ₹ campaign is live).
