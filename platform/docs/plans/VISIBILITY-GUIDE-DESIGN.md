# Visibility Guide — FINAL DESIGN (owner-approved 2026-11-29)

⚠️ PLATFORM-WIDE (owner-approved in-session 2026-11-29): new tables + migration; changes to shared visibility review
dialog, rep capture sheet/form, media access check, Visibility Excel export. DORMANT unless a client has an enabled guide
→ Deoleo (and any client without a guide) byte-identical (no `guide` key, nothing rendered, export unchanged).
Base: main `3e6f7931`. Branch `feat/visibility-guide`.
Status: ✅ in prod (part of `c9967185`, verified ~2026-12-03; first reached `main` at `21f06c16` on 2026-11-30).

## 0. Owner decisions
| # | Decision |
|---|---|
| D1 | Display only — never blocks/auto-flags a capture. Reviewer decides (uses existing reject reasons e.g. INCORRECT_POSM). Automatic POSM checking = separate pilot later. |
| D2 | Shown to the AUDITOR (review dialog) AND the REP (capture sheet, before shooting). |
| D2a | **Amended 2026-12-09 (owner; audits r1 + r2 same day):** the rep's top "What to photograph this month" card is REMOVED. **Settle-then-show:** the capture sheet shows ONE short "Loading…" state (`role="status"`, `aria-live="polite"`) and renders the WHOLE form only once `/sales/me` and — if the guide may be on — the guide request have SETTLED (answer, "none" or error), capped at `GUIDE_WAIT_CAP_MS` = 4 s (then the form shows anyway; a later answer fills the boxes). Latched: a Retry never hides the form again. `/sales/me` `visibilityGuideEnabled`: `true` → fetch; `false` or key ABSENT → off (no request, no wait, no flash — Deoleo); explicit `null` / a failed `/sales/me` read → fetch (the route answers "none" for a non-guide client). After that nothing appears or disappears around the camera buttons. **Per camera field** (mapped to a guide photo) `GuidePhotoBox`: plain text, natural height, no scroller — line 1 "Expected: Self Talker — ADHO" + 40 px thumbnail; one line per campaign that can replace THAT photo (D5a) "or: ADHO Abhyanga Snan: Self Talker — ADHO" + thumbnail; text wraps at 360 px; thumbnails are buttons (alt = the line's text) → full-size viewer; a photo without a brand shows its "No guide yet for photo n". **ABOVE the form** (static): "Couldn't load the guide · Retry" (no boxes then); "Guide updated for <month>"; the guide notice — "No guide yet …" when the outlet has no guide photos, every guide photo whose field the OUTLET context hides (`visibleWhen` on `__subProgram__` etc.; NOT a field waiting on a rep answer) or that has no field — "Photo n (not on this form for this outlet)" with expected POSM + image + campaign — campaigns for a photo the outlet's guide doesn't have ("… this outlet's guide has 1 photo, so it doesn't apply here."), "Also valid this month:" campaigns not under any photo, photo-count warnings. Partial re-capture: carried-forward photos count as shown. Editor "Test an outlet" → "The rep sees" renders the boxes for the outlet's applicable photo fields + the notice. **Reviewer (audit r2 #9):** the review dialog strip is a COMPACT text summary ("Expected: Photo 1 Self Talker — ADHO (or ADHO Abhyanga Snan) · Photo 2 …", no thumbnails) + banner / "doesn't apply" / "Also valid" / warnings; each review photo card keeps its full per-photo line with images; the height estimate counts the summary (1.25 rem, 2.5 with a campaign). |
| D3 | Editors: Gifsy admin + client admin. Every change audit-logged. Client-admin edits apply immediately (no approval). **On/off switch = Gifsy ONLY** (owner 2026-11-29): a client admin edits content but never the switch (API 403 "Only Gifsy can switch the guide on or off."; incl. creating the row switched on). |
| D4 | Versioned by month (`validFromMonth`): past months LOCKED (audits keep their rule); current + future months editable. |
| D5 | Campaigns: optional extra POSM with start/end month, state filter (empty = all), shown as an ALTERNATIVE ("Either … OR …"). ~~a campaign POSM can be photographed in place of ANY expected photo~~ → **amended 2026-12-09 by D5a** (per-campaign "Can replace" photo). UI copy never implies an automatic check: "Photo 1: …, or <campaign>" / "(instead of Photo 1)" / "Also valid this month:"; the reviewer decides (D1). |
| D5a | **"Can replace" photo (owner 2026-12-09):** each campaign names the photo it can replace — Photo 1 / Photo 2 / … (1..N = the guide's photo slots) or **Any photo**. Stored as `VisibilityGuideCampaign.replaceSlot Int?` (null = any photo; DB default 1). The resolver adds the campaign alternative ONLY on that slot (every slot for "any"); a campaign whose slot is beyond the outlet's photo count sits on no slot but STAYS in the top-level list, and the rep notice + reviewer strip say "<campaign> can replace Photo 2 — this outlet's guide has 1 photo, so it doesn't apply here." (never a silent drop). **Existing rows → Photo 1** (migration `20261209100000_visibility_guide_campaign_replace_slot`: ADD COLUMN … DEFAULT 1 back-fills every existing row atomically; owner: the live "ADHO Abhyanga Snan" campaign replaces only Photo 1); new campaigns default to Photo 1 in the editor and in the API (field absent on create = 1). Validation: a whole number 1..<guide photo slots> (= max programme-rule photoCount over every version; 2 = the cap when no rule exists yet) or null; only a CHANGED value is validated (server AND editor — an unchanged out-of-range value never blocks e.g. an end-month save; the editor shows it as an amber warning). "End now" + a replaceSlot change in one request saves both; "End now" + a change to a LOCKED field → the same "tried to change: …" 400 as any started-campaign edit. **Lock exception:** `replaceSlot` stays editable on a STARTED campaign (it is display-only — the owner must be able to fix the live one); audited + cache-busted like every campaign field. Reviewer strip, per-photo lines, rep form and the Excel "Expected POSM" columns all follow the same per-slot rule. |
| D6 | Programmes are admin-configurable: any programme/sub-programme can have a rule (Unnati, SAMT Privilege, SAMT Elite, Unnati Lite, TOT, …). ANYTHING not configured (programme, state, brand, image) shows "No guide yet" — never blank, never guessed. |
| D7 | Missing reference image (e.g. CNO Green Self Talker) → text shown + "No reference image yet". |
| D8 | Bajaj guide starts **Dec 2026** (no Nov version; Abhyanga Snan campaign NOT loaded). |
| D9 | Bajaj photo fields "Window 1/2" renamed "Photo 1/2" (Gifsy form edit, no code; done at seed time). |
| D10 | "Expected POSM" column added to the Visibility Excel export IN THIS BUILD (guide-enabled clients only). |
| D11 | Bajaj mapping: Unnati → Window (1 brand); SAMT Elite → Self Talker (1 brand); SAMT Privilege → Self Talker × 2 brands (Brand 1 photo 1, Brand 2 photo 2). |

## 1. Real model (verified by the design investigation)
- `visibilityConfig` = one JSON ProgramSetting per tenant (whole-replace), no versioning → guide lives in NEW tables.
- Bajaj capture form: photo fields `wtk11hn` ("Window 1", all outlets) and `np9d0cc` ("Window 2", only sub-program
  Privilege) — matches D11 (Privilege 2 photos, others 1).
- Outlet: `state` required free text; `zone`, `programName`, `programCategory` optional free text. Bajaj values:
  Unnati/Unnati, Unnati/Lite (docs also say "Unnati Lite" — editor reads live values), SAMT/Privilege, SAMT/Elite,
  TOT/TOT (outlet type SSS_TOT).
- Capture `windowKey` = `YYYY-MM-Pn` (IST at submit) → guide month = `windowKey.slice(0,7)` for review; rep = current IST month.
- Review dialog: `VisibilityCaptureQueue.tsx` (~833), data from `adminGetCapture` (GIFSY_ADMIN); "tight" height rule
  must include the guide strip. Rep: `VisibilityCaptureSheet` + shared `VisibilityCaptureForm` (per-photo instruction + sample).
- Media: `visibility-media/<client>/<YYYY-MM>/<uuid>` served via `GET captures/media` (pinned to caller's client);
  `assertSalesMediaAccess` restricts sales users when sales photo view is on → add an exception for the guide folder.
- AuditLog has no client column; follow the visibilityConfig save pattern (entityType + old/new + metadata).
- Client admins already hold `visibility:write`.

## 2. Data model (additive; one migration; `SET lock_timeout='5s'`/RESET; IF NOT EXISTS; no FKs to outlets)
- `VisibilityGuide` { clientId @unique, enabled Boolean, createdAt, updatedAt, updatedById } — guide active iff row
  exists && enabled (Deoleo dormant switch; emergency off).
- `VisibilityGuideVersion` { id, clientId, validFromMonth 'YYYY-MM', grid Json, createdById, updatedById, timestamps;
  @@unique([clientId, validFromMonth]) } — month M uses the version with the greatest validFromMonth ≤ M. Grid = full snapshot:
  ```
  { brands:[{code,name}], posmTypes:[{code:'WINDOW',label:'Window'},{code:'SELF_TALKER',label:'Self Talker'}],
    images:{ '<BRAND>|<POSM>': '<mediaKey>' },
    programmeRules:[{ id, programName?:string, subProgram:string, label, posmType, photoCount:1|2 }],   // D6: any programme
    stateRows:[{ label, zone?, outletStates:string[], brands:{ <ruleId>: string[] /* brand code per photo slot */ } }],
    slotFieldIds?: string[] }   // photo slot n → form photo field id; default = outlet's applicable photo fields in form order
  ```
- `VisibilityGuideCampaign` { id, clientId, name, brandCode?, brandLabel, startMonth, endMonth (inclusive),
  states Json (empty = all), subPrograms Json (empty = all), images Json {WINDOW?, SELF_TALKER?}, archivedAt?,
  replaceSlot Int? (D5a — photo slot it can replace; null = any; DB default 1), createdById, updatedById, timestamps;
  @@index([clientId, startMonth]) } — D5/D5a: alternative to the photo it names (or any photo).
- Locks: version with validFromMonth < current IST month → read-only; campaign started → only endMonth (≥ current
  month) and replaceSlot (D5a, display only) editable or "End now" (endMonth := current month; hidden when it already ends this month); delete only before
  start. Future versions act as drafts (deletable). "Copy to new version from <month>".
- **Current-month version (as built, audit r2 D-F2):** it is live at once, so POST `/versions` with
  validFromMonth = current month and NO copy source → 400 "A version that starts this month must copy an existing
  version (it goes live immediately)." — EXCEPT the client's first version (nothing to copy; an empty first version
  reads exactly like "no version yet"). The editor defaults "Start from" to the LATEST version and drops the
  "An empty guide" option for the current month. DELETE of a current-month version is allowed only while its grid is
  identical (key-order-independent) to the version in effect before it (or an untouched empty first version) — i.e.
  an unchanged copy; once edited it stays.
- Images: `visibility-media/<client>/guide/<YYYY-MM>/<uuid>`; client-side compress to ~1600 px (existing capture compression);
  server checks magic bytes; 5 MB limit.
- Audit: every create/update/delete in the same tx; entityType VISIBILITY_GUIDE | _VERSION | _CAMPAIGN | _IMAGE;
  old/new + metadata {clientId, role, gifsyAssumed, month}. History read by entity ids of the client's guide rows.
- Concurrency: saves send `expectedUpdatedAt`; mismatch → 409 "Someone else just changed this guide — reload".
- `wipe-tenant-data.ts` deletes the 3 tables.

## 3. Resolution (pure shared helper, API + platform mirror)
`resolveExpectedPosm(versions, campaigns, outlet{state, programName, programCategory}, month, applicablePhotoFields)` →
```
{ configured:true, month, versionId, validFromMonth,
  status:'OK'|'NO_VERSION'|'OUTLET_STATE_MISSING'|'STATE_NOT_IN_GUIDE'|'OUTLET_PROGRAMME_MISSING'|'PROGRAMME_NOT_IN_GUIDE'|'BRAND_MISSING',
  message,               // plain words when not OK, e.g. "No guide yet for West Bengal / TOT"
  stateLabel, programmeLabel, posmType,
  slots:[{ slot, fieldId, fieldLabel, expected:{posmLabel, brandCode, brandName, imageKey|null},
           alternatives:[{campaignId, name, posmLabel, brandName, imageKey|null, replaceSlot|null}] }],
  warnings:[] }          // e.g. "Guide expects 2 photos; this capture has 1"
```
- State match: trim, case-insensitive, collapse spaces, "&"≡"and"; a state value may appear in only one row (save rejects dupes).
- Programme match: subProgram first, optional programName guard.
- Brand per slot = stateRows[i].brands[rule.id][slot-1]; image = images[brand|posmType] or null (D7).
- Campaigns active in M matching state/subProgram filters → alternative on the slot named by `replaceSlot` (every slot
  when null — D5a), image by the outlet's posmType. Top-level `campaignAlternatives` (any status) carry `replaceSlot`
  for the "(instead of Photo n)" wording; with a resolved rule, campaigns whose slot exceeds the photo count are dropped.
- Client without enabled guide → helper not called; no `guide` key anywhere. **Tenant gate (as built, D-F3):** every
  guide READ (review detail, rep endpoint, `/sales/me` hint, export) first requires visibility ON (cached effective
  settings) AND capture mode PHOTO_APPROVAL — there is no guide-specific tenant flag (the guide row is the switch), so
  Deoleo (visibility off) never queries `visibility_guides`; a photo-approval tenant without a guide does one
  guide-row read (cached 60 s). Month before first version →
  status NO_VERSION, message "No guide yet for <Mon YYYY> (guide starts <Mon YYYY>)".
- Display-only: never affects approval, eligibility, reports totals.

## 4. API
New `VisibilityGuideController` `/v1/visibility/guide` — GIFSY_ADMIN + CLIENT_ADMIN, pinned to caller's client;
visibility enabled + PHOTO_APPROVAL; reads `visibility:read`, writes `visibility:write`.
| Endpoint | Purpose |
|---|---|
| GET `/` | enabled, versions (validFrom, locked, updatedBy/at), campaigns (+ replaceSlot), current IST month, `photoSlots` (D5a "Can replace" choices) |
| PUT `/settings {enabled}` | on/off — Gifsy operators only (client admin → 403) |
| GET `/versions/:id` | full grid |
| POST `/versions {validFromMonth, copyFromVersionId?}` | validFromMonth ≥ current month; current month needs a copy source unless it is the first version |
| PUT `/versions/:id {grid, expectedUpdatedAt}` | validate brands/types/rules/duplicate states/image keys in own guide folder |
| DELETE `/versions/:id` | future versions; a current-month version only while still an unchanged copy (§2) |
| POST/PUT/DELETE `/campaigns[/:id]` | lock rules above; `replaceSlot` (D5a): int ≥ 1 or null, ≤ guide photo slots; absent on create = 1 |
| POST `/media` (multipart) | upload guide image |
| GET `/outlet-values?versionId=` | in-scope states / programmes / sub-programmes with counts + UNMAPPED states (+ outlet counts) |
| GET `/preview?outletCode=` or `?state=&programName=&subProgram=&month=` | "Test an outlet" |
| GET `/history?page=` | audit rows |
Read paths:
- Reviewer: `adminGetCapture` adds `capture.guide` (capture's month) only when the client has an enabled guide.
- Rep: `GET /v1/visibility/sales/outlets/:outletId/guide` (sales capture roles, same reach check as outlet status, current IST month).
- Cache active versions+campaigns per client 60 s; bust on write.
- `assertSalesMediaAccess`: allow `visibility-media/<client>/guide/`; `captures/media` sends `Cache-Control: private, max-age=86400` for guide keys only.
- D10 Export: Visibility Excel gets "Expected POSM" column(s) per photo (e.g. "Self Talker — ADHO (or: <campaign>)"; "No guide yet …" when not OK) ONLY for guide-enabled clients; others byte-identical. Malformed windowKey → "No guide — capture month unknown".
- **Failure containment (as built, D-F3)** — a failed guide read never breaks its host:
  - review detail: guide omitted + `guideError: true` → the dialog shows a small "Guide couldn't load" note;
  - Excel: the column is KEPT and every cell reads "Guide unavailable" (+ About explains; error logged);
  - rep endpoint: a clean 503 "The guide couldn't load right now — try again." → the sheet's "Couldn't load the guide · Retry";
  - `/sales/me`: `visibilityGuideEnabled: null` (unknown) → the sheet calls the guide endpoint.
- Media: `captures/media` has no size / thumbnail parameter → guide thumbnails fetch the full image with
  `loading="lazy"`; a failed thumbnail shows "Reference image couldn't load · Tap to retry" (retry adds `&r=n`
  cache-buster); the full-size viewer shows the same text on failure.
- Capture keys: `assertMediaKeysOwned` rejects any key with a `..`, `.` or empty path segment (no path tricks around the
  tenant / guide-folder checks); guide-folder keys are never accepted as capture evidence.

## 5. State mapping
Deck labels → outlet states via a per-row multi-select of REAL outlet state values (from `/outlet-values`, with counts);
"Unmapped states" panel lists in-scope states without a row (+ outlet counts) → those outlets show "No guide yet".
Likely: UP + UK → Uttar Pradesh, Uttarakhand; HP + JK → Himachal Pradesh, Jammu and Kashmir (Ladakh?); MH → Maharashtra;
JH → Jharkhand; WB → West Bengal; Orissa → Orissa/Odisha; MP → Madhya Pradesh; CG → Chhattisgarh/"Chattisgarh".
Step 0 (owner-gated read-only query): distinct state × programme × sub-programme counts for in-scope Bajaj outlets (staging + prod).

## 6. Bajaj seed (entered via the editor after deploy, audited; staging first, then prod)
Version validFrom **2026-12** (D8). Rules: Unnati/Unnati → Window×1; SAMT/Elite → Self Talker×1; SAMT/Privilege → Self Talker×2
(Unnati Lite / TOT: admin may add later — until then "No guide yet", D6).
| Rows (zone) | Privilege photo1 / photo2 | Unnati, Elite |
|---|---|---|
| Delhi, UP+UK, Haryana, Punjab, HP+JK (North) | ADHO / CNO Blue | ADHO |
| MH, Gujarat (West) | ADHO / CNO Blue | CNO Blue |
| Bihar, JH (East) | ADHO / CNO Blue | ADHO |
| WB, Orissa, Assam (East) | ADHO / CNO Green | CNO Green |
| Rajasthan, MP (West) | ADHO / CNO Blue | CNO Blue |
| CG (West) | ADHO / CNO Blue | ADHO |
Images (deck): ADHO Window = image1, ADHO Self Talker = image2, CNO Blue Window = image5, CNO Blue Self Talker = image6,
CNO Green Window = image7, CNO Green Self Talker = none (D7). No campaign (D8). slotFieldIds = [wtk11hn, np9d0cc].
Rename form fields to "Photo 1"/"Photo 2" (D9).

## 7. Screens (no new sidebar item)
- Gifsy: 5th tab "Guide" on `/admin/visibility` (Config / Form / Captures / Report / Guide).
- Client admin: "Visibility Reports" page gets tabs Reports | Guide (same `VisibilityGuideEditor`, full content edit)
  — the tab shows once a guide ROW exists (Gifsy created it), ON or OFF; off-state copy "The guide is off — reps don't
  see it. You can still prepare it here."; no switch, instead "Only Gifsy can switch the guide on or off". A failed
  overview check shows "Couldn't check the guide · Retry" (never a silently missing tab).
- Unsaved guard: grid edits, in-flight uploads AND an open campaign form with edits all feed the shared
  `useUnsavedChangesGuard` (tab close, in-app links, browser / Android Back) + the page's tab switch.
- Editor: version picker (locked badges, copy to new version), programme-rules card (add any programme), brand list,
  grid (rows=states, cols=rules × brand dropdown per photo, zone, state multi-select), image cells (brand × POSM upload/replace/thumbnail),
  campaigns card (overlap warning; D5a "Can replace" select Photo 1..N / Any photo — default Photo 1, also on a started
  campaign via "Change end month or photo"; list shows "Can replace: Photo 1"), Unmapped states panel, "Test an outlet" preview, change history.
- Reviewer: under Program/State chips "Expected: Self Talker — ADHO + Self Talker — CNO Blue" with 40 px thumbnails
  (click → full view, Esc closes); ~~campaigns "Either: … OR: …"~~ → a compact text summary naming each photo and the campaign
  that can replace it (D5a/D2a, no thumbnails) + "doesn't apply here" lines; per-photo card its own expected line (by fieldId);
  amber banner when not OK; warning line on count mismatch; counts in the tight height rule.
- Rep (as amended by D2a, 2026-12-09): ~~"What to photograph this month" card above the form~~ — "Loading…" until the
  guide settles (≤ 4 s), then the form with a guide box per mapped camera field (`guide` prop on VisibilityCaptureForm)
  and, above the form, failure "Couldn't load the guide · Retry" (never blank) / "Guide updated for …" / `GuideRepNotice`;
  never blocks capture beyond the 4 s cap. The editor's "Test an outlet" "The rep sees" column renders the same.
  - Per-photo heading: "Photo n" alone when the form field is itself called "Photo n" (trimmed, case-insensitive),
    otherwise "Photo n · <field label>".
  - Layout: ~~while loading / on error the card holds a fixed minimum height (`min-h-[6.5rem]`)~~ — removed with the card
    (D2a): the form appears only once the guide settled, so nothing above or between the camera buttons changes later.
  - Month rollover (D-F6): on visibilitychange → visible, window focus, or submit, a shown guide whose month ≠ the
    current IST month is re-fetched silently (old card stays until the answer lands) and the card says
    "Guide updated for <Mon YYYY>". Never blocks the submit.

## 8. Edge cases
Outlet missing state/programme → amber naming what's missing; capture with fewer photos than the rule → warning;
overlapping campaigns → all listed; review uses the capture's month, rep the current month (sheet re-fetches on open,
and on focus / submit after a month rollover);
programme spelling → editor offers live values; outlet state changed after capture → live value (consistent with D12);
old imported captures before first version → NO_VERSION message; frequency > 1 → all windows of a month share the guide;
visibility off / amount-upload mode → guide routes 403.

## 9. Tests (minimum)
Helper: version by month, normalisation, every status, missing brand/image, campaign spans + filters + per-slot / any-slot
alternative (D5a),
slot→field mapping, count warning, NO_VERSION. Validation: duplicate state, unknown codes, foreign image keys, brand count.
Service: locks, 409, audit in same tx, client-admin pinned (other client → 404), MIS/sales 403 on writes, Gifsy assumed OK.
Integration: adminGetCapture no `guide` key for a client without guide (Deoleo snapshot), present for Bajaj with capture month;
sales guide endpoint reach check; media exception only for guide keys; cache header only guide keys; export column only for
guide-enabled clients (others byte-identical); migration idempotent; wipe script. Platform: editor, reviewer strip, rep card/lines,
client-admin tab. Runtime on staging: Gifsy + client admin edit; reviewer on Privilege/Elite/Unnati/Lite(amber); rep phone.

## 10. Lanes (disjoint files)
- **Step 0** (one agent, commit): contract `api/src/visibility/visibility-guide.types.ts` + `platform/src/lib/visibility-guide-types.ts`
  + pure helper `api/src/visibility/visibility-guide.resolve.ts` (+ platform mirror if needed) + Prisma schema + migration.
- **A** Backend core: guide service + controller + validation, media upload to guide folder (`visibility-media.service.ts` folder option),
  audit, cache, wipe script, module registration.
- **B** Backend read paths + export: `visibility-review.service.ts` (adminGetCapture), `visibility-capture.service.ts` + controller
  (sales guide endpoint), `visibility-admin.controller.ts` (media exception + cache header), Visibility Excel export column (D10).
- **C** Platform editor: `lib/visibility-guide.ts` API client, `components/admin/VisibilityGuideEditor*.tsx`, tab wiring in
  `app/admin/visibility/page.tsx` + `app/admin/visibility-reports/page.tsx`.
- **D** Platform display: `components/visibility/GuideExpectation.tsx`, `VisibilityCaptureQueue.tsx`, `VisibilityCaptureSheet.tsx`,
  `VisibilityCaptureForm.tsx`.
Close-out (coordinator): full gates, DUAL audit (tenant isolation + media access), UI/UX audit, staging per role + phone,
Bajaj seed on staging, docs (this file, VISIBILITY-POSM-DESIGN §19, DOCS-INDEX, RESUME).
