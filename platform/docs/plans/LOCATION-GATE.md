# Location gate + Location Report — design note

**Status:** ✅ LIVE on prod `1fa2305c` (2026-11-19 night release; current prod: see `RESUME.md` §1). **DEFAULT ON for every tenant since
`release/next2` (prod `13f5c555`, 2026-11-22)** — before that the flag `features.requireLocation` was default OFF. **Bajaj prod: ON since 2026-11-21** (owner, Gifsy console → Clients → Bajaj →
**Behaviour flags** — not "Feature Flags"; verified read-only on `gifsy_prod`, probe job `bajaj-prod-vis-verify` exec
`n9vdj`: `requireLocation` true, `outletMasterGeo` true). Deoleo prod: key **absent** (no `outletMasterGeo`).
**Owner decision 2026-11-21 (⚠️ PLATFORM-WIDE, approved): DEFAULT ON for every tenant** incl. Deoleo and every new
client — branch `feat/require-location-default` (merged into `release/next`, shipped with `release/next2`). ON unless
`features.requireLocation` is explicitly `false`; the Gifsy-console switch is only an **emergency off**. **Deoleo goes ON
at that deploy with no data change — no Deoleo heads-up needed (owner 2026-11-21: reps already keep location on for KYC/visibility)** (their reps will need location allowed + a fix for
KYC / visibility). The 200 m blocking is unaffected (it stays driven only by `outletMasterGeo` / the visibility
`geoFence`). Real-phone check (Android + iPhone) still not recorded.
**Scope:** every tenant not switched off gets the gate; the Location Report (tile + API) and the Daily Ops Digest
"Location" line are available for EVERY tenant (an emergency-off tenant sees them with a "switched off" banner/note).
Superseded: the 403 "only for switch-on programmes" (audit #4 of 2026-11-19). Older notes below that say "Deoleo OFF / byte-identical" now describe an **emergency-off** tenant
(explicit `false`), which stays byte-identical to the pre-gate behaviour.

## Visibility phone fixes (`89ce4fe0`, ✅ prod `fb14bdf5` 2026-12-08, ⚠️ platform-wide, owner-approved 2026-12-05)

- **Hidden GPS fields never block submit:** the capture form fills / requires location only on GPS fields VISIBLE for
  the outlet (mirrors the server's `visibility-location.helper`). A hidden Privilege-only "Geo Tag 2" no longer blocks a
  non-Privilege Bajaj outlet; no fix is requested when every visible GPS field is already filled.
- **Photo shutter waits up to 15 s** (`GEO_ACQUIRE_PHOTO_MAX_MS`) on precise-GPS tenants; every other caller keeps 5 s.
  Waiters are grouped per cap; at the cap a reading taken during the caller's own wait is kept even if older than the
  freshness window (the cap fallback — a longer wait never returns less than a shorter one); readings from before the
  wait that are older than the window are still rejected.
- **`fix/geo-freshness-20s` (owner-approved 2026-12-10, geo-fence tenants only, not yet shipped):** freshness window
  10 s → 20 s, with a recency-aware choice: accuracy wins only among readings ≤ 10 s old that agree with the newest; a
  10–20 s old reading is used only when nothing newer exists. With the 20 s window the 15 s cap sits inside it, so the
  cap fallback above rarely applies. The GPS field's manual Capture / Re-capture and the submit-time fill also wait up
  to 15 s (busy Re-capture button; Submit reads "Getting location…"); a failed Re-capture says the earlier location is
  kept. Outlier guard: a single newest reading that disagrees with every other reading ≤ 10 s old never wins or
  early-accepts until a 2nd reading corroborates it (or the older readings pass 10 s old); agreement radius capped at
  100 m per reading; non-finite readings ignored. → `VISIBILITY-POSM-DESIGN.md` "Freshness 20 s".
  - **KYC board photo** (same `geo-acquire.ts` watch, default 5 s cap — geo-fence tenants only): the board-photo
    fix now PREFERS a newer, possibly LESS accurate reading over a precise one that is more than 10 s old (the rep may
    have moved since), where before it kept the most accurate reading of the last 10 s. Because an old precise
    reading no longer early-accepts once a newer reading exists, the shutter may now wait up to its full 5 s cap
    (`GEO_ACQUIRE_MAX_MS`) for a good fix before taking the newer reading. Deoleo keeps its single
    `getCurrentPosition` call (unchanged).

## Default ON (2026-11-21, `feat/require-location-default`)

- ONE read per side: api `isLocationRequired(features)` (`common/location-gate.helper.ts`; `isLocationRequiredFor` adds
  the SALES_* role check) and FE `isLocationRequired` (`src/lib/location-required.ts`, used by `normalizeFeatures` and
  the console's `isBehaviourFlagOn`). Rule: `features?.requireLocation !== false`. Every consumer goes through it: KYC
  create, visibility capture, Location report builder + `/enabled` probe, digest tenant list, console projection
  (`consoleFeatures`), FE KYC wizard / capture sheet. No client row → report / `/enabled` stay off (403 / false).
- Defaults: `DEFAULT_CLIENT_CONFIG.features.requireLocation = true`; new-client wizard starts it ON and sends ONLY
  deviations from the defaults (untouched → no key; switched off → explicit `false`).
- Console: absent key shows ON; switching OFF PATCHes `{ requireLocation: false }` (no confirm) and shows the amber note
  "Emergency off — KYC and visibility photos can then be submitted without a phone location (no location check for them)"; switching back ON keeps the confirm.
  ⚠️ Copy check for the owner: a KYC without location is recorded `UNVERIFIABLE` only on `outletMasterGeo` tenants, and a
  visibility capture only when that tenant's fence is on — on a tenant with neither (Deoleo today) a fix-less
  submission is saved with no location but NOT labelled Unverifiable.
- Phone (audit fix round 2026-11-21, `useLocationSetting`): the phone gate is OFF only when the setting **LOADED** as an
  explicit `false`. A settings-load FAILURE → gate ON (guide up front — a rep never fills a whole KYC that the server then
  refuses) + the "location may be required" note. While loading → ON (camera held ≤ 5 s) unless the last-known value is
  `false`; the last-known cache moved to a **v2 key** so pre-deploy '0' values (written while the default was OFF) are
  ignored. The visibility form is told `requireLocation` unless the LOADED value is off (never `false` while loading /
  after a failure).
- Console: switching OFF now asks first ("Switch off location for <tenant>?" — reps will be able to submit KYC and
  visibility without a phone location); switching back ON keeps its confirm too (it blocks fix-less reps at once).
  The audit row of the first emergency off records `before: true` (+ metadata `requireLocationBefore: "default ON (no
  stored value)"`), not null.
- Emergency off never hides history: the Location report (+ `/enabled`) is available for every existing tenant; when
  the setting is off it shows an amber banner "Location is currently switched off for this client (emergency off since
  <date from the console audit, if known>) — new submissions may have no location." (same text in the Excel "About").
  The digest loads the Location section for every tenant; an emergency-off tenant shows it when the window had activity,
  with a "switched OFF" note. Digest capture counts are sales-rep submissions only (match the KYC counts).
- e2e: the `sales` / `salesManager` Playwright projects grant geolocation + a fixed position (`e2e/fixtures/geo.ts`);
  API-level KYC creates send a fresh `boardPhotoGeo` (`e2eBoardPhotoGeo()`).
- Data trap checked: the console never wrote every flag on save (detail page PATCHes one key; the backend merges; the
  wizard only added switched-ON behaviour flags), so no tenant got an accidental stored `false`. Any stored `false`
  can only come from someone switching it off.

## Prod fix 2026-11-19 — conditional fence photos (`fix/vis-fence-conditional-fields`, owner-approved)

Bug: Bajaj's visibility form has a Privilege-only "Window 2" (`geoFenceRequired`, `visibleWhen`/`requiredWhen`
`__subProgram__ == Privilege`). At Elite / Unnati outlets the phone correctly hides it, but the server's per-photo fence
iterated EVERY `geoFenceRequired` field, read the hidden empty slot as `'unverifiable'`, and stored `geoFenceOk = null`
(+ `GEO_UNVERIFIABLE`) even though Window 1 was 7–34 m from the outlet.

Fix (helper `applicableCameraFields` in `visibility-form.helper.ts` — reuses `evaluateVisibleWhen` / `isFieldRequired`
with the server outlet context, exactly like submit validation): only photos that APPLY to the outlet — visible AND
(required OR actually captured) — are considered.
- **Fence verdict** (`visibility-capture.service.ts`): gated on `outletMasterGeoEnabled` (the per-photo fence's Bajaj
  tenant gate). Every other tenant evaluates all fence fields as before (Deoleo byte-identical). The per-photo vs legacy
  PATH still follows the schema; an empty applicable list stays "unverifiable" as today.
- **Location gate** (`visibility-location.helper.ts`): runs only under `requireLocation`; it now considers only
  applicable tagged photos (it already skipped hidden/empty ones for the per-photo check; the change makes the
  "form has no location field" decision applicability-aware too).
- **Stored location** (`firstRealFix`) already reads only photos present in the stored (validation-projected) values,
  so a hidden slot never reached it — unchanged. Review badges likewise only cover stored photos (hidden / empty slots
  get no badge, as before).
- **Review badges now use the verdict's own policy**: on `outletMasterGeo` tenants the per-photo badge in
  `visibility-review.service.ts` used the KYC board-photo reference + the configured radius while the capture verdict
  used the outlet-master coordinates + 200 m (+ accuracy buffer) — a badge could disagree with the verdict. Both now use
  ONE shared resolution in `geo-fence.helper.ts` (`outletMasterReference` / `outletMasterFencePolicy` /
  `classifyPhotoFence`: reference guarded by `isUsableReference`, forced 200 m, a fix with accuracy worse than 200 m →
  unverifiable). Non-gated tenants keep the KYC board reference + configured radius, no buffer (byte-identical).
- **Audit follow-ups** (same branch): the visibility **captures Excel** ("Photo Status" / "Photo Distance (m)") uses the
  same policy on `outletMasterGeo` tenants (status/distance only for stored fence-field photos); non-gated tenants are
  byte-identical (parity spec). Applicability is evaluated on the EXACT map validation uses (`{ ...raw/merged, ...ctx }`)
  and intersected with the stored values (chained conditions match validation). The location helper's "form has no
  location field" check looks at the whole form; only visible GPS fields count as a fresh fix. A photo fix at 0,0 is
  unverifiable (never "far from the outlet") on `outletMasterGeo` tenants, in the per-photo and GPS-field paths.
  Other per-photo fence consumers: none (the Location report and the digest read the stored `geoFenceOk` only).

## Final-audit fixes (round 4, 2026-11-19, on b2570896) — 7 items, all confirmed (none refuted)

1. **Future-timed / untimed board fix**: the phone's `isFixStale` now matches the server exactly — missing / unreadable
   `ts`, older than 55 min (phone) / 60 min (server), OR more than 10 min in the future → Retry location shows. The
   server answers the missing / future case honestly: "The store board photo location has a wrong time — go back to the
   Address step and tap "Retry location"…" (the phone mirrors it, and its stale line says "has a wrong time").
2. **Stored visibility location on the fence path** (switch-on only): the stored representative fix is ALWAYS chosen
   fresh-first (new photos of this request → `captureGeo` → GPS sent now → carried-forward), not the farthest of the
   merged values; the stored `distanceMeters` is recomputed for that SAME fix (null without a reference or when its
   accuracy is worse than the fence radius). The fence verdict (`geoFenceOk`, blocking, flags) still uses every photo
   as before. Switch-off tenants (Deoleo) store the farthest photo exactly as before (test). The Location report reads
   `captureLat/Lng/Accuracy` only (unchanged); `distanceMeters` is shown to reviewers and now matches the stored pin.
3. **No board location at submit**: "No store board location yet — go back to the Address step and tap Retry
   location" (the Retry button shows whenever there is no fix).
4. **Failed Retry on a stale fix**: the green "Location captured" line / icon / green box are hidden while the fix is
   stale (amber box + amber stale line + the red error only). Switch-off tenants render exactly as before.
5. **Clock offset** (byte-identical for switch-off tenants — follow-up): every tenant sends the ORIGINAL settings
   request unchanged. On the two gate pages its `Date` / `Age` headers are read passively → offset `now − (Date + Age)`
   (defensive: either may be missing). Only when the gate is ENABLED and that offset is > 24 h does the phone make ONE
   confirmation request (`cache: 'no-store'`) and recompute; it blocks on the clock only if the confirmation is > 24 h
   too. A failed confirmation never blocks on the clock (the server still refuses with its message). Switch-off
   tenants never make the confirmation request.
6. **Clock guide "Test again"** re-reads the server clock (the same no-store confirmation request) and clears the block when the clock
   is now right; the guide says "Then tap Test again".
7. **Wording**: visibility's stale photo message says "older than 60 minutes" (the server limit), and a future /
   missing photo time says "has a wrong time".

## Re-audit fixes (round 3, 2026-11-19, on e4696bcf) — 8 findings, all confirmed (none refuted)

1. **Location Report tile for MIS_USER**: the index read `/admin/settings/config` (GIFSY_ADMIN / CLIENT_ADMIN only).
   It now calls `GET /v1/reports/location-compliance/enabled` → `{ enabled }` with EXACTLY the report's roles
   (GIFSY_ADMIN, MIS_USER, CLIENT_ADMIN + `reports:read`), so the tile shows exactly when the report would answer.
2. **No submit-time swap of the board fix** (supersedes audit fix 3's swap): the board-photo fix always stays the
   photo's own location + lock time. When it is older than 55 minutes, "Retry location" (the same timed precise acquire
   as the photo, replacing fix and lock time together) and the line "This location is older than 55 minutes — tap
   Retry location" appear on their own (a 30 s on-device timer, gate tenants with a board fix only). The address step
   asks for a fresh board location, and a submit with a stale one stops with the same wording as the server refusal
   ("…Go back to the Address step and tap "Retry location" under the store board photo…").
3. **Phone date/time wrong (> 24 h)**: the API refuses KYC and visibility on switch-on tenants with "Your phone's date
   and time are wrong — set them to automatic (Settings → Date & time) and try again" (when the phone sends
   `clientNow`). The phone notices it first: the settings request's `Date` header gives the server clock (same single
   request — `useTenantFeatures` exposes `serverSkewMs`), and the gate blocks with reason `clock` and that guide.
