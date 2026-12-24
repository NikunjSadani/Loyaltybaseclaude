# Scratch-Card Module — Plan, Decisions & Status (LIVING DOCUMENT)

> **Read this first for any scratch-card work.** Updated at the end of every step. Owner decides every
> trade-off — this doc lists options; nothing marked "OPEN" may be built until the owner decides it.
> Timelines are in **hours of Claude's (orchestrator + sub-agents) wall-clock time**, not human days.
>
> Branch / worktree: `feat/scratch-cards` at `.claude/worktrees/scratch-cards` (from `origin/develop` `21f06c16`).
> Reference for what we are porting: the inherited app `NikunjSadani/vibrant-fire-canvas`, handover docs in its
> `docs/` (README, ARCHITECTURE, FLOWS, KNOWN-ISSUES, OPERATIONS) — local copy `C:\Users\nikun\vibrant-fire-canvas\docs\`.

---

## 0. Status

| Workstream | Now | Pending | Hours left (est.) |
|---|---|---|---|
| Discovery (old app + Loyaltybase + owner's deck/videos) | ✅ done 2026-11-30 | — | 0 |
| Decisions (§2/§3) | ✅ D1–D25 + OQ-1…OQ-11 decided 2026-11-30 | **OQ-12…OQ-14** (design v2 §11); inputs I2–I8 from Pladis | owner time |
| ⏸ **RESUME HERE (2026-12-15)** | **`develop` = `456aaf0b` (pushed 2026-12-15, deploying to staging)** adds `amountNumber` (`3f656b0c`), the "one redemption per outlet" switch (`2fa0d563`, OFF everywhere) and Gifsy edit/delete of an unpaid redemption (`766ad387`, migration `20261215100000_scratch_redemption_delete_edit`) + the same-key reveal race fix — decisions in §2 (2026-12-15 rows). | After deploy: switch once-per-outlet ON for Pladis staging + runtime-verify delete / edit mobile / edit outlet; finish the WATEST WhatsApp test (approve the ₹10 card once the owner scratches it, then switch WATEST off); pre-release DB tests before the next develop→main | see row |
| (2026-12-08 state, still valid below the 12-15 row) | **Pladis batch `fc174e6b` LIVE ON STAGING** (`develop`; verified per role on staging — **8/8 PASS**). Contains: MIS "Can approve scratch cards" right (Approver access screen); Card history (Cards + All actions tabs; managers see only their team); head office Outlet list, Employee hierarchy and Downloads (no loyalty menus, "← Back to scratch cards"); Gifsy "Scratch cards" admin link; no WhatsApp/SMS delivery status for sales; resend on WhatsApp / SMS / both; the two Pladis switches; 194R carry-over for no-ID outlets (Gifsy "Same shop as…" / "Undo wrong ID"); bulk allocation by Excel (background run, result on Downloads). **6 additive migrations:** `20261207100000_scratch_approver_grants`, `20261207120000_scratch_card_history_idx`, `20261207140000_scratch_outlet_beats_isr_mapping`, `20261208100000_scratch_outlet_tds_same_as`, `20261208120000_scratch_outlet_name_keys`, `20261208140000_scratch_allocation_bulk_key_unique`. **Both Pladis switches ("Hide the tier from reps and outlets", "Outlet beats + ISR mapping") are OFF everywhere.** **Prod-ready from the scratch side.** Prod still = scratch code dormant (flag off, edge worker not deployed, no Pladis tenant on prod). UAT guide: `platform/docs/SCRATCH-CARD-UAT-GUIDE.md` (Word copy v5). **Owner decisions 2026-12-07/08:** (1) head office (or Gifsy) may let any number of MIS users approve, per person; turning it off waits for a decision already being saved; (2) Card history = the old screen, two tabs; HO / Gifsy / MIS / sales managers, not the lowest rep; sales see only their team; (3) head office of a scratch-only client may open Employee hierarchy + Downloads (no loyalty menus) and maintains the outlet list itself; (4) no WhatsApp/SMS delivery status for sales; resend by channel; (5) two per-client switches, Gifsy-only, default OFF — hide the tier from ISR + outlet; outlet beats + ISR mapping; (6) a rep-added outlet = name + beat with a blank ID, mapped to its creator only when the creator is an ISR; (7) 194R for no-ID outlets is recorded at once and carried over to the real ID; closed financial years are never redone (undo too); (8) bulk allocation runs in the background, result on Downloads; rows already given by an earlier bulk file are warned about, not blocked. | Pladis UAT (inputs: email + 3 templates) → prod release with the next `develop` batch (owner go) → Pladis prod go-live (tenant + campaign, edge worker + EDGE_SECRET; separate owner go) | see row |
| (superseded — see the 2026-12-08 RESUME row above) | **PROD = `1231b8d6` (2026-12-05, owner-deployed + verified; scratch code on prod but DORMANT — flag off, edge worker not deployed; Pladis tenant not created on prod).** Prod go-live for Pladis = create the tenant + campaign on prod, deploy the edge worker + EDGE_SECRET (SCRATCH-RELEASE-NOTES.md, separate owner go), after Pladis UAT. | Phase 1a + 1b on staging `16951e27` (+ cache-leak fix). **2026-12-04: screen-driven pass of every page × role (desktop + phone) DONE on staging + independent UI/UX review + 4 parallel fix streams + DUAL audit → all fixed — PUSHED + LIVE ON STAGING `a8f5ceae` (2026-12-04; full gates 11,701 api tests; migration `20261204100000_scratch_request_keys` applied by gifsy-migrate-staging). Staging-verified: card-create same key ×2 concurrent ⇒ 1 batch (pool +1), repeat ⇒ alreadyCreated, different lines ⇒ 409; outlet reveal same key ⇒ same card, other key ⇒ none, bad key ⇒ 400; 375 px ZNM pages 0 elements past the edge (dashboard was 40); dashboard amber "Redemptions to check" + Transactions "Flagged to check only"; Enter works on redeem; "Verified" label; success box in view; Gifsy header shows Pladis India** (see the 2026-12-04 row in §2). Owner decision 2026-12-04: request keys for outlet reveal + card creation (additive scratch-only migration `20261204100000_scratch_request_keys`). Waiting on Pladis inputs (email + 3 templates in `C:\Users\nikun\Pladis-UAT-inputs\`) | Pladis UAT → prod release (owner go; must include the cache-leak fix) | see row |
| (superseded — see the 2026-12-03 RESUME row above) | Phase 1a LIVE ON STAGING `3261334a`; Phase 1b not yet built (history) | — | — |
| Phase 0 — env + design (history) | ✅ done 2026-11-30 | **P0.1 ✅** own `node_modules` (clean `npm ci`, NOT junction-linked), local DB **`gifsy_scratch_dev` on laptop Postgres :55432** (URL in gitignored `api/.env`; superuser password from the 2026-11-16 scratch file `local-pg.txt`), all **150 migrations applied** via `prisma migrate deploy`, Prisma client generated locally. **P0.2:** design drafted; owner answered every OQ; design being updated, then an independent design review | ~1.5 |
| (superseded — see the late 2026-12-01 RESUME row above) | Phase 1a on `develop`/staging = `4cdcfad9` (NOT prod; worker NOT deployed). Staging walkthrough done up to redemption (see §2 2026-12-01 STAGING row): regression ✅, `pladisindia` + test data + campaign PLUAT1 LIVE on staging. Open: zone-source decision, delivery-status decision, outlet-link scratch step on staging, gradient fix (local, uncommitted, needs a test) | owner decisions → fixes → gates → push batch → Q5 Pladis UAT | ≈ 3 elapsed / ≈ 3 agent (this pass) |
| Phase 1a — pilot core (history) | 🔵 **F1 ✅ committed `0f032ed3`** (local, not pushed; 110 tests + both compile gates re-run by Claude: green). Lanes running: A = F1 follow-up + W1, B = F3 ⚠️ (approved), C = W2 | then W3→W5 (lane D), W4, W6, W7, Q1–Q6. F5 console toggle ⚠️ (approved) building | **Phase 0 + 1a ≈ 65h wall-clock** incl. 20% buffer; **93.5 agent-hours** — design v3 §10 is the single source for task hours |
| Phase 1b — before first payout | ⏳ not started | after 1a | **≈ 37h wall-clock** (40 agent-hours in parallel lanes, incl. buffer; B5 = B5a shared register change + B5b scratch recorder — no "checkpoint" any more) |
| Phase 2 — incremental | ⏳ backlog | after go-live | per item (§5) |

(The rows below the RESUME row are history; the 2026-12-15 RESUME row is current, read with the 2026-12-08 row under it.)

---

## 1. Goal and context

- **Product:** digital scratch-card cash-back for trade/channel partners. Gifsy creates cards per tier
  ("club") → cards are allocated down the client's sales hierarchy → a rep redeems cards to an outlet
  (outlet-mobile OTP, cases sold → club + card count) → outlet opens a WhatsApp link, gives UPI, scratches →
  client HO approves → Gifsy pays by UPI and records the result.
- **Why Loyaltybase:** multi-tenant, server-enforced rules, OTP/WhatsApp/MSG91, hierarchy, uploads,
  staging/prod and test harness already exist. The inherited app is browser-only Firebase with critical
  security gaps (shared password `hello123`, no server rules) — see its `KNOWN-ISSUES.md`.
- **Clients:**
  1. **Urgent client** — pilot target ~11–12 Dec 2026, go-live right after. (Name / scratch-only? → I1.)
  2. **February client** — scratch module campaign, live from Feb 2027.
  3. **Scratch-only clients in general** — must see nothing but the scratch module.
- **Old app status:** still live for Bajaj — hosting in Firebase project `bajajscratchcard`, but its LIVE DATA is in
  project **`scratch-card-redemption`**. QPS (c01) **stopped by the owner 2026-12-01** via Firestore (in
  `scratch-card-redemption`) `bajaj/c01/appconfig/redeemption.status = false` (boolean); SPL (c02) still running.

## 2. Decided (log)

| Date | Decision | By |
|---|---|---|
| 2026-11-30 | Build the scratch module **inside Loyaltybase**, phased (1a pilot core → 1b before first payout → 2 incremental). Not a hardened copy of the old app | Owner |
| 2026-11-30 | Use Loyaltybase's **existing 6-rung hierarchy** (XSR→SO→ASM→RSM→ZNM→NSM). **VSR = XSR.** **ZTMSE deferred to Phase 2** | Owner |
| 2026-11-30 | Non-KYC outlets go in a **scratch outlet list modelled on Scheme Management's roster** (`SchemeOutlet`: supplied outlet ID + name + optional link to a KYC'd outlet/partner). Exact shape → D4–D7 | Owner (direction); details open |
| 2026-11-30 | Work continues in the original Claude session; this doc is the source of truth | Owner |
| 2026-11-30 | Wanted: campaign start/end dates; unclaimed-link filtered download + WhatsApp resend. Not wanted: budget alerts | Owner |
| 2026-11-30 | **D1′** Card value drawn **on the server at link-share** (when the rep submits the redemption and the transaction is created); stored, never re-rolled, never sent to the browser before reveal | Owner |
| 2026-11-30 | **D2′** Mix kept at **campaign + zone**: exact campaign pool per club; each draw balances the redeeming rep's zone toward the target ratio | Owner |
| 2026-11-30 | **D3** Unique card number per card (as today) | Owner |
| 2026-11-30 | **D22′** Phase 1a: separate `/scratch` portal + hide other menus for scratch-only clients (⚠️ small shared FE change); Phase 2: global server guard | Owner |
| 2026-11-30 | **D4** Outlet identity (mobile binding, UPI uniqueness) is **per campaign**, as in the old app | Owner |
| 2026-11-30 | **D11b** HO may approve **any time after link-share** (before outlet UPI/scratch). Build rule: approval status and outlet progress are separate fields — the outlet's scratch can never overwrite an approval; payout still needs a UPI ID | Owner |
| 2026-11-30 | **D5** Outlet IDs match **ignoring case** | Owner |
| 2026-11-30 | **D6** Unknown outlet IDs are **allowed**, created on the spot and **marked "not in list"** in reports | Owner |
| 2026-11-30 | **D7** Outlet name auto-filled (locked) from the upload when present, else rep types it; **name is optional** | Owner |
| 2026-11-30 | **Pay-gate** A card goes into the payment file when **approved + UPI ID present** (scratching not required) | Owner |
| 2026-11-30 | **D9** HO approver = existing **CLIENT_ADMIN** role (no shared role change) | Owner |
| 2026-11-30 | **D10** **Every hierarchy level** holding cards can redeem (as today) | Owner |
| 2026-11-30 | **D11** Approval **per card** (as today); Excel bulk approve in 1b | Owner |
| 2026-11-30 | **D8** Phase 1a: **Gifsy only** creates stock and configures campaigns (simple form) | Owner |
| 2026-11-30 | **D12** Rejected cards **stay used** (as today) | Owner |
| 2026-11-30 | **D13** Caps: max cards per club checked **per outlet and per mobile** (as today); no extra per-mobile cap | Owner |
| 2026-11-30 | **D14** Switch-off / end date **stops everything outlet-facing and new links**, including pending outlet claims (as today). Back office continues — see **OQ-9**; allocation/retrieval after close → **OQ-14** | Owner |
| 2026-11-30 | **D15** Outlet link valid **until campaign end** (or switch-off) | Owner |
| 2026-11-30 | **D16** Outlet page always shows **6 cards**, outlet scratches up to N (as today). Build rule: campaign setup must reject a club cap above 6 (the old app broke when N > 6) | Owner |
| 2026-11-30 | **D17′** TDS: **record scratch prizes into 194R in Phase 1b — when PAID (see OQ-5/OQ-5b)**; apply the client's own method (deduct or gross-up, per tenant) in **Phase 2**. First payouts go out without deduction | Owner |
| 2026-11-30 | **D20** Message templates stored in the **scratch campaign settings** and sent directly by the module (no shared templates-panel change) | Owner |
| 2026-11-30 | **D23** Outlet-page gradient colours stored in the **scratch campaign settings** (no shared branding change) | Owner |
| 2026-11-30 | **D21′** New OTP purpose label **"scratch outlet"** ⚠️ (additive enum value; approved under D25) | Owner |
| 2026-11-30 | **D25 ⚠️ PLATFORM-WIDE APPROVED (explicit, in session):** (1) `/scratch` portal + post-login landing for scratch-only clients + hiding other menus for them; (2) public outlet pages allowed through the edge proxy + session-expiry handler exclusion; (3) new OTP purpose "scratch outlet". All behind a client setting; Deoleo/Bajaj unchanged; regression-tested. **Building approved — pushing still needs a separate OK.** Non-user SMS sender lives inside the scratch module (not shared) | Owner |
| 2026-11-30 | **D24** Staff portal built from **Loyaltybase's own UI components, restyled** to match the videos (~90% look, one component set; ≈ +4h). Outlet microsite still ported near pixel-identical | Owner |
| 2026-11-30 | **Local DB:** laptop's test-only Postgres (`postgresql-x64-15`, :55432), database `gifsy_scratch_dev` — faster, no load on the shared dev server; no new instance anywhere (staging/prod get scratch tables via normal migrations) | Owner |
| 2026-11-30 | **OQ-3** Only reps holding allocated cards can redeem — no redemption straight from the central pool | Owner |
| 2026-11-30 | **OQ-6** "Approved" and "credited" outlet messages: **one per redemption** (total amount) | Owner |
| 2026-11-30 | **OQ-2′** Retrieval: cards land with the **retrieving manager**; recorded as a reverse movement through every level in between, so every level's counts drop (same outcome as the old app) | Owner |
| 2026-11-30 | **OQ-7** Resend issues a **new link**; the previous link stops working (only a hash of the token is stored) | Owner |
| 2026-11-30 | **OQ-8** Outlet ID format check is **set per campaign** by Gifsy | Owner |
| 2026-11-30 | **OQ-9** After switch-off / end date, **HO approvals and payouts continue** for already-redeemed cards | Owner |
| 2026-11-30 | **OQ-4** Campaign/stock setup by **Gifsy admins only** (no new staff permission) | Owner |
| 2026-11-30 | **OQ-5** 194R: each **paid** prize is written into the existing **off-portal payments register** (already feeds 194R by outlet code; no shared tax-code change). **OQ-5b:** counts **when paid** | Owner |
| 2026-11-30 | **OQ-10** Client **MIS users get read-only** scratch reports/exports | Owner |
| 2026-11-30 | **OQ-1** Pladis client ID = **`pladisindia`** (prod `pladisindia.gifsy.in`, staging `uat-pladisindia.gifsy.in`) | Owner |
| 2026-11-30 | **OQ-11** Card number = **client prefix + 8 random characters** without look-alikes (e.g. `PL-7K3M9Q2X`), unique in the database | Owner |
| 2026-11-30 | **SMS link domain:** web address fixed now as **`pladisindia.gifsy.in`** and registered with the SMS templates (DLT requires the link domain); changing it later means re-registering | Owner |
| 2026-11-30 | **Fraud gap (unknown outlets):** accepted for the pilot — HO approves only outlets that have actually transacted in the client's own sales system, so invented outlet IDs don't get paid. "Not in list" flag stays; fraud checks remain Phase 2 | Owner |
| 2026-11-30 | **OQ-12** Owner: SMS DLT link registration is on **gifsy.in**, so `uat-pladisindia.gifsy.in` should be covered too → SMS tested on staging as normal. ⚠️ To confirm with one real staging SMS early (if DLT rejects the subdomain, fall back to WhatsApp-only UAT) | Owner |
| 2026-11-30 | **OQ-13** Retrieval walks back the **original allocation path** (stored at allocation), so counts stay right after hierarchy changes (+1.5h) | Owner |
| 2026-11-30 | **OQ-14** After switch-off/end, **allocation and retrieval are blocked** (changed 2026-12-24, next row) | Owner |
| 2026-12-24 | ⚠️ PLATFORM-WIDE **OQ-14 changed:** head office + Gifsy can allocate and retrieve, by hand or Excel, while a campaign is switched off or not started. Sales team and zonal admins still need it live; ended = closed for everyone; outlets cannot redeem or scratch while off | Owner |
| 2026-11-30 | **Design review (independent, adversarial)** on design v2: **2 BLOCKERS** (B1 194R register write mis-specified — PAN not resolved, INCENTIVE rows freeze GROSS_UP; B2 payout export can double-pay), **9 MAJOR** (M1 MIS landing/menus, M2 WhatsApp sender/link/language, M3 cards stranded on removed reps, M4 rep can bind own mobile to a real outlet, M5 UPI can't be corrected, M6 mutating GETs, M7 stock vs pool total, M8 register void breaks bank-return import, M9 approved/credited message timing), ~12 MINOR. Owner decisions needed on B1, M2, M4, M5, M7, M9 + 3 platform-wide confirmations; the rest are fixes. Est. **+15 agent-hours / ~+6h wall-clock** on 1a+1b | Claude |
| 2026-11-30 | **M2a** All WhatsApp/SMS go from **Gifsy's number** (the global sender). Build check: confirm prod/staging set `MSG91_WHATSAPP_NUMBER` explicitly (the code falls back to Deoleo's number when unset) — read the deploy config, never the secret value | Owner |
| 2026-11-30 | **M2b** Outlet link sent as **text in the message body** (no URL button; no shared sender change) | Owner |
| 2026-11-30 | **B1 ⚠️ PLATFORM-WIDE APPROVED (owner chose the ⚠️ option):** scratch rows in the off-portal register carry **"TDS method pending"** instead of the register's automatic GROSS_UP for incentives, until Phase 2 applies the client's method. Touches the shared register / 194R code (~+3h, dual audit, Deoleo/Bajaj rows unchanged). Plus fix: resolve outlet PAN like the upload service so KYC'd outlets aren't put under no-PAN | Owner |
| 2026-11-30 | **M4** When the outlet list has a mobile for the outlet, the **OTP mobile must match it**; a different mobile is refused with a clear message | Owner |
| 2026-11-30 | **M5** **Gifsy admin can correct an outlet's UPI** — required reason, full audit, blocked while that outlet's cards sit in a payment file being processed (+1.5h) | Owner |
| 2026-11-30 | **M7 → simplifies the design:** Gifsy creates cards by entering **denomination + number of cards per club** (form or **bulk Excel upload**), never percentages. The prize pool IS the created cards, so budget and stock can't differ; the target mix for zone balancing is derived from those counts. (+1h for the card-creation Excel upload) | Owner |
| 2026-11-30 | **M9** The **"approved" message is sent even after campaign close**, including the amount, even if the outlet never scratched | Owner |
| 2026-11-30 | **D1′ scope:** "never before reveal" applies to the **outlet's page**. HO, Gifsy and MIS see amounts; **SALES roles never see unrevealed amounts** on screen. Excel downloads: reps have none — **only the Zonal Head (ZNM) level** gets downloads (amounts masked until revealed) | Owner |
| 2026-11-30 | **Mixed clients' menu entry:** NOT now — no "Scratch cards" entry in the shared admin/sales menus for loyalty+scratch clients; Phase 2 (before the Feb client) | Owner |
| 2026-11-30 | **Shared flag/type additions** (`scratchCards`, `scratchOnly` feature switches; `scratch` portal type in shared login code) — **covered by D25-1** | Owner |
| 2026-11-30 | **Daily Ops Digest:** accept that scratch outlet OTPs inflate its "pre-login OTP" figure (no digest change) | Owner |
| 2026-11-30 | **Module switch off** for a client → **outlet links stop working immediately** (public endpoints check the tenant's `scratchCards` flag) | Owner |
| 2026-11-30 | **Design v3** written (all review findings designed in, each verified against code). Hours: Phase 0+1a **93.5 agent-h → ≈ 65h wall-clock**; 1b **40 agent-h → ≈ 37h wall-clock** (parallel lanes, 20% buffer) | Claude |
| 2026-11-30 | **OQ-15** The prod WhatsApp sender number **is Gifsy's** (code comment calling it "Deoleo-integrated" is just misleading) → fix the comment + set the same number in staging config | Owner |
| 2026-11-30 | **OQ-16** If the landing check fails, show the **retry screen for everyone** (Deoleo/Bajaj users included) | Owner |
| 2026-11-30 | **OQ-17** A card paid after the "credited" message → **no second message**; listed for Gifsy as "paid after credited" | Owner |
| 2026-11-30 | **OQ-19** SALES Excel downloads for **ZNM and NSM** levels (amounts masked until revealed) | Owner |
| 2026-11-30 | **OQ-18** Register row voided outside scratch while card stays PAID → **flag only** ("TDS record voided outside scratch") | Owner |
| 2026-11-30 | **OQ-20** 194R report shows the **higher (client-borne / gross-up) figure, labelled "provisional — method pending"** for pending scratch rows | Owner |
| 2026-11-30 | **⚠️ PLATFORM-WIDE APPROVED — Console toggle:** `scratchCards` + `scratchOnly` become Gifsy-console client switches (backend feature-key lists incl. strict boolean handling + console UI labels), default OFF, so any future scratch client is switched on from the console. Package **F5** (~1h) | Owner |
| 2026-11-30 | **Lane B follow-ups (owner):** #3 **hide the page until the landing check answers** (no loyalty flash for scratch-only users; every admin/sales user waits one quick request) · #4 **⚠️ PLATFORM-WIDE APPROVED:** add `/scratch` to the shared `lib/return-to.ts` list so signed-out deep links survive login · #1 (Gifsy roles skipping the landing check) and #5 (menu highlight) — owner asked for a recommendation / clarification | Owner |
| 2026-11-30 | **Lane B #1** Gifsy roles **skip** the landing check in the admin console (exception to OQ-16; client users unaffected) · **#5** scratch dashboard moves to **`/scratch/dashboard`** (`/scratch` redirects) | Owner |
| 2026-11-30 | **Switch-on:** "approved" and "credited" templates are **warnings, not blockers** (Phase 1b; must be filled before the first approval message) | Owner |
| 2026-11-30 | **Outlet upload:** rows sharing a list mobile are **rejected** (every row of that mobile, with reason) · the rare confirm-time race (mobile bound to another outlet a split second earlier) is **accepted** — redemption refuses it loudly | Owner |
| 2026-11-30 | **W2 committed `05345237`** (36 api + 9 FE tests re-run green). Note: W2 checks the tenant flag inside its service — switch to the shared ScratchFeatureGuard (fix-up) | Claude |
| 2026-11-30 | **W6 committed `47a4ecfe`** (51 api + 72 FE tests re-run green; agent ran 22 runtime checks on local DB). **Contract for W5:** redeem/resend/rotate must mint tokens with `public/link-token.ts` (`mintLinkToken`/`hashLinkToken`) and write `bodyVarsRef.linkTokenHash` so rotated links show REPLACED; rotation resets `publicAttempts`; the messenger must drain QUEUED AMOUNT_REVEALED rows. Trap: parallel `nest build` runs collide (`deleteOutDir`) — sub-agents use `tsc -p tsconfig.build.json --noEmit`, Claude runs `nest build` | Claude |
| 2026-11-30 | **Outlet page:** after close, an outlet that already scratched sees **just "campaign closed"** (no read-only summary) · **two separate checkboxes** (T&C, and consent to pay to this UPI) instead of one combined — W6 fix-up pending | Owner |
| 2026-11-30 | **Fix-ups committed `3b5c5a89`** (230 FE + 58 api tests re-run green) · **W3 committed `9096bb56`** (46 unit + 11 real-Postgres + 12 FE tests re-run green; real-PG test caught + fixed a create/draw deadlock). W5 (redeem + messaging) started | Claude |
| 2026-11-30 | **Card batches** (one form submit or one Excel upload = one batch): a batch can be cancelled **only while the campaign has never been switched on**; after go-live, add cards instead · limits kept: 200 lines/batch, 1,000 Excel rows, 2,00,000 cards/batch, **max ₹1,00,000 per card** · **pool operators = Gifsy admins + client HO admin (CLIENT_ADMIN)** | Owner |
| 2026-11-30 | **Pool → deep allocation** is recorded **through every manager** above the receiver (each manager's counts include it) · **Team redeemed** = cards redeemed by everyone currently below the person (incl. removed reps) — both as built | Owner |
| 2026-11-30 | **Runtime walkthrough #1 (local, API :4100 + FE prod build :3100, seed `scratchdemo`/`loyaltydemo`)** — ✅ Gifsy admin OTP login (fixed test OTP); console shows the two scratch toggles ON for scratchdemo, 17 existing toggles unchanged; brand switch into Scratch Demo; landing API returns `{scratchCards:true, scratchOnly:true}`; setup campaigns API returns `[]`. ❌ `/scratch/setup/campaigns` stuck on "Loading scratch cards…" with a request loop (228 requests) — FE build included W7's in-progress nav changes calling `/scratch/me` (not in that API build); re-run after W7. ⚠️ UI: the phone bottom bar also shows on desktop next to the side menu. Traps: Next **dev** server blocks non-`localhost` hosts (`allowedDevOrigins`) → use `next build && next start` for tenant hosts (no shared config change); stale `api/tsconfig.build.tsbuildinfo` makes `nest build` write nothing — delete it. Seed needs `scripts` excluded in `api/tsconfig.build.json` (uncommitted, build-config only — to confirm with owner) | Claude |
| 2026-11-30 | **W7 committed `39d44ce4`** (398 unit + 36 real-PG + 267 FE tests, both compile gates — re-run green by Claude). Owner: **`api/tsconfig.build.json` exclude `scripts` APPROVED** (explicit, after Claude's recommendation) · **outlet mobile numbers shown in FULL to every staff role** (fix-up: remove the masking) · **Redeem menu shown to every sales user** (as built) | Owner |
| 2026-11-30 | **Runtime walkthrough #2 — PASSED end to end (local, prod builds, real logins with fixed test OTP)**: Gifsy admin → console toggles ON (17 existing unchanged) → brand switch → create campaign (form) → 2 clubs + bands → settings (readiness lists every gap loudly; refuses bad prefix/vars) → 30 cards 70/20/10 (Cards screen shows pool) → switch ON (LIVE). Client admin (scratch-only) → lands `/scratch/dashboard`, scratch menus only; `/admin/dashboard` by URL bounces back. Pool → NORTH XSR1 6 Classic: pool 20→14, every manager NSM→SO received 6/allocated 6. Rep → menu without Allocate; redeem new outlet 54321 ("not in list"), outlet OTP, 5 cases → 2 cards; submit ref SC-QPST-000001; **loud red banner: link NOT delivered (MSG91 not configured)**. Gifsy one-time link → outlet page (phone size): details, UPI ×2, two checkboxes, 6-card grid; **no amount in page or public API before reveal**; scratch #1 → ₹50 (drag), #2 → ₹100 (tap-to-reveal fallback); total ₹150 = server draws; reload = "already scratched", no re-roll. Rep sees amounts only after reveal. Loyalty client → normal admin, no scratch entry; `/scratch` → "not switched on"; scratch APIs 404 / setup 403. **Findings to fix:** (F-a) ⚠️ shared login page shows loyalty marketing copy ("Earn rewards…", "50K+ Partners") to a scratch-only client; (F-b) phone bottom bar also shows on desktop in the scratch portal; (F-c) outlet-ID hint shows the raw pattern `\d{5,10}`; (F-d) after reveal the leftover scratch coating + "Scratch here!" overlap the amount; (F-e) redeem page still masks the outlet mobile (owner: full for all staff); (F-f) a11y: T&C checkbox accessible name "I agree to the ." (link text missing). Local-only: link prefix = caller origin unless `TENANT_LINK_ENV=staging` (added to local api/.env; runbook to note) | Claude |
| 2026-11-30 | **F-a ⚠️ PLATFORM-WIDE APPROVED (explicit, owner chose the ⚠️ option):** the shared login page shows **scratch-card wording and no loyalty stats for scratch-only clients**; every other client unchanged (~1h) | Owner |
| 2026-11-30 | **Audits Q3 done (5 independent):** security ×2 (no CRITICAL; main risk = rep self-dealing via own SIM/UPI; token in request logs; unindexed public lookup + no rate limit; resend/OTP flooding; outlet-name phishing; unscoped lookup; xlsx bomb), money (no over-issue/cap break/pool drift/re-roll/amount leak; **HIGH draw predictability**; re-parent retrieval accounting; 3 LOW), UI/UX (2 HIGH: dark default gradient → unreadable outlet page, allocate success message lost → double allocation risk; stale async answers on redeem; reveal can hang; phone layout/sign-out; copy). Commits before audits: F-b..F-f `73f45aca`, F-a `d9bf7051` | Claude |
| 2026-11-30 | **Audit decisions (owner):** self-dealing → **flag staff-phone matches + flag rep clustering**, and **REFUSE when the outlet mobile is any active staff phone of the client** · draw → **random slots per block** (secret per-block positions; issued counts stay visible to sales) · **⚠️ PLATFORM-WIDE APPROVED: mask link tokens in the shared request logger** (paths /public/scratch/ and /sc/) · caps: **5 link resends per redemption per day, 60 outlet OTPs per rep per day, UPI wrong-attempt lock NOT reset by resends, outlet lookup 60/min per rep** | Owner |
| 2026-11-30 | **Fix wave committed:** UI/UX `d10bb381`, security `215cbf92` (new migration `20261130100500_scratch_link_token_history`), money (draw random slots, re-parent accounting, inactive actor, lookup throttle, xlsx cap, upload name rules) — all re-tested by Claude. **⚠️ PLATFORM-WIDE APPROVED: edge worker forwards the real client IP** in a secret-protected header (`x-edge-client-ip` + `EDGE_SECRET`) so per-IP limits switch on; ships with 1a (manual worker deploy at release). **Gifsy one-time link resets the wrong-UPI-attempt counter** (Gifsy can unlock); rep resends don't | Owner |
| 2026-11-30 | **Money fixes committed `c41954e8`** (146 unit + 21 real-PG re-run green). ⏸ **CLEAN STOP (owner asked, 2026-11-30 late).** **OPEN for the owner on resume:** (1) outlet-upload vs concurrent redemption race — recommended option B: redeem takes a SHARED advisory lock on `scratch:outlets-upload:<campaign>` (confirm already holds it exclusively) → redemptions wait a few seconds during an upload confirm; alternatives A (raise Postgres max_locks / chunk confirm) or C (schema change); (2) the random-slot draw loosened the per-zone mix bound from ±1 to < 2 cards (≤3 amounts) / < 3 cards (4–6 amounts) — owner to accept. **NEXT on resume (≈ 20 elapsed h left in 1a):** small follow-ups — UI for the new risk flags (transactions column + filter, dashboard self-dealing tile, test-mode OTP message), edge worker IP forwarding (approved), option-B lock if approved, design §3/OQ-13 doc sweep → full gates `bash scripts/gates.sh` (one suite at a time) → quick re-walkthrough of changed screens (runbook + `~/.claude/launch.json` entries scratch-api/scratch-web; API needs `TENANT_LINK_ENV=staging` locally, already in api/.env) → ask owner for staging push | Claude |
| 2026-12-01 | **Upload-vs-redemption race → option B (owner):** redemption takes the campaign's `scratch:outlets-upload:<campaign>` advisory lock in SHARED mode before its outlet/mobile locks; an upload confirm holds it EXCLUSIVELY → redemptions wait the few seconds a confirm runs. Deadlock-free (confirm never locks the campaign row). Real-PG test proves the wait + completion + exact pool | Owner |
| 2026-12-01 | **Pre-staging gates — ALL GREEN (full suites, one at a time via run-suite.sh):** api jest **427 suites / 10,958 tests**, api build, platform tsc, platform vitest **615 files / 6,569 tests** (87 skipped = pre-existing loyalty skips, none scratch). Commits: risk-flag screens `d492be47`, edge-secret warning + worker tests `03c71f82`. **Re-walkthrough (local):** F-a sign-in wording ✅, deep link survives login ✅, "5–10 digits" hint ✅, full mobiles ✅, no desktop bottom bar ✅, **staff-phone outlet refused with a clear message** ✅, test-mode OTP note ✅. Local trap hit again: stale `api/tsconfig.build.tsbuildinfo` → `nest build` writes a partial dist → API boot crash "Cannot find module" (local-only; the file is gitignored so CI/Docker always build fresh). Minor UX: Enter in the outlet-ID box doesn't run Look up. `develop` moved 2 commits (fund UTR optional; no schema/migration; no overlap) | Claude |
| 2026-12-01 | **Edge IP forwarding built (code only, not deployed):** worker strips client-sent `x-edge-client-ip`/`x-edge-secret`, sets `x-edge-client-ip` from `cf-connecting-ip` when the worker secret is bound; headers survive the Next proxy unchanged (verified by reading). **⚠️ PLATFORM-WIDE APPROVED (owner, explicit): `EDGE_SECRET` added to the API env line in `.github/workflows/deploy-staging.yml` and `deploy.yml`** (same GitHub secret the frontends already use; one value for prod+staging since one worker serves both). Release steps + rollback in `SCRATCH-RELEASE-NOTES.md`: API deploy first, then manual `wrangler deploy` with owner go | Owner |
| 2026-12-03 | **Owner: staging is DONE only after Claude's own END-TO-END test on staging (real logins per role, evidence).** Phase 1b staging checklist: (1) live campaign → allocate → rep redeems to 2–3 outlets; (2) outlets open link → UPI → scratch → reload; (3) approvals single + Excel round trip, APPROVED message status, concurrent-import 409; (4) payment file create/download → bank result with PAID / FAILED / RETURNED applied in the background via Downloads (progress on Payments, result report in Downloads); (5) refusals: blank code multi-file, duplicate UTR, returned UTR reused, FAILED on PAID, paid-date warning; (6) failed→paid correction, re-export after return, UPI correction blocked while EXPORTED; (7) 194R rows in Off-portal payments ("method not yet recorded"), void on return, TDS 194R report + finance dashboard line; (8) CREDITED once, never ₹0, "Send now"; (9) history Excel ZNM/NSM masked, SO refused, unclaimed + resend, MIS view-only; (10) phone menu "More"; (11) Deoleo + Bajaj regression incl. Off-portal payments + TDS pages, scratch flags still off. Any failure → fix → re-run before reporting done | Owner |
| 2026-12-03 | **Owner decisions after the dual money audit of payouts (asked one by one):** Q1 **background apply of bank-result files via the existing Downloads pipeline, scratch-only** (supersedes "background deferred" below; ≤ 50,000 rows/file under today's upload caps; result report in Downloads; progress on the scratch Payments page; a server-issued ticket so the generic Downloads endpoint can't start it; ≈ 9–12 agent h; ⚠️ only `api/src/exports/kinds/index.ts` + `worker-feature-modules.ts` touched, additively) · Q2 blank Export code on a card that was in >1 payment file → **refused** · Q3 bank returns must say **RETURNED**; FAILED on a PAID card refused; returns listed in full · Q4 **UTR checks refuse** duplicates in file, UTR of another card, a returned UTR of the same card, < 6 letters/digits (additive scratch migration: `utr` on `scratch_payout_export_cards`) · Q5 paid dates: **warn, don't refuse** — preview shows dates by day + FY and flags dates before the payment file's date or in the future · Q6 one problem card **keeps failing its whole part**, plus an **error report** naming the part, its rows and the problem card(s) with reasons · Q7 failed→paid **needs no extra check** (reverses the reason requirement of 2026-12-02; still listed in the preview) · Q8 no "credited" message for ₹0; "paid after credited" uses the actual send time · Q9 "ready to pay" matches the payment-file claim; approved-without-amount listed in red · Q10 a failed voided-outside check shows in the import result · Q11 Payments screen shows the `SCRATCH <card number>` narration hint for manual register fixes | Owner |
| 2026-12-03 | **STAGING E2E on `57bf8599` — money path + role rules PASSED; NOT a full screen-level E2E (built-in browser, fixed test OTP, Pladis `PLUAT1`).** **How it was driven:** screens = Gifsy console setup, allocate, rep redeem, outlet link scratch (link issued by hand), single approve/reject on the Approvals page, Off-portal / TDS / Finance pages, SO + client-admin phone layout, dashboard cards; **API calls only (page NOT exercised)** = Payments page (payment files, bank-result upload, preview, confirm, progress), Excel approvals import, Reports / Transactions / Unclaimed per role (server responses checked, not the pages), Downloads (READY checked, file not opened), history + unclaimed Excel (200 only, not opened). **Not tested on staging:** Resend link / "Send now" (staging really messages test numbers), real SMS/WhatsApp on a phone (Pladis templates not approved), outlet page on a real phone + edge worker (not deployed), campaign close/end/off and template edits after go-live, background apply stop/resume + large files (local tests only), and no independent UI/UX review. **Results:** Approvals: single approve, reject (remark required), decision change refused 409, Excel import (tampered amount ignored) ✅. Payments (Gifsy): unpayable card listed; PAY-PLUAT1-1 file contents ✅; bank result 1 → 202 background → DONE, PAY-1 reconciled, 194R register row "method not yet recorded", Downloads result report ✅; PAY-PLUAT1-2 re-export ✅. Refusals (preview): FAILED on a PAID card; blank export code on a 2-file card; duplicate UTR of another card; UTR "NA" (< 6); a RETURNED card's UTR reused ✅. Apply f4: date warning shown (paid 2026-11-15, before the file date), 1 paid + 1 RETURNED; the returned card's register row VOIDED, new row for the paid card ✅. Correction f6: returned card failed→paid with a new UTR, new 194R row, "no second credited message" note ✅. TDS page ₹150 paid (= ₹50 + ₹100, voided row excluded) + scratch note; Finance dashboard 194R note + Fund "Paid out ₹150" ✅. Credited message: none unsent/failed; only the unpaid card still waits ✅. Roles: ZNM + NSM team scope, amounts only after scratch, Excel ✅, approvals/payouts/zones refused; SO Excel refused with a clear message, no Reports menu; MIS (new staging user 9000000311) view-only, all + amounts, Excel + zones ✅, resend hidden + 403; client admin phone "More" (Allocate, Reports) ✅; Unclaimed list + xlsx ✅ (Resend NOT pressed — staging really messages 9000000391). Regression: Deoleo admin Finance/TDS/Off-portal + sales dashboard (no scratch items, no errors); Bajaj (Gifsy) Off-portal + TDS (3,900 rows, ₹28,145 liability, no scratch line) ✅. **Findings fixed + pushed (`0f95794b`, staging `caa6611c`):** (1) scratch uploads showed FAILED/RETURNED rows as Off-portal "Not recorded (errors)" → recorder now writes skippedCount 0 (e2e updated); (2) "already included in the liability above" next to a ₹0 liability read as a contradiction → "counted in the 194R figures above — TDS is due only once a retailer passes the yearly 194R threshold" (Finance + TDS pages). Pre-existing, not ours: 194C endpoint 403 while a tenant is assumed (by design). |
| 2026-12-04 | **Screen-driven staging pass + UI/UX review + fixes (owner-requested).** **Driven through the real screens:** Gifsy setup (details/clubs/templates/cards — created 4 test cards via the form), Allocate (confirm dialog), XSR redeem on a phone (54325 / 9000000394 → SC-PLUAT1-000005), outlet page on a phone (details, UPI incl. mismatch refusal, finger scratch, win dialog, done summary, invalid link, revisit), client-admin approve dialog, Gifsy Payments (create PAY-PLUAT1-3, bank result uploaded through the page control, preview, apply in background, Downloads report opened), MIS dashboard/transactions/unclaimed/reports (+ history Excel opened), ZNM phone pages (overflow scan on every page). **Found + fixed (`3df76022`, staging `a8f5ceae`, verified):** 🚨 Cloudflare edge-cache leak of `.xlsx/.csv` API downloads (separate fix, see RESUME known traps); outlet "Try again" revealed the NEXT card + card-create retry could duplicate a batch → request keys (owner decision; real-PG e2e: 12 concurrent same-key reveals ⇒ 1 card, 8 concurrent same-key creates ⇒ 1 batch, cancelled batch ⇒ loud 409); payment-file create had no confirm + false "not created" + wrong count above 10,000; transactions load/load-more race; stale campaign list after setup changes; redeem: no "Show more", OTP-expiry dead end, Enter did nothing, success box off-screen, pointless resend countdown, resend dialog could trap on a stalled network; approvals: every 409 called "someone else"; dashboard cards cut off on a 375 px phone; "self-dealing" shown for the not-in-list rule only (now "Flags to check", red only for staff phone/UPI/shared-UPI rules); copy honesty (delivery-report promises with receipts off, cancel promise on a live campaign, closed-campaign "will be paid", "may have been created" wording, partial not-applied download); Downloads "28 rows" for 1 card; "Paid on 12:00 am"; plurals; header brand for Gifsy; outlet-upload preview mobile now full (owner rule 2026-11-30). **Gates:** platform scratch 252/252 (+ earlier 371 incl. all scratch), api scratch 708/708, real-PG e2e 21/21, api build + platform tsc green; full gates run at push. **Left for the owner:** outlet page still says "paid within 15 days" after payment (enhancement); Gifsy setup pages up to ~10 s to load (not investigated); approval wording is gated on the env flag, not per-message receipt (minor); migration uses the repo's `SET lock_timeout` convention without RESET (existing pattern). **Not tested on staging:** real WhatsApp/SMS on a phone, edge worker, campaign close/switch-off on the shared test campaign, background-apply stop/resume + very large files (tests only). |
| 2026-12-07 | **Old look restored + redeem fixes:** old-app tiles Home (`/scratch/home`), one header campaign picker, `.scratch-theme`; redeem items 1–9; Allocate rebuilt like the old screen (distribution tree), role order by reporting depth (level numbers have no fixed direction — on Pladis 1 = XSR); Approvals tab chip fix. Pushed `8c1d0208`, `ff437768`, `47bf4d7a`, `410d3430` | Owner (direction) / Claude |
| 2026-12-07 | **Owner decisions (Pladis batch):** (1) **MIS user + approve right**, granted/removed by head office (download, approve, upload only); (2) **Card History** screen with an **All actions** tab; sales managers do NOT see steps outside their team; ended campaigns editable by client admin AND Gifsy; hierarchy cards left as is; (3) **client admin gets the Employee hierarchy, Outlet list and Downloads pages**; (4) Transactions decluttered like the old table; **resend by WhatsApp, SMS or both**; failed-send list = head office only; (5) **no WhatsApp/SMS delivery status for the sales team**; (6) **per-client switches, Gifsy-only, default OFF:** `scratchHideTier` (hide tier from ISR + outlet) and `scratchOutletMapping` (outlet beats + ISR mapping, searchable outlet dropdown showing only allowed outlets, new outlets with name + beat and a BLANK outlet ID; unmapped outlets redeemable by anyone; a new outlet is mapped to the ISR who added it); (7) templates for employee hierarchy, outlet list and bulk allocation | Owner |
| 2026-12-08 | **Owner decisions (TDS + bulk):** 194R for no-ID outlets **recorded now under `NOID-<id>`, carried over when the ID is assigned**; PAN picked up; carry-over re-checks only the **open financial year** (closed years kept); Gifsy **same-shop merge + undo-ID built now** (undo restores the payee snapshot); stale NOID references refused **for Pladis only**; outlet list gets beat columns; **bulk allocation by Excel — head office / Gifsy from the pool to anyone in the sales team (initial level) — runs in the background**; re-uploading an edited file **only warns**. **Shipped `fc174e6b`** (6 additive migrations) after independent + dual audits; staging per-role check 8/8 PASS; both switches OFF. Docs `74f4c716`. Prod-ready: release = fast-forward of `main` (`fb14bdf5`). **Follow-ups the same day (held until after that release):** Downloads item in the scratch menu (CLIENT_ADMIN + GIFSY_ADMIN only; bulk-result link keeps `?from=scratch`); real-Postgres concurrency proof `api/test/scratch-bulk-allocation-concurrency.e2e-spec.ts` (6 cases, server-only — skipped on PGlite; 4/4 runs green on a throwaway local PG 15 cluster: no card ever allocated twice, confirm + per-row advisory locks proven to serialise) | Owner / Claude |
| 2026-12-08 | **TDS method for scratch prizes → a CENTRAL TDS system (owner):** a scratch prize is an incentive, additional to the other benefit types; TDS should be one central system applying the client's Deduct / Gross-up selection across every benefit type, not a scratch-only rule. Left to the TDS work stream; scratch keeps recording prizes with "TDS method not yet recorded" (client-borne gross-up figure). Hand-off: design §6A.8, RESUME §4 item 3a | Owner |
| 2026-12-09 | **Redeem = ONE screen (owner):** all fields visible at once; outlet picked from a real-time searchable list by name or ID (with "add a new outlet"), whether or not the beats + ISR mapping switch is on; Send OTP is the only extra tap; no separate Verify — Submit verifies the OTP and gives the cards in one go; cards worked out live; errors shown next to their field. Pladis scratch Redeem only | Owner |
| 2026-12-09 | **Outlet search works with or without the beats + ISR mapping switch (owner).** Switch ON: the rep searches only their own / team-mapped outlets plus unmapped ones. Switch OFF: the campaign outlet list, rows limited to name, ID and beat (no cases, cards or mobile hints). New outlet: switch ON = name + beat, blank ID; switch OFF = typed ID | Owner |
| 2026-12-09 | **Switch OFF: picking an outlet keeps showing its FULL registered mobile (owner, re-confirming 2026-11-30)** even though search now lets a rep list every outlet (asked explicitly; masked option declined). Submit never gives cards before the rep has seen "Cards now" (if Submit had to run the check, it stops and shows the cards; a second tap submits) | Owner / Claude |
| 2026-12-10 | **ZTMSE (owner) — ⚠️ PLATFORM-WIDE, approved in-session:** a ZTMSE sits BESIDE the ZNM in the same zone (nobody reports to them; they report to the NSM), holds their OWN stock; receives cards from head office (pool) OR the NSM; gives to ANYONE in their zone incl. the ZNM; retrieves ANY unredeemed card in their zone (into their own stock); sees reports for their zone like a ZNM; NEVER redeems or approves. Zone link set by head office in the portal (pick the ZNM). Shared parts: optional 'ZTMSE' level in the hierarchy level list + ZTMSE/zone picker on the Employee hierarchy page (only for clients that add the level — none for Deoleo/Bajaj); login maps to an existing role (no role-enum change). ~12–14 agent-h | Owner |
| 2026-12-10 | **ZTMSE — long-term shape (owner, superseding the details above where they differ):** ZTMSE is a PLATFORM role, not scratch-only. Scratch (phase 1): ZTMSE holds a ZONAL QUOTA given by head office OR the NSM; gives only from it to anyone in their zone (incl. ZNM); retrievals return to their stock; zone reports; never redeems/approves. Loyalty portal (phase 2): ZTMSE logs in to the ADMIN portal with every screen limited to their zone; finance + settings hidden (area-by-area table to be confirmed). Foundations now: (1) NEW user role 'Zonal admin' (additive enum migration) — phase 1 opens the scratch portal, phase 2 the zone-limited admin portal; (2) a ZTMSE = a position in the Employee hierarchy (ZTMSE level beside the ZNM, holds the quota) + the Zonal admin login; (3) zone link stored as an indexed field on the position ("covers ZNM X"), set on the Employee hierarchy page; (4) ONE shared zone rule (ZNM + everyone under them + their outlets) used by every screen; (5) internal general name, per-client display label (Pladis: ZTMSE). One ZTMSE = one zone; a zone may have several ZTMSEs | Owner |
| 2026-12-10 | **ZTMSE phase-2 carry-over (Claude, from review B):** on a client that uses BOTH loyalty and scratch cards with the zonal level on, a ZTMSE (reports to the NSM) appears as a zero-figure direct report in the NSM's sales-app team lists / downline notifications. Not reachable on Pladis (scratch-only). Phase 2 reworks these lists for the zonal role. Vacant (inactive) ZNM stays pickable as a zone (team still exists; panel shows "ZNM post vacant") | Claude |
| 2026-12-10 | **⚠️ PLATFORM-WIDE admin-session fix (owner-approved in-session):** opening a bookmarked /admin page in a new browser showed a demo identity ("Rahul Agarwal, Client Admin") and could stay blank — live on prod for every client. Fix: no demo session outside demo mode; admin shell drawn only once the real user is known; RequireAuth fetches /auth/me, stores + reads back the user, then does ONE full page reload (partners → /partner/select) — never admits in place (dual re-review found a #fragment-URL stuck-loading bug + minors; fix round in progress). Also: ZTMSE was pulled from the 2026-12-10 prod release by a real-Postgres storm-test failure (same request id 6× in parallel → 'You hold only 1 free card' instead of a replay). **2026-12-11 fixed (owner-approved ⚠️ platform-wide push):** per-key advisory lock + replay check as the FIRST statement of allocate/retrieve; the same pre-existing race in SALES/POOL allocate + retrieve closed too (19–20/20 failing → 50/50 on real Postgres); dual audit clean (minors: twins hold a DB connection while waiting; a twin behind a ~60 s winner gets a timeout instead of a replay) | Owner / Claude |
| 2026-12-14 | **Pladis: hide the club from the field rep (owner, confirming the client's ask)** — the lowest rep (ISR/XSR) must not know the club or the amount; SO and above, head office, MIS and Gifsy see the club. Owner: hide it from the outlet's scratch page too (as built). Already built as the per-client switch "Hide the tier from reps and outlets" (2026-12-07); **turned ON for Pladis on staging 2026-12-14**. Checked as XSR1: Home, Redeem (one "Cards in hand" total), Summary, Transactions, Unclaimed show no club name; the API sends `tierHidden:true`, `clubs:[]`, `club:null` on 25 redemptions; SO still sees Classic/Privilege/Elite. Reps never see prize amounts (unchanged). Excel downloads aren't open to SO/ISR at all. **Prod: turn it on for Pladis at go-live** | Owner / Claude |
| 2026-12-15 | **`amountNumber` template token (owner):** the amount WITHOUT the ₹ sign, for approved templates whose text already prints "₹" (rules: design §8.2). Shipped `3f656b0c` | Owner |
| 2026-12-15 | **Pladis WhatsApp templates (owner):** link + link resend = `scratch_link_pladis` [link]; amount revealed = `scratched` [outletName, campaignName]; approved = `approved_scratch_pladis` [amountNumber, productLabel]; credited = `credit_scratch_pladis` [amountNumber, ref]. productLabel = **"Pladis India"** | Owner |
| 2026-12-15 | **One redemption per outlet per campaign (owner)** — per-client switch `scratchOneRedemptionPerOutlet`, Gifsy-only, OFF everywhere until turned on (`2fa0d563`). The outlet is matched by outlet ID, or by name + beat for a no-ID outlet; **rejected redemptions still count** | Owner |
| 2026-12-15 | **Gifsy admin edit / delete of an unpaid redemption (owner)** — allowed until ANY of its cards is in a payment file. Delete returns the cards to the rep (redrawn when given again); no message is sent to the outlet; it clears the UPI only when this was the outlet's only redemption. A mobile edit is refused when the outlet has several live redemptions; it clears a UPI entered through the old link and the new number is asked for it again. 194R stays untouched (it is recorded only when a card is marked PAID — D17′ / OQ-5b). Shipped `766ad387`, migration `20261215100000_scratch_redemption_delete_edit`; same-day fix of the pre-existing same-key reveal race. Detail: design §5.2c, UAT guide §14D | Owner / Claude |
| 2026-12-16 | **Symbol / emoji-only free names are matched on exact text; blank-looking characters count as spaces (owner):** `outletNameKey` (`~exact~` key when the normal key has no letter / digit; strict-rule names keep their old key); Braille blank / Hangul fillers etc. → space, so a name that looks empty is refused. Audit minors in the same pass: ZWJ / ZWNJ / variation selectors / emoji tags kept in free names; the 100 limit counts graphemes (server + rep form; strict rep form keeps `.length`); verify-OTP refuses (503) on a switch-read error; staff screens wrap long names | Owner / Claude |
| 2026-12-16 | **SMS-only shortening of outlet name to 27 + '...' over 30 chars, all scratch clients (owner — ⚠️ platform-wide approved):** `smsOutletName` (grapheme-safe, ASCII dots for GSM-7) on any DLT variable mapped to `outletName`; WhatsApp / screens / Excel keep the full name. **Also explicitly approved as ⚠️ platform-wide (owner 2026-12-16):** the WhatsApp send-time clean of `outletName` (`cleanFreeText`), the Gifsy edit DTO raw cap on `newOutletName` 100 → 200, and code-point / grapheme counting of the outlet name on the rep form | Owner |
| 2026-12-16 | **Outlet name fully free text for Pladis via a per-client switch (owner)** — `scratchFreeOutletName`, Gifsy-only, OFF everywhere until turned on: no character / web-address / 6+-digit rule; still strips line breaks / tabs / control + invisible (Unicode Cc/Cf) characters and collapses spaces; ≤ 100 characters (counted as a person counts them); other clients unchanged (≤ 60, strict rule). Beat name rule unchanged. One checker `checkOutletName(raw, { free })` (redeem.rules.ts) at every path: redeem new outlet + typed name, Gifsy edit, outlet Excel upload (+ its help text). Excel downloads already neutralise = + - @ (common/xlsx.ts `cellSafe`). Detail: design §4.3a, UAT guide §14 | Owner |
| 2026-12-17 | **Measure outlets by: Cases / Sales value (₹) — per campaign (owner, requested by Pladis; ⚠️ PLATFORM-WIDE, approved in-session 2026-12-17):** campaign `settings.measure` = `CASES` \| `VALUE_INR` (missing ⇒ CASES, so Bajaj and other clients are unchanged; Deoleo doesn't use scratch). Set by Gifsy in Setup; locked once the campaign has cards (409). Same rules engine on one cumulative number (club, bands, cap, difference vs cards issued, first-club lock). ₹ mode: every label / error / header / export / value in en-IN rupees; input accepts `1,00,000`, `₹ 1,00,000.50`, `Rs 15000` (≤ 2 decimals, ≤ 8 integer digits); Cases mode byte-identical. Field names (`cumulativeCases`, `minCases`, …) unchanged — no migration. Open with Pladis: incl./excl. GST, invoice value vs MRP, rupees vs paise, ₹ club minimums + band card counts, denomination mix. Design §4.3b. On staging 2026-12-18 (`d2968ac9`, wording `78a9173c`), staging-verified; not yet on prod | Owner |
| 2026-12-15 | **Pladis outlet IDs are letters + digits (owner):** set per campaign (OQ-8) as `[A-Za-z0-9]{3,20}`; the default for new campaigns stays 5–10 digits (`\d{5,10}`) | Owner |
| 2026-12-12 | **⚠️ PLATFORM-WIDE sign-in hardening (owner-approved in-session, 3 decisions):** (1) **Stale-tab saves refused by the SERVER** (owner: "Server check") — root layout renders `<meta session-user/-tenant/-partner>` from proxy-verified headers; every mutating same-origin `/api` fetch (+ POD XHR) sends `x-expected-user/-tenant/-partner`; global `ExpectedIdentityGuard` (after JWT) → 409 `SESSION_IDENTITY_CHANGED` on mismatch; headers absent ⇒ unchanged (scripts, OTP, `/sc/*`, webhooks); `/auth/*` + GET exempt; partner outlet compared, fail-SAFE (a page for a no-longer-operable outlet is refused; Reload fixes). Pages' own 409 handlers skip the identity 409 (13 pages); background writes never raise the notice; sales-import stops honestly (abandoned import swept within 24 h). (2) **Another tab of the SAME browser** signs out / signs in as someone else / switches Gifsy client / switches partner outlet (owner: "Clear notice screen", over keep-alive) → the old tab is replaced by a full-screen notice on all six portals (typed input lost by design); own-tab logout/expiry never shows it; "Sign out" errors only on a real server failure. (3) RequireAuth: no stored user → `/auth/me` (10 s incl. body) → one shared refresh on 401 → store + read-back → ONE full load; storage probe; plain error/slow/storage copy; login probes storage before sending an OTP and ends the session if it can't save it. Admin demo persona only in a non-production DEMO build. Five dual-audit rounds; final rounds: no blockers/majors | Owner / Claude |
| 2026-12-02 | **Phase 1b owner decisions:** (1) a FAILED card the bank actually paid is corrected **through the bank-result file** (FAILED→PAID only when the card has no newer open payment file; reason + UTR + date + matching amount required; else the "two unreconciled exports" refusal stays); (2) bank-result files are **applied in parts** (≤500 cards per transaction, failed part reported, re-upload of the same file applies the rest, per-row idempotency); (3) **"Send now"** may re-send stuck-queued approved/credited messages, with the possible-duplicate warning; (4) **background apply deferred** to Phase 2 (real cost ~14–18 h + shared sales-import worker changes) — a measured safe in-request row limit is set now; payment files stay 10,000 cards each; (5) noted for Phase 2: record scratch 194R rows as GROSS_UP (both B5a audits). Built in 1b: B1 approvals, B3 history, B4 unclaimed, B5a ⚠️ register "method not yet recorded" (Deoleo/Bajaj byte-identical, snapshot-pinned), B2 payments + UPI correction + CREDITED + Send now, B5b 194R recorder — audits on B1/B3/B4/B5a done + fixed; B2/B5b dual money audit pending | Owner/Claude |
| 2026-12-01 | **Delivery reports — owner "on" → found ALREADY ON IN PROD** (`DELIVERY_RECEIPTS_ENABLED=true`, retention on, status secret set; OFF on staging — an earlier "probably off in prod" was wrong). Owner-approved checks: (1) read-only prod probe of `message_delivery_receipts.providerResponse` KEY NAMES (exec `gifsy-migrate-757v2`, current_database guard, READ ONLY + rollback): WhatsApp reports carry no message text/params → scratch WhatsApp links not stored; (2) MSG91 (owner signed in, I looked read-only): SMS webhook "Gifsy prod – SMS delivery" → prod `/v1/notifications/status`, logs show successful calls today; a real SMS report's fields = requestId, CRQID, status code, eventName, failureReason, deliveryTime, telNum — no message text, matches our parser. ⇒ Pladis in prod gets real Delivered/Read/Not delivered for WhatsApp AND SMS with no further switch; no shared change needed. Staging stays untracked ("Sent — not tracked") | Owner/Claude |
| 2026-12-01 | **PUSHED + LIVE ON STAGING = `3261334a`** (commits `e51beab6` gifts test date fix, `a9bfb9f5` scratch zone/delivery/gradient, `3261334a` embedded-PG setup timeouts 60→180 s). Local pre-push gates were red 3× on DIFFERENT timing-only tests outside scratch (laptop at `--maxWorkers=50%`; each passes alone) → **owner approved `GATES_SKIP=1` once**; GitHub CI full suites then passed (deploy is `needs: test`) and staging serves `staging-3261334a` api+frontend, no ERROR logs. **Runtime on staging:** rep dashboard "Messages to outlets" shows "Sent — not tracked" with the explanation (receipts OFF); new redemption SC-PLUAT1-000002 → banner "Delivery reports are not switched on, so delivery can't be confirmed here"; its zone = "Test ZNM North · PLD-ZNM" (ZNM rule) while 000001 (pre-change) stays "No zone"; Zones view 6 people under the ZNM, 1 unzoned (NSM), 0 broken chains; Deoleo sales + Bajaj demo partner dashboards normal. Follow-up worth considering: `scripts/gates.sh` runs api jest at 50% workers, which this laptop can't sustain | Owner/Claude |
| 2026-12-01 | **Owner decisions after the staging walkthrough → built (uncommitted):** (a) **Zone = the ZNM above the rep in the existing hierarchy** (owner: "after NSM there is Zone — pick it from there"): bounded tenant-scoped `WITH RECURSIVE` walk (≤20 managers, passes through removed/vacant), key = ZNM SalesUser id, label "Name · CODE", tenant rung label in copy (Bajaj "ZH"), broken chains listed loudly; `SalesUser.zone` no longer read by scratch; no migration. (b) **Real delivery status** (owner picked it incl. a possible ⚠️ shared-webhook touch — NOT needed: built scratch-only): WhatsApp already had receipts; SMS now creates its own receipt + crqid (scheme-notify pattern); statuses Delivered / Read / Not delivered / No report after 24 h / Sent — not tracked / report expired; FAILED persisted onto the scratch row (survives the 90-day receipt cleanup) + hourly sweep; honest copy while `DELIVERY_RECEIPTS_ENABLED` is off (it is OFF on staging). (c) Outlet-side staging step: owner approved a test-server "open link" — **not built**: the existing Gifsy-only "issue a link by hand" API (M6) was used instead and the **outlet flow PASSED on staging** (details → UPI → 1 of 6 cards scratched → ₹100, others locked; reload shows "already scratched", UPI masked); owner to confirm the test-server link is no longer wanted. Two independent audits (zone, delivery) → 0 blockers; all should-fix + nits fixed by agents with tests (incl. an extra cross-tenant level-row bug the new e2e caught). **Open for owner:** switching delivery receipts ON (platform-wide env; first verify on staging that MSG91 reports don't echo the message text/link into the shared receipts table); full outlet phones visible in the shared admin delivery report (same as scheme messages); a ZNM replaced mid-campaign restarts that zone's balance; staging draws made before this change stay "No zone". **Full gates on this tree (2026-12-01 ~12:10):** api build ✅, platform tsc ✅, api jest **429 suites / 11,024 tests** ✅, platform vitest 614 files / 6,584 ✅ + 1 pre-existing date time-bomb outside scratch (`admin/gifts/__tests__/gifts-orders-hubble-retry.test.tsx` hardcoded 2026-11-24 → crossed its 7-day rule today; also red on develop, would block the staging deploy) — fixed to relative dates, re-run 6/6 ✅. NOTHING committed/pushed yet | Owner/Claude |
| 2026-12-01 | **STAGING walkthrough on `4cdcfad9` (owner go; built-in browser, fixed test OTP).** Regression ✅: Deoleo admin (6289864191) + sales (9875436349) dashboards/menus normal, no scratch menu items, `/api/scratch/landing` 200; Bajaj admin via Gifsy brand-switch (6,535 partners) + Bajaj demo partner 9000012301 dashboard ✅ (Bajaj staff accounts are real people's phones → not used); Bajaj scratch toggles OFF. **`pladisindia` created** via console (Active, scratchCards+scratchOnly ON, staging host `uat-pladisindia.gifsy.in` resolved after the ~60 s routing-cache TTL). Test data: hierarchy PLD-NSM…PLD-XSR1/2 (9000000320–326) via the hierarchy save endpoint; client admin 9000000310; campaign **PLUAT1** (Classic ≥5 cases, cap 3; 7×₹50 + 3×₹100; fake `uat_test_*` templates) switched LIVE. Client admin lands `/scratch/dashboard`, scratch menus only, `/admin` bounces ✅; allocate pool→XSR1 3 (every level 3/3) ✅; XSR1 redeem new outlet 54321 / 9000000390, test-OTP note ✅, 6 cases → 1 card, ref SC-PLUAT1-000001 ✅. **Not done:** opening the `/sc/` link + scratch (link only exists in the sent message; needs a staging DB read or a real phone) and the real SMS check (OQ-12, needs Pladis templates I6). **FINDINGS:** (1) 🐞 FIXED locally (not pushed): Templates page never saved the untouched default gradient while switch-on requires one → "keep default colours" could never switch on; page now always saves it (tsc ✅, test still to add). (2) ⚠️ OWNER DECISION: nothing in the product writes `SalesUser.zone` (hierarchy upload/edit treat zone as dormant; only the local seed set it) → on staging/prod every rep is "No zone" and per-zone mix balancing (D2′) cannot run. **→ DECIDED 2026-12-01: zone = the ZNM above the rep in the sales hierarchy (key = ZNM SalesUser id, label = name · code; no ZNM above ⇒ "No zone"; `SalesUser.zone` no longer read) — design §3.2, open item 6 RESOLVED.** (3) ⚠️ OWNER DECISION: scratch link messages show "Sent" = accepted by MSG91; no delivery report ever updates them, and on staging they really go to MSG91 (only the outlet OTP is test-mode) — staging redemptions with a real outlet number WILL message that number. (4) Copy nit: tab title "Sign In \| Pladis India Loyalty" on a scratch-only tenant; onboarding wizard invoice-prefix field pre-fills "TGSL-" while its placeholder says "TGSL-XXX" (typed "TGSL-PLD" became "TGSL-TGSL-PLD") — pre-existing. Pre-existing: console banner "2 refresh-token reuse events (last 30d)" | Claude |
| 2026-12-01 | **Per-zone mix tolerance ACCEPTED (owner):** with the random-slot draw a zone may drift up to < 2 cards (≤3 amounts) / < 3 cards (4–6 amounts) from its target mix; campaign totals stay exact. No open owner decisions remain for Phase 1a | Owner |
| 2026-11-30 | **Committed:** cancel-rule fix `83e0d174` · **W5 `9545a63d`** (all scratch: 349 api unit + 126 FE tests green; scratch real-PG suites green). **⚠️ Found, NOT caused by this branch:** on untouched develop `21f06c16`, `api/test/wallet-reversal-concurrency.e2e-spec.ts` has **5 failing tests** (concurrent reversal approvals: "expected 1 ok, got 0") and `api/test/app.e2e-spec.ts` fails (stock "Hello World" test vs global auth → 401). Proven by running the same suite on a clean develop copy. Leftover folder `.claude/worktrees/scratch-baseline` (plain files, unregistered) for the owner to delete. W7 started | Claude |
| 2026-11-30 | **Committed:** checkbox fix `6e3bc37a`, **W4 `756bb7eb`** (31 unit + 8 real-PG + 41 FE tests re-run green) | Claude |
| 2026-11-30 | **Commits (local, not pushed):** F1 `0f032ed3`, F3 `b77a9688`, F5 `48e55e5b`, W1 `e09e5940` — each re-tested by Claude before commit | Claude |
| 2026-11-30 | **Build started:** F1 (schema, 3 separate migrations, module skeleton, feature flags) running; compile-gate baseline on develop ✅ | Claude |
| 2026-11-30 | **I1** Urgent client = **Pladis**, **scratch-only**. (Client ID later set to **`pladisindia`** — see OQ-1 row; the earlier `pladis` proposal is superseded) | Owner |
| 2026-11-30 | **D19** SMS DLT registrations are **already in place** (owner will share template IDs once approved) → Phase 1a sends the link by **WhatsApp + SMS**. Loyaltybase can't yet SMS a non-user number, so +2h to add that (tenant-scoped sender) | Owner |

## 3. Open decisions (owner to decide)

Format: options with trade-offs and hour impact. "Lean" = Claude's suggestion only; the owner decides.
⚠️ = **PLATFORM-WIDE** (touches shared code/schema/default behaviour that reaches Deoleo/Bajaj) — needs explicit
in-session approval before it is built.

### Cards and value
**D1 — When does a card get its cash value?**
- **A. On the server at the moment the outlet scratches**, drawn from the campaign's remaining denomination mix.
  ✅ ratio stays exact; nobody can see amounts early; allocation becomes simple counts.
  ❌ different from today's "each card is a fixed object" mental model; HO only sees amounts after scratch (same as today in practice).
- **B. Fixed at creation (as today)**, each card a numbered object with a set amount.
  ✅ familiar; every card traceable from creation.
  ❌ the mix a team gets is luck (today's bug); amounts must be hidden carefully until scratch.
- Hours: A ≈ 5h, B ≈ 6h (B needs randomised-per-zone allocation to honour the deck). *Lean: A.*
- **Owner 2026-11-30:** prefers "not fixed at creation", asked for edge cases first and whether the value should be
  drawn **when the link is shared** instead. Analysis:

  | Edge case | Draw at link-share (rep submits redemption) | Draw at scratch (outlet's first touch) |
  |---|---|---|
  | Outlet refreshes / re-opens to "re-roll" | Impossible — value already stored | Impossible **if** the draw is stored on first reveal and every later call returns the stored value (must be built that way) |
  | Outlet never scratches | Value is drawn and "spent" from the mix; liability known; mix among drawn cards still exact | Value never drawn; stays in the pool for others |
  | Two outlets scratching at the same moment for the last ₹7,000 | N/A on the public page (draw happens in the rep's server call, inside its locked transaction) | Public page must lock the pool row — concurrency on an unauthenticated endpoint |
  | Public page attack surface | Read + "mark revealed" only | Also mutates the shared pool |
  | Finance knows exact liability | At redemption time | Only after scratch (expected average before) |
  | HO approving before the outlet scratched | Possible (value exists) — must still be blocked by rule "approve only scratched" | Impossible by construction |
  | Value seen early | Never sent to the browser until the reveal call | Same |

  Both stop re-rolling. Link-share has fewer moving parts on the public page and fixes liability earlier;
  scratch-time keeps undrawn value in the pool if outlets never scratch. Hours: equal (~5h); link-share is ~1h
  less public-endpoint hardening. → re-asked as D1′.

**D2 — Where must the denomination ratio (e.g. 70/20/10) hold?** (deck p.12 promises "ratio at zone level")
- A. Per zone (zone taken from the rep's hierarchy) · B. Per campaign overall · C. Per allocation batch.
- Hours: A +1.5h over B. *Lean: A (matches what was sold).*
- **Owner 2026-11-30:** wants **both** (zone and campaign), because an admin may move cards across zones; asked
  whether campaign-only would drift much. Analysis:
  - Campaign-only with plain random draws: large zones stay close; **small zones/tiers drift a lot**. Example: a zone
    with 30 Elite cards should get 3 top-value cards at 10% — random draws can give 0 or 6+.
  - **Hybrid ("both"):** one campaign pool per club holds the exact denomination counts (guarantees total budget and
    overall mix). Each draw picks the denomination that keeps the **redeeming rep's zone** closest to the target ratio,
    from what is left in the campaign pool. Cross-zone allocation can't break it, because values aren't tied to a zone
    until drawn. Zones stay within ~±1 card of the ratio; only the very last draws of a campaign can be forced
    off-ratio when a denomination runs out. +2.5h over campaign-only. → re-asked as D2′.

**D3 — Card numbers:** A. Keep a unique card number per card (shown to outlet, used in approvals/Excel) ·
B. Counts only, with a reference number per redemption. *Lean: A (ops/finance work card-by-card today).* 0h difference.

### Outlets
**D4 — Scope of an outlet record:** A. One per client across all campaigns (mobile binding, UPI uniqueness, club
lock apply across campaigns) · B. Per campaign (as the old app). Hours equal. *Lean: A for identity/UPI, with club
lock per campaign.*

**D5 — Outlet ID matching:** A. Case-insensitive (`abc12` = `ABC12`; like Off-Portal Payments) · B. Exact (like Scheme
roster). *Lean: A.*

**D6 — Rep enters an outlet ID that is not in the uploaded list:** A. Allowed, auto-created, marked "not in list" in
reports · B. Blocked — only uploaded outlets · C. Allowed but goes to a review list before payout.
Hours: A 0, B 0, C +2h. *No lean — business call.*

**D7 — Outlet name:** A. From the upload, rep can't edit · B. Rep types it · C. Upload if present, else rep types.

### Roles and approvals
**D8 — Who creates card stock and campaign config in 1a:** A. Gifsy only (simple form) · B. Gifsy + client admin.
Hours: B +2h.

**D9 — Who approves redemptions (HO approver):** A. Client admin role (CLIENT_ADMIN) · B. A new "approver" role ⚠️
(shared role enum change) · C. Gifsy staff on the client's behalf. Hours: A 0, B +4h, C 0.

**D10 — Who can redeem to outlets:** A. Every hierarchy level (as today) · B. Only XSR/SO · C. Configurable per client.

**D11 — Approval granularity:** A. Per card (as today) · B. Per redemption (all cards at once) · C. Both.
Hours: A 0, B −1h, C +2h.

**D12 — Rejected cards:** A. Stay used (as today; deck says so) · B. Return to the rep's stock.

### Campaign rules
**D13 — Caps:** A. Max cards per club per outlet **and** per mobile (as today) · B. Also enable the per-mobile cap of 4
that the old app has commented out · C. Per outlet only.

**D14 — Campaign switch-off / end date:** A. Off blocks new links **and** pending outlet claims (as today) · B. Off
blocks new links only; pending links stay claimable until their expiry. Hours: B +1h. 

**D15 — Outlet link expiry:** A. Until campaign end date · B. Fixed days (e.g. 7) · C. Never (until scratched).
*Lean: B or A — security vs convenience.*

**D16 — Outlet page card grid:** A. Always show 6 cards, outlet scratches N (as today) · B. Show exactly N cards.

### Money and compliance
**D17 — TDS 194R on cash prizes:** A. Record only in 1b (amounts per outlet, no deduction) · B. Deduct (non-KYC = no PAN
= 20%) · C. Gross-up (client bears tax). Hours: A 3h, B/C +6h. **Finance/legal call.**

**D18 — Payout:** 1b = Excel export + UTR/status upload (as today, with checks). API payout = Phase 2. Confirm.

### Messaging
**D19 — Outlet link channel in 1a:** A. WhatsApp only (SMS is dormant in Loyaltybase until DLT) · B. Wait for SMS.

**D20 — Templates:** A. Scratch templates sent directly by the module (tenant-scoped) · B. Add to the shared
notification-templates panel ⚠️ (visible on every tenant's panel). Hours: A 1h, B 3h.

**D21 — Outlet-mobile OTP type:** A. New OTP purpose ⚠️ (small enum migration on the DB staging+prod share) ·
B. Reuse an existing purpose with a scratch reference (no migration, but blurs audit meaning). Hours: equal.

### Platform shape
**D22 — Scratch-only clients: how to block other modules** ⚠️
- A. One global server guard: scratch-only tenants are denied every endpoint except auth + scratch (default-deny). 5h.
  ✅ safest, one place. ❌ shared code on every request (needs careful regression tests).
- B. Per-endpoint checks on ~70 controllers. 10h+. ❌ easy to miss one.
- C. Hide menus only. 1h. ❌ not secure — pages and APIs still reachable.
*Lean: A.*
- **Owner 2026-11-30:** asked whether to do C (hide menus) in Phase 1 and A (global guard) in Phase 2. Analysis:
  - Risk of C for 1a: tenant isolation still holds (every API is scoped to the user's own client by the signed login
    token), so a scratch-only client's staff **cannot see other clients' data**. What they *could* do is open
    loyalty pages/APIs of their **own** client by URL — empty screens, or creating stray records (e.g. a KYC
    submission) in modules their client doesn't use. Confusing, not a data leak. Caveat: isolation is per-query
    discipline in Loyaltybase (no database-level enforcement), so this relies on it being right everywhere.
  - Benefit of C now: ~4h saved in 1a and a smaller shared-code change before the pilot (lower regression risk for
    Deoleo/Bajaj). Cost: A still needed later (~5h), total ~6h vs 5h.
  → re-asked as D22′.

**D23 — Branding gradient for the outlet page:** A. Per-client second colour in branding ⚠️ (2h) · B. Hard-code each
client's gradient in the microsite (1h per client, no shared change).

**D24 — Staff portal look:** A. Use Loyaltybase's own components restyled to the video's look (consistent, +4h) ·
B. Copy the old app's shadcn components into the scratch section (closest to the video, faster, but a second
component set in the repo).

**D25 — Approve the platform-wide list** (each built so Deoleo/Bajaj see no change, behind tenant flags):
module guard + `/scratch` portal + post-login landing (D22) · public outlet pages in the edge proxy allow-list ·
OTP purpose (D21-A) · branding second colour (D23-A) · any of D9-B / D20-B if chosen.

### Inputs needed (not decisions)
| # | Input | From | Blocks |
|---|---|---|---|
| I1 | ✅ Pladis, scratch-only; ID **`pladisindia`**; prod `pladisindia.gifsy.in` (registered with SMS DLT), staging `uat-pladisindia.gifsy.in` | Owner | — |
| — | **Timing for I2–I8 (owner asked 2026-11-30):** none block the build (sample data is used). Needed for real: **I4 by ~Thu 3 Dec** (so rules are tested with Pladis's real bands/caps/mix), **I2, I5, I8 by ~Sat 5 Dec** (staging UAT), **I3 optional**, **I6 template IDs before the pilot**, **I7 before 1b** | | |
| I2 | Employee hierarchy file | Client | 1a data load |
| I3 | Outlet list (ID, name, mobile, …) | Client | 1a data load (if D6-B) |
| I4 | Clubs, case bands, caps, denominations + mix, card counts (per zone if D2-A) | Client/Owner | W1/W3 |
| I5 | T&C document for the outlet page | Client | W6 |
| I6 | WhatsApp template texts → submit to MSG91 early (24–48h approval) | Claude drafts, owner submits | W5/W6 |
| I7 | Approver names / logins | Client | 1b |
| I8 | Logo, colours | Client | F4 |

## 4. Phase scope

Classification: **T** = tenant-scoped (new scratch module, behind tenant flag) · **⚠️P** = platform-wide.

### Phase 0 — environment + design (5.5h)
| ID | Task | Class | Hours |
|---|---|---|---|
| P0.1 | Worktree setup: deps, separate local DB (not `gifsy_dev`), separate ports | — | 1.5 |
| P0.2 | Design doc: data model, API contracts, screens, rules, security (signed links), test plan | — | 4 |

### Phase 1a — needed on pilot day
| ID | Task | Class | Hours |
|---|---|---|---|
| F1 | Schema + migrations (campaign, tiers/bands, stock, outlets, redemptions, cards, audit) | T (new tables) | 3 |
| ~~F2~~ | ~~Scratch-only module guard~~ → **moved to Phase 2 (D22′)**; 1a hides menus via F3 | — | 0 |
| F3 | `/scratch` portal shell, post-login landing, public outlet route allow-list, session-guard exclusion | ⚠️P | 4 |
| F4 | Branding: logo/colour (exists) + gradient (D23) | ⚠️P or T | 1–2 |
| W1 | Campaign setup: dates, on/off, clubs, case bands, caps (Gifsy form) | T | 5 |
| W2 | Outlet upload: preview → confirm, every rejected row listed, uniqueness, auto-link to KYC'd outlets | T | 5 |
| W3 | Card stock + denomination mix + value draw (D1/D2) | T | 5–6.5 |
| W4 | Allocate / retrieve down the hierarchy, balances, team scoping (reuses Loyaltybase downline helpers) | T | 6 |
| W5 | Redeem: outlet ID, outlet-mobile OTP (server), cases → club + cards, all rules on server, all-or-nothing claim, WhatsApp link + resend | T (+D21) | 8 |
| W6 | Outlet microsite: signed expiring link, UPI scan/typed, one UPI per outlet, T&C, scratch grid, scratch-off, confetti, congratulations, amount WhatsApp | T (+F3) | 8 |
| W7 | Staff screens: dashboard, allocate, redeem + transactions list | T | 8 |
| Q1 | Integration + full gates (`scripts/gates.sh`) + fixes | — | 4 |
| Q2 | E2E specs per role + local runtime verification | — | 6 |
| Q3 | Audits: dual (login/public link), dual (money), UI/UX; fixes | — | 8 |
| Q4 | Staging deploy + runtime check + Deoleo/Bajaj regression check | — | 4 |
| Q5 | Client UAT on staging + fixes | — | 4 |
| Q6 | Prod release (owner go) + smoke + pilot tenant/data setup | — | 4 |
| | **Sum of task hours** | | **≈ 85.5 agent-hours** after all decisions (design v2 §10 is the authoritative per-package breakdown; the per-row figures above are the first estimate) |

**Wall-clock (parallel lanes, max ~4 agents at once because of the 16 GB laptop):**

| Block | Runs in parallel | Wall-clock h |
|---|---|---|
| Phase 0 | — | 5.5 |
| Foundations F1–F4 | 3 lanes | 5 |
| Build W1–W7 | 4 lanes | 13 |
| Q1 integration + gates | — | 4 |
| Q2 E2E + runtime verify | — | 6 |
| Q3 audits + fixes | partly parallel | 6 |
| Q4 staging | — | 4 |
| Q5 UAT + fixes | — | 4 |
| Q6 prod + pilot setup | — | 4 |
| **Subtotal** | | **51.5** |
| Rework buffer (+20% — audits find real bugs nearly every time) | | 10.5 |
| **Phase 0 + 1a total** | | **≈ 62h** |

### Phase 1b — needed before the first payout (≈ 38h incl. buffer; B5 now 4h — 194R via off-portal register, OQ-5)
| ID | Task | Class | Hours |
|---|---|---|---|
| B1 | HO approval: per card (D11), remarks, Excel download + bulk upload, every skipped row reported | T (+D9) | 6 |
| B2 | Payments: export approved cards, UTR/status upload (approved-only, transaction match), "credited" WhatsApp, failures visible | T | 6 |
| B3 | Redemption history report (one row per card, team-scoped, Excel) | T | 3 |
| B4 | Unclaimed links: filtered download + per-row resend | T | 2 |
| B5 | TDS 194R recording (D17) | T (feeds shared 194R totals — confirm at design) | 3 (+6 if deduct) |
| B6 | Gates + dual money audit + fixes | — | 6 |
| B7 | Staging + prod release | — | 4 |
| | Buffer +20% | | 6 |

### Phase 2 — incremental (after go-live; hours each)
| Item | Hours | Class |
|---|---|---|
| Global server guard for scratch-only clients (D22′) — ✅ **BUILT 2026-12-09 — ⚠️ PLATFORM-WIDE, owner approved + re-confirmed in-session.** Global ScratchOnlyGuard after TenantGuard (api/src/scratch/scratch-only/**): non-Gifsy staff of a scratchOnly client reach only scratch-module controllers + 23 pinned shared handlers (runtime allow-list spec); 403 SCRATCH_ONLY_BLOCKED. In-memory set: stale-while-revalidate, first load ≤3 s then fail-open + ERROR, stuck load abandoned at 10 s, SET LOCAL statement_timeout 2s, invalidate(clientId,value) on Gifsy save. Downloads limited to scratch export kinds for those users. Gifsy console confirm before switching scratch-only ON. Dual audit + final re-audit; **verified on staging `be9d61b0`** (Pladis HO/MIS/SO/XSR1 blocked on loyalty, allowed on scratch; Gifsy assumed + Deoleo + Bajaj unaffected); noted (not fixed): repeated 3 s stalls only while the DB hangs before any load; old loyalty notification titles in the bell for a converted brand | 5 | ⚠️P |
| ~~Apply client TDS method — deduct / gross-up (D17′)~~ — **handed to a CENTRAL TDS system (owner 2026-12-08)**: TDS method decided in one place across every benefit type, not scratch-only; picked up by the TDS work stream. State + open questions: design §6A.8 | 0 here | — |
| ~~**Background apply of bank-result files**~~ — **moved into Phase 1b on 2026-12-03 via the Downloads pipeline (see §2); the sales-import-worker design below is NOT used** (owner 2026-12-02: deferred; safe in-request limit set now). Design (verified): run in the existing sales-import worker job using the SalesApplyJobs pattern (claim token + heartbeat, one tx per part marked DONE inside it), queued `scratch_payout_import_runs` + `_parts` tables (additive migration), confirm returns 202 + polling progress page, scratch-only 25 MB cap. ⚠️P: `api/src/sales-import/worker.main.ts`, `ingest/sales-import-worker.module.ts`, `sales-import-drain.controller.ts` (scratch failures isolated from Bajaj); uploads >15 MB also need either `platform/next.config.ts proxyClientMaxBodySize` (⚠️P) or scratch chunked upload (+4–5 h); 100k-row preview may also need to move to the background. No new infra/IAM/scheduler | 14–18 (+4–5) | ⚠️P |
| WhatsApp delivery tracking — ✅ DONE 2026-12-01 (receipts ON in prod, verified) | 0 | — |
| ZTMSE phase 1 (scratch) — ✅ **BUILT 2026-12-10 on branch `feat/ztmse`** (⚠️P owner-approved): Zonal admin role + zone field (2 additive migrations), ZTMSE panel, zonal quota rules, zone-only views, refusals; dual review + final re-review, all findings fixed; real-Postgres race tests green. Staging check after the waiting release. Phase 2 (zone-limited admin portal) to be scoped | — | ⚠️P |
| ~~Self-service admin console~~ — keep setup with Gifsy (owner 2026-12-09) | 0 | — |
| Charts + redeemed-rate + login-history reports — ✅ **BUILT 2026-12-09** (Summary rates + people/zone tables + 2 charts; Login history screen for HO/Gifsy; 3 audit rounds each; UAT guide 14A–14B) | 10 | T |
| Card distribution tree view — ✅ DONE 2026-12-07 (Allocate rebuild, `allocate/_components/distribution-tree.tsx`) | 0 | — |
| ~~Fraud flags + review queue~~ — not needed (owner 2026-12-09); the 4 existing flags + "Flagged to check only" stay | 0 | — |
| ~~Automatic unclaimed-link reminders~~ — not needed (owner 2026-12-09); manual resend stays | 0 | — |
| ~~UPI payout via API~~ — keep the bank file for now (owner 2026-12-09) | 0 | — |
| ~~Outlet-facing status page~~ — leave as it is (owner 2026-12-09) | 0 | — |
| ~~Regional languages~~ — not required now (owner 2026-12-09) | 0 | — |
| ~~Maker-checker approvals~~ — not needed (owner 2026-12-09); one-step approval stays | 0 | — |
| ~~Migrate old-app campaign data~~ — not needed (owner 2026-12-09); Pladis starts fresh | 0 | — |

## 5. Calendar view (secondary — derived from hours)

Assumes ~12 working hours/day, Mon–Sat, decisions + I1 by **Tue 1 Dec**.

| Milestone | Hours from start | Target date | Risk-adjusted |
|---|---|---|---|
| Phase 0 done | 5.5 | Tue 1 Dec | Wed 2 Dec |
| 1a on staging, ready for UAT | ~53 | Sat 5 Dec | Tue 8 Dec |
| 1a in prod → **pilot** | ~65 | Wed 9 Dec | Thu 10 – Sat 12 Dec |
| 1b in prod (before first payout) | ~102 | Sat 12 Dec | Tue 15 – Thu 17 Dec |
| *(revised 2026-11-30 after design v3: +3h on 1a; 1b re-based on parallel lanes)* | | | |

> This is tighter than the day-based estimate given earlier in chat (pilot 12–14 Dec). The hour plan is the
> better estimate; the risk-adjusted column keeps the earlier range as the downside.

**What moves these dates (not code):** owner review/approval turnaround (design, platform-wide list, prod release),
client data (I2–I4), MSG91 WhatsApp template approval (24–48h, start now), owner-completed OTP logins for UAT,
the laptop running one full test suite at a time, GitHub Actions batching on the free tier, and a shared prod
release with Deoleo/Bajaj.

## 6. Working conventions for this build

- Worktree `.claude/worktrees/scratch-cards`, branch `feat/scratch-cards`; rebase on `develop` daily.
- Own local DB and ports (never `gifsy_dev` — the e2e setup resets it, and the owner works there).
- One full suite at a time; sub-agents run targeted specs with capped workers.
- Gates via `bash scripts/gates.sh` only. Nothing pushed without the owner's go; platform-wide items only after D25.
- Every step ends by updating §0 Status and §2/§3 here, plus the memory note.