4. **Camera hold** (supersedes audit fix 6): the last-known "Require location" per signed-in user + tenant host is kept
   in browser storage (try/catch-wrapped). The camera is held only when the last-known value is TRUE and settings are
   still loading, for at most 5 s; unknown (first ever load) and false → never held (the server enforces). Deoleo reps
   never see a held camera.
5. **Settings failure note** returns, only for last-known-TRUE reps: "Couldn't load programme settings — location may
   be required; keep location on." Deoleo never sees it.
6. Covered by the timer in 2.
7. **Only a revoke cancels a submit check**: a newer check (e.g. a "granted" change event) no longer turns the submit
   check into null — it answers with its own valid result; only a permission revoke (`denied`) cancels it.
8. **Stored visibility location prefers fresh sources**: new photos of this request → `captureGeo` → GPS fields sent
   now → only then carried-forward photos / merged-back GPS values.

## Independent audit fixes (2026-11-19, on 7cf3c24c) — all 9 findings confirmed in the code, none refuted

1. **Stored location** (switch-on only): the fence sets `captureLat/Lng/Accuracy` only when it could measure a distance,
   so captures with a fix were stored as "No GPS" (no outlet coordinates, fix worse than 200 m, geotag-without-fence
   forms). Now a representative real fix is ALWAYS stored: first tagged-photo fix → submit-time `captureGeo` → GPS
   field. The fence verdict / distance / flags are untouched, so a poor fix is reported as poor accuracy. Switch-off
   tenants store exactly what they stored before.
2. **geoFenceRequired without geotag**: on switch-on tenants such a photo now records a shutter-time fix (the server
   requires one). Switch-off: unchanged (geotag only).
3. **Stale board fix**: "Retry location" also shows for a stale fix. (The submit-time swap added here was REMOVED in
   round 3 — see re-audit fix 2.) Clock skew: the phone sends `clientNow`; the server measures the fix age on the phone clock when `clientNow` is
   within 24 h of the server clock (else the server clock). `ts` is client-supplied anyway — the rule refuses honest
   OLD fixes (re-KYC pre-fill), and the 24 h bound keeps `clientNow` from widening it.
4. **Location Report** tile listed only when the tenant has `requireLocation` ON (round 3: via the report's own
   `/enabled` probe); the API refuses switch-off tenants with 403 "available only for programmes with Require location…".
5. **No settings-failure note**: removed — Deoleo sees nothing new; the gate stays open on a settings failure and the
   server refuses with a clear message.
6. **Settings still loading**: the visibility camera's shutter is held while settings load (round 3 narrowed this to
   last-known-TRUE reps, ≤ 5 s — see re-audit fix 4). (KYC: the board photo is
   steps away from the first screen and always records a fix.)
7. **Visibility freshness** (switch-on only): new photo fixes, GPS values and `captureGeo` must be ≤ 60 min old /
   ≤ 10 min "future" (same window and same `clientNow` clock rule as KYC). Too old → "the location on "X" is too old —
   retake".
8. **Photo fix budget** (switch-on only, non-precise path): 20 s timeout + cached fix ≤ 30 s, matching the gate.
   Switch-off tenants keep `{ enableHighAccuracy, timeout: 10 s }`.
9. **Revoked mid-check**: a check superseded while in flight (e.g. permission revoked) now returns null, so a submit
   never proceeds on a fix taken before the revoke.

## Release-gate review fixes (2026-11-19)

- **KYC wizard stays mounted** behind the guide (hidden), so typed fields, the signature canvas and photos survive a
  block at submit / a permission change (before: the wizard unmounted, the canvas was destroyed while `hasSigned`
  stayed true → a BLANK consent signature could be sent). The camera overlay is closed while the guide shows. On gate
  tenants a submit also checks the signature canvas has ink (`lib/signature-canvas.ts`); an empty pad resets to
  "Signature required" and nothing is sent. (This canvas check runs only on gate tenants — Deoleo unchanged.)
- **Visibility server rule** (`visibility-location.helper.ts`): every NEW location-tagged photo in THIS request needs a
  real fix; carried-forward photos never cause a refusal; the request needs ≥ 1 fresh fix — a new tagged photo's, a
  GPS_POINT sent in this request, or the phone's submit-time `captureGeo` (new optional field on submit / resubmit,
  sent by the capture sheet from its submit-time check). No fresh fix + a form with no location field → "This form
  has no location field — ask Gifsy to add one".
- **Android app-level block**: geolocation code 1 while the SITE permission reads granted → reason `device` → guide
  "Settings → Apps → Chrome → Permissions → Location → Allow" + phone Location on (iPhone / desktop equivalents).
- **Digest**: the Location section is loaded and shown only for switch-on tenants; blocked attempts are counted by
  `metadata.clientId` (same key as the report).
- **Re-KYC stale geo**: with the switch on the API refuses a board-photo fix whose `ts` is older than **60 minutes**
  (or more than 10 min in the future, or missing) — "take a fresh board photo location". The review suggested ~15 min;
  60 was chosen because a full KYC (address step → bank → signature) often takes longer than 15 min after the board
  photo, and the target is a pre-filled fix from an EARLIER submission (days old). Tunable: `BOARD_FIX_MAX_AGE_MS`.
  The phone clears a pre-filled board-photo fix on gate tenants so the rep re-acquires it (Retry location).
- **Submit-time check UX**: buttons read "Checking location…" (KYC) / a "Checking location…" status line (visibility);
  the check reuses a browser-cached fix up to 30 s old. "Test again" keeps the guide on screen (button "Checking…",
  `aria-disabled` so focus stays), announces "Still no location" via a live region, and shows a visible note.
- **Never-called-back guard**: 20 s request timeout + 25 s while a permission prompt may be open (45 s), + 5 s when the
  site permission is already granted.
- **Photo with no fix**: "Couldn't get a location for this photo — move to open sky and retake." The uploaded file is
  NOT deleted — there is no delete endpoint for sales media (same as today's accuracy-cap rejection); it stays an
  unreferenced object in the media bucket.
- **Features fetch failure**: the gate stays open on the phone (the server still refuses). (The note added in the
  review round was removed after the audit — see audit fix 5.)
- LOW: 0,0 is never a fix (phone + server); the report's roster reads run inside its statement-timeout transaction; the
  visibility form's live cameras are closed while the guide shows; Chrome wording "Permissions → turn Location on".

## Owner decisions (2026-11-18)

1. "No location, no use" applies to **KYC and visibility capture only** (not the rest of the sales app). A rep cannot
   START or SUBMIT either until (a) the site's location permission is granted AND (b) a real GPS fix arrives.
2. When blocked: a full-panel guide for the rep's phone/browser with a **Test again** button. Honest wording.
3. Per-tenant setting, ON for Bajaj, OFF for Deoleo. The API refuses a submission without a valid fix when the setting
   is on. Today's fence rules are unchanged (more than 200 m outside = blocked; outlet without coordinates = allowed
   but flagged).
4. A Location Report (same access as the Usage Report) and a Daily Ops Digest line.

## Owner decision 2026-11-21 — location required ON BY DEFAULT (⚠️ platform-wide, approved; in build)

- Location required becomes the **default for every client**, incl. **Deoleo** and every new client. The console
  switch becomes an **emergency OFF**. Branch `feat/require-location-default` (in build, local; not on staging/prod).
  Supersedes decision 3 above ("OFF for Deoleo") once it ships.
- **What changes for Deoleo:** reps need a phone location (permission + a real fix) for **KYC and visibility
  capture**. Deoleo is **NOT distance-blocked**: the 200 m blocking is a separate setting —
  - KYC blocks outside 200 m only under `outletMasterGeo` (Deoleo: absent);
  - visibility blocks only under `outletMasterGeo` OR the tenant's own `visibilityConfig.geoFence.enabled` + radius;
  - `requireLocation` itself only requires a fix, and records `LOCATION_FENCE_BLOCK` audit rows where a fence already
    blocks.
- **Recommended:** no heads-up needed (owner 2026-11-21: reps already keep location on).

## Staging test 2026-11-21 (server side, Bajaj staging)

Rep `SO` (Bajaj staging), outlet **50727096 A.K Department** (the test capture was left on staging):
- photo with no location → **400** "Location is required … No location on: 'Window 1'";
- no GPS at all → **400** field required;
- photo + visit with location → **accepted** (`SUBMITTED`).

Not exercised: the rep UI and real-phone GPS (the capture form is camera-only and the test browser has no camera) —
covered by the unit tests listed below.

## The setting — `clients.features.requireLocation`

- A new explicit BEHAVIOUR flag (not a reuse of `outletMasterGeo` — the two are independent: the fence needs outlet
  coordinates; the gate needs a fix). **From `feat/require-location-default` (default ON): absent / `true` = ON; only an
  explicit `false` = OFF.** Superseded rule (still the shipped prod code until that deploy): absent / `false` = OFF, only
  a real boolean `true` turns it on. The console PATCH refuses a non-boolean, like every behaviour flag.
- Read by: `api/src/common/location-gate.helper.ts` (`isLocationRequiredFor` — ON only for `SALES_*` callers; partner
  self-enrollment and admins are never gated), the KYC create path, the visibility capture path, the report (setting
  state), the digest (which tenants show the line); FE via `/api/sales/me` → `normalizeFeatures` → `requireLocation`.

### How to switch it on for a tenant (owner / GIFSY admin — Claude does NOT write staging/prod data)

> Since default ON (2026-11-21) this is only needed to turn a tenant back ON after an emergency off; the emergency off
> itself is the same switch turned OFF (stores an explicit `false`).

1. Gifsy console → **Clients** → open the tenant (e.g. Bajaj) → section **Behaviour flags**.
2. Switch on **"Require location for KYC and visibility capture"**. A confirmation lists what changes; confirm.
   (Same `PATCH /api/gifsy/clients/:slug { features: { requireLocation: true } }` path as every behaviour flag —
   GIFSY_ADMIN + `tenancy:write`, audited per key; every other stored flag is kept.)
3. Reps pick it up the next time the KYC page / capture sheet loads (features are read on page load). Switching it
   off takes effect the same way.
4. Recommended order for Bajaj: deploy → switch on in **staging** → check on an Android phone and an iPhone (allow /
   deny / Location off / Test again) → switch on in **prod**.

No in-app Help guide: switching it on is one toggle.

## Phone side (platform)

- `src/lib/location-gate.ts` — `checkLocation()`: no geolocation → `unsupported`; not https → `insecure`; Permissions
  API says `denied` → `denied` **without asking** (the browser would not prompt anyway); otherwise one
  `getCurrentPosition({ enableHighAccuracy: true, timeout: 20 s, maximumAge: 30 s })` → OK with a valid fix, or
  `denied` (code 1) / `unavailable` (code 2) / `timeout` (code 3). A garbage fix (NaN / out of range) = `unavailable`.
  Never rejects; a 5 s guard covers browsers that never call back.
  **Honest limit:** a browser cannot read the phone's Location switch — "Location off" shows up as no fix
  (`unavailable` / `timeout`). Older Safari has no Permissions API → we rely on the request result. Both are stated
  in the guide footnote.
- `detectLocationPlatform()` → `android` / `ios-safari` / `ios-app` (home-screen app) / `desktop`; `locationGuide()`
  gives the steps per platform × reason (Android: site settings → Location → Allow; device Location + Google Location
  Accuracy; installed app uses Chrome's site setting. iPhone: Settings → Privacy & Security → Location Services → On →
  Safari Websites → "While Using the App" + Precise Location; Safari "aA" → Website Settings → Location; installed app:
  same Safari Websites setting, then close and reopen. Desktop: address-bar site info → Location → Allow; Windows /
  Mac location services).
- `src/lib/use-location-gate.ts` — OFF → does nothing at all (no permission query, no geolocation call, no listener).
  ON → checks on mount ("checking" → "ok" | "blocked"), re-checks when the browser reports a permission change,
  `recheck()` for **Test again**, `recheck({ quiet: true })` for the submit-time check (page stays as-is unless it
  fails).
- `src/components/location/LocationGatePanel.tsx` — "Checking your location…" (polite live region), or the guide:
  heading takes focus, numbered steps, footnote, **Test again**.
- **KYC** (`app/sales/kyc/new/page.tsx`): while blocking, the wizard is replaced by the panel (with a back link to the
  KYC list); wizard state lives in the page, so nothing typed is lost. `handleSubmit` runs a quiet re-check before
  anything is sent. The OTP / done steps (after submission) are never gated. The existing board-photo / payment
  location requirements are unchanged.
- **Visibility** (`app/sales/visibility/VisibilityCaptureSheet.tsx`): the panel shows above the form, the form area is
  HIDDEN but stays mounted (photos already taken are kept); submit re-checks first and is not sent on failure.
  `VisibilityCaptureForm` gets `requireLocation`: a location-tagged photo taken with no fix is NOT kept ("No location
  was captured — location is required here…"), and a submit-time GPS fill with no fix stops the submit. OFF → exactly
  as before (photo kept "saved without location", flagged by the server).
- No network request is added (geolocation / Permissions API are on-device) → nothing needs `X-Background`.

## Server side (api)

- **KYC** (`kyc.service.ts` `create`): when ON for a sales caller, `boardPhotoGeo` must be a valid fix
  (`isValidGeo`) → else 400 `LOCATION_REQUIRED_KYC_MESSAGE`, before any write. Board photo = the fence subject and the
  report's KYC location. (The payment-step location stays a phone-side requirement only.)
- **Visibility** (`visibility-capture.service.ts` `persistCapture` + `visibility-location.helper.ts`): when ON, every
  location-tagged photo submitted NOW (CAMERA with `geoFenceRequired` or `geotag`, with a key) must carry a valid fix;
  photos carried forward unchanged on a partial re-capture are not re-checked; a GPS_POINT-only form needs one valid
  point; a form with **no location field at all** is refused with "ask Gifsy to add a location to the form" (never
  silently accepted). 400 before any write.
- **Blocked outside the fence**: when ON, every "more than 200 m from the outlet" refusal (KYC and visibility) writes
  ONE `AuditLog` row — action `REJECT`, entityType `LOCATION_FENCE_BLOCK`, entityId = outlet id, actor = the rep,
  metadata `{ flow, clientId, distanceM, accuracyM }` — best-effort (a failed write is logged, the rep still gets the
  same message). Not recorded for tenants with the setting OFF, and never before this shipped.
- Unchanged: the fence itself (200 m, accuracy buffer, coordinates-missing → unverifiable), every OFF tenant.
- No schema change, no migration.

## Location Report

- **Page** `/admin/reports/location` (listed on `/admin/reports`, Engagement — only for switch-on tenants; the API answers 403 for others). **API**
  `GET /v1/reports/location-compliance?from&to&role&region&sort&page&pageSize[&format=xlsx]` —
  `@Roles('GIFSY_ADMIN','MIS_USER','CLIENT_ADMIN')` + `reports:read`, exactly the Usage Report's gate; page permission
  inherits `/admin/reports` (`reports:read`). IST dates inclusive, default last 30 days, max 366.
- **Scope:** the caller's JWT `clientId`. Reps = the tenant's `SALES_*` users (incl. deactivated — their past work
  counts); every source joins through those ids AND re-checks the tenant where the row has it.
- **Builder** `api/src/reports/location/location-compliance-report.ts`: reads features + `visibilityConfig` (is the
  visibility fence on?), the reps, their assignments (region), then ONE SQL (`GROUPING SETS` → per-rep rows + one
  totals row, so medians of the filtered population are real medians) in its own transaction with a 20 s statement
  timeout (timeout / pool busy → clear 503). Proven against real Postgres (PGlite) in the spec.
- **Columns:** KYCs (by `submittedAt`, filed by the rep) · visibility captures (every submission incl. re-captures, by
  `createdAt`) · no GPS · accuracy worse than 50 m · flagged unverifiable (KYC `geoFenceStatus = UNVERIFIABLE` —
  recorded on outlet-coordinate-fence tenants only; visibility `geoFenceOk` NULL counted only when the tenant's fence
  is on) · blocked outside fence (the audit rows above) · median accuracy (all fixes) · median KYC lock time
  (`geoLockMs`, outlet-coordinate-fence tenants only). Rows = reps with any of these in the range.
- **Filters:** role, region (employee-record region, else directly-assigned outlets' states — same rule as Usage),
  sort (most issues / most captures / name). Totals follow the filters.
- **Excel** export kind `location-compliance` (light → streams): "Location" sheet (rows + TOTAL row) + "Blocked
  attempts" sheet + "About" sheet (setting state, every column rule, filters). 0 rows → 404 "0 reps matched these
  filters." One `AuditLog` (EXPORT / LOCATION_COMPLIANCE_REPORT) before any byte (names + mobiles leave the system).
- **"Blocked attempts" sheet** (owner-approved 2026-12-29, PLATFORM-WIDE, additive — every tenant incl. Deoleo): ONE
  ROW PER `LOCATION_FENCE_BLOCK` audit row, newest first — Date & time (IST, `YYYY-MM-DD HH:mm`) · Outlet ID
  (`outletCode`; the raw outlet id when the outlet isn't in the tenant) · Outlet name · Sales rep name · Rep role ·
  Type (KYC / Visibility) · Distance from outlet (km, 2 decimals, numeric — owner 2026-12-29: a far-off fix read as
  "1,654,598 m") · GPS accuracy (m). About/notes say blocked attempts are "recorded from 19 Nov 2026 onwards" (the
  prod ship date of the fence-block audit row). **No phone numbers.** No employee-ID column
  (the report has no employee-ID resolver). **Parity:** the list SQL (`locationBlockedListSql`) uses the SAME
  where-clause (`blockedWhereSql` — tenant via `metadata.clientId`, the filtered rep ids, the IST bounds) as the
  count, runs in the SAME transaction on the SAME rep population (role/region filters), so rows per rep = that rep's
  "Blocked outside fence" (spec asserts it against real Postgres). Outlet name/code come from a LEFT JOIN pinned to
  the tenant (another tenant's outlet never leaks a name; the row still lists). **Scale:** one query, capped at
  `LOCATION_BLOCKED_ROW_CAP` (50,000) newest rows; when the range has more, a loud last row says "Showing the newest
  N of M blocked attempts — choose a shorter date range…". Empty range → the sheet holds one row "No blocked attempts
  in this period." Only the Excel path runs the list query (`buildLocationReport(…, { blockedList: true })`); the
  JSON page is unchanged apart from one help line naming the sheet.

## Daily Ops Digest line

- `scheduled-reports.service.ts` `location()` per tenant (7 indexed counts): sales-rep KYCs + visibility submissions
  in the window, without GPS, accuracy worse than 50 m, and recorded fence blocks. Section **"Location"** shown only
  for a tenant with `requireLocation` ON (then also with zeros, plus a "Require location is ON" note and the blocked
  count). Switch-off tenants (Deoleo) never load it (email unchanged). Blocks counted by `metadata.clientId`. Amber
  figures; not an attention bullet. A failed load degrades the run like any section.

## Tests (targeted)

api: `common/location-gate.helper.spec.ts`, `visibility/visibility-location.helper.spec.ts`,
`kyc/kyc.service.spec.ts` (describe `requireLocation`), `visibility/visibility-capture.service.spec.ts`
(describe `requireLocation`), `gifsy/gifsy.service.spec.ts` (requireLocation PATCH), 
`reports/location/location-compliance-report.spec.ts` (incl. real-Postgres SQL), `exports/kinds/round-trip.spec.ts`,
`reports/scheduled/*` (Location line).
platform: `lib/__tests__/location-gate.test.tsx`, `app/sales/kyc/new/__tests__/kyc-location-gate.test.tsx`,
`app/sales/visibility/__tests__/capture-sheet-location-gate.test.tsx`,
`components/visibility/__tests__/capture-form-gps.test.tsx` (CFG-LG), `app/admin/reports/__tests__/location-report.test.tsx`,
`lib/__tests__/tenant-features.test.ts`, `lib/__tests__/route-permissions.test.ts`.

## Not verified / open

- Not exercised on real phones (Android Chrome, iPhone Safari, installed apps): permission prompts, the guide steps'
  exact menu names on the owner's devices, Permissions API `change` events. Bajaj **staging** and **prod** have the
  flag ON (2026-11-21); the server-side staging test passed the same day (above); a real-phone run is still not
  recorded.
- "Not interested" on the KYC page sits behind the gate on the phone (the whole page is gated) but the
  `/kyc/not-interested` API is NOT location-gated (it is not a KYC submission).
- Refusals for "no location" are not recorded (only fence blocks are) — they never create a row, so the report
  cannot count them.
