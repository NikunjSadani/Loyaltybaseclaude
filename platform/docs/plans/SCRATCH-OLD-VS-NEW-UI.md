# Scratch cards — old staff app vs new staff portal (screen by screen)

Written 2026-12-07 from reading code only (neither app was run). Purpose: "best of both worlds" — keep the old app's
look and simplicity where it was better, keep the new portal's function and honesty where it is better. The owner
decides every item below.

- **OLD** = `C:\Users\nikun\vibrant-fire-canvas` (Vite + React + Firebase). Paths below start at `src/`.
- **NEW** = this worktree, `platform/src/app/scratch/` (paths below start there unless shown otherwise).
- Out of scope here (other agents are doing them now): the `.scratch-theme` restyle to the old look, and a tile
  Home screen like the old AdminDashboard.
- Effort: **S** ≤ 1 h · **M** 1–3 h · **L** > 3 h. "Phase 2" = already listed as a non-goal in
  `SCRATCH-CARD-MODULE-DESIGN.md:73-83` (owner decision); shown so the owner can pull it forward if wanted.

## Role mapping

| Old role (`constants/roleAccess.ts`, `docs/FLOWS.md:5-14`) | New role (`scratch-nav.ts:14`, `layout.tsx:122-126`) |
|---|---|
| `gifsy` | `GIFSY_ADMIN` |
| `admin` (client admin) and `approver` (HO approver) | `CLIENT_ADMIN` ("Head office") — no separate approver role |
| `ztmse` | not built (ZTMSE level is Phase 2, design `:79`) |
| `sm` / `asm` / `so` | `SALES_HO` / `SALES_STATE_HEAD` / `SALES_ASM` / `SALES_SO` (6-rung hierarchy, ZNM / NSM on top) |
| `isr` / `vsr` (field reps) | `SALES_ISR` (XSR; VSR = XSR, design `:32-33`) |
| — | `MIS_USER` (read-only, new) |

Menu per role, new: Dashboard + Transactions + Unclaimed for everyone; Allocate only for HO / Gifsy and sales people
**who have someone below them**; Redeem for SALES only; Reports only for HO / Gifsy / MIS and sales at ZNM / NSM;
Approvals HO + Gifsy; Payments + Setup Gifsy (`scratch-nav.ts:25-39`, `api/src/scratch/reports/reports.rules.ts:55-66`).
Old: a rep (isr / vsr) had only Dashboard + Redeem (`roleAccess.ts:20-56`).

## Summary table

| Screen | Old | New | Verdict | Effort |
|---|---|---|---|---|
| Login → campaign choice | OTP login → full-screen "Please select the scheme" with big campaign logos (`pages/admin/CampaignChooser.tsx:42-66`); header tabs to switch (`components/CampaignToggle.tsx:22-35`) | No chooser; a plain "Campaign" drop-down on each page (`_components/scratch-shared.tsx:450-468`); Redeem keeps its **own** remembered choice, separate from the other pages | **Merge** — one campaign choice for the whole portal, shown as header tabs/logos; hide it when only one campaign | M |
| Header / shell | Logo, campaign tabs, "Logged in as", Dashboard + Logout buttons (`components/AdminHeader.tsx:33-69`) | Side menu (desktop), name + role + Sign out on phone, bottom bar ≤ 5 + More (`layout.tsx:241-290`, `scratch-nav.ts:41-73`) | **Keep new** | — |
| Dashboard | Tiles only + pending-approval badge (`AdminDashboard.tsx:90-259`) | Figures + "Needs attention" + clubs, outlet progress, messages, zones (`dashboard/page.tsx:61-521`) | **Keep new** (tile Home is being added by another agent) | — |
| **Redeem (rep)** | One form, all fields on screen; auto outlet look-up; auto club + card count while typing; big "available cards" tiles per club; warning that cards are used for good (`pages/admin/Redeem.tsx:836-1049`) | 4 numbered steps that open one by one; "Look up" and "Check cards" buttons; honest per-channel send result; resend with confirm (`redeem/page.tsx:403-778`) | **Merge** — keep the new steps and honesty; bring back auto look-up, auto card count, big club tiles, the "used for good" warning, plainer quote and status words | 5 × S |
| Allocate / Retrieve | All clubs in one balance table; one form with "+ Allocate / − Retrieve" toggle; no confirm; hierarchy tree with per-club columns (`AllocateCardsToUsers.tsx:1130-1471`) | Club buttons → 5 figures for one club; Allocate / Retrieve tabs; confirm dialog; retrieve preview; flat team table (`allocate/page.tsx:200-698`) | **Merge** — keep new flow; add an all-clubs balance table and a "redeemed %" column; tree view is Phase 2 | S + S (+ L) |
| Transactions | No single screen — split over Redeem's list, Approve and Reports | One filtered list for everyone, scoped, with resend and Excel (`transactions/page.tsx:159-552`) | **Keep new**; add card-number search | S–M |
| Unclaimed links | Not found as a screen (resend icons on Redeem list only, `Redeem.tsx:1146-1183`) | Own screen with delivery state and resend (`unclaimed/page.tsx:111-379`) | **Keep new**; for a rep with no team it repeats "My redemptions" — owner to choose | S |
| Card History | Searchable timeline: card, action, from → to, by, when (`CardHistory.tsx:170-262`) | Not found in `/scratch` (only the redemption-history Excel). Data exists (`ScratchAllocation`, `ScratchAllocationHop` in `api/prisma/schema.prisma:5586,5614`) but no read endpoint | **Take old** | L |
| Reports | 5 on-screen tabs: club totals, daily/weekly chart, redeemed rate per person, login history, redemption history; Excel on 3 (`Reports.tsx:520-760`, `FLOWS.md:136-143`) | One Excel download with filters; only HO / Gifsy / MIS / ZNM / NSM (`reports/page.tsx:75-142`) | **Keep new** for the Excel; charts / redeemed rate / login history = Phase 2 (owner may pull forward) | M–L each |
| Approvals | 26-column table, one row per card, icon buttons, "mark pending" undo, Excel round-trip (`ApproveTransactions.tsx:629-1008`) | Totals tiles, status tabs, card cards with Approve / Reject + dialog, bulk Excel with preview and full "not applied" list (`approvals/page.tsx:224-769`) | **Keep new** | — |
| Payments | Two big cards "Download" / "Upload" + "Excel format" column list (`Payments.tsx:318-397`) | Totals, numbered payment files, upload preview, background apply, UPI correction, 194R (`payments/page.tsx:124-830`) | **Keep new**; optional "1-2-3" step headings | S |
| Create cards | One 4-field form: count, amount, zone, club (`AllocateCards.tsx:106-170`) | Setup → Cards: prize pool, lines of club + denomination + count, confirm, Excel, batches + cancel (`setup/cards/[campaignId]/page.tsx:64-524`) | **Keep new** | — |
| Campaign / clubs / templates / outlet list setup | Hard-coded in `constants/campaigns.ts`, `constants/redemptionConfig.ts`; outlet names from a back-end collection | Full Setup screens (`setup/campaigns/**`, `setup/clubs/**`, `setup/templates/**`, `setup/outlets/page.tsx`) | **Keep new** | — |
| Manage users / Bulk create users | Gifsy screens (`ManageUsers.tsx`, `BulkCreateUsers.tsx`) — known broken (`docs/KNOWN-ISSUES.md:243-249`) | No scratch screen; the team comes from the platform's employee hierarchy. No link to it from `/scratch` (grep for `href="/admin` / `/sales` in `app/scratch`: none) | **Merge** — link "manage the team" from Setup and from the empty-team message | S |

## 1. Login and campaign choice

**Old.** Mobile → OTP → `navigate("/admin/campaign-chooser")` (`AdminLogin.tsx:206-207,318-319`). The chooser is a
dark full screen, "Please select the scheme", one big logo button per campaign (`CampaignChooser.tsx:42-66`).
After that the header shows campaign tabs (QPS / SPL / QPS 2) on every page (`CampaignToggle.tsx:22-35`,
`AdminHeader.tsx:37-38`). One choice, used by every screen.

**New.** No chooser. Every screen has its own "Campaign" drop-down: the shared one (`_components/scratch-shared.tsx:450-468`,
remembered under `scratch.portal.campaign`, `lib/scratch/me.ts:67`), Allocate's own (`allocate/page.tsx:207-224`),
and Redeem's own, remembered under a **different** key `scratch.redeem.campaign` (`lib/scratch/redeem.ts:292`,
`redeem/page.tsx:421-437`). So a rep who picks campaign B on the Dashboard can land on Redeem with campaign A.
The picker shows even when there is only one campaign (`scratch-shared.tsx:450`, no length check).

**Verdict: Merge (M).** One campaign choice for the whole portal, shown like the old header tabs (with the
campaign's logo/name), saved once and read by every page (Redeem and Allocate included). Hide it when the brand has
one campaign. Plain reason: the rep should choose the scheme once, not on every screen, and never be on the wrong one
by surprise.

## 2. Dashboard / landing

**Old.** Title "Admin Dashboard (ROLE)" and tiles filtered by role; red count on "Approve Transactions"
(`AdminDashboard.tsx:82-185`). No figures.
**New.** "Dashboard — You and your team / Whole brand", 4 figures, "Needs attention" list with links into filtered
lists, clubs, outlet progress, messages, zones (`dashboard/page.tsx:61-69,319-328,334-521`).
**Verdict: Keep new.** The tile Home is being built by another agent, so no change here.

## 3. Redeem — the field rep's main screen (most important)

**Who.** Old: every role, the rep's only real screen (`roleAccess.ts:46-56`). New: SALES only, any rung that holds
cards (`reports.rules.ts:60`, `redeem/page.tsx:451-455`). HO / Gifsy can no longer redeem (decided, OQ-3). Keep.

**Old flow (`Redeem.tsx`).** Clicks / fields to finish: 4 clicks, 4 typed fields.
1. Dashboard tile "Redeem" (1 click).
2. Top: yellow warning "Scratch card will be blocked for future use once it is redeemed…" (`:836-843`), then one big
   number tile per club "N Available cards" (`:846-868`).
3. One card "Send Redemption Link", all fields visible in a grid (`:871-1047`):
   Outlet ID → after 0.5 s the name fills in by itself and a toast says "Outlet found" (`:135-167`); a red hint under
   the ID says "Club X, Cases already sold Y, Enter more than Y Cases" (`:886-896`).
   Outlet mobile + "Send OTP" (1 click) → 6 OTP boxes + "Verify" (1 click) → "✓ Mobile number verified" (`:910-962`).
   "Number of Cases to be Sold" → club and card count fill in **as you type**, in two locked boxes with labels
   "Club (Auto-calculated)" and "Scratch Cards to Redeem" (`:964-1012`, `:396-441`).
   "Submit & Share Links" (1 click, `:1035-1046`).
4. Success: toast "Cards blocked and redemption links shared!" and the form clears for the next outlet (`:782-796`).
5. Below: table of my transactions, rows expand to card numbers, two **unlabelled** icon buttons to resend SMS /
   WhatsApp (`:1052-1251`); a one-line "Total transactions: N | Scratched: M" (`:1256-1260`).

Old problems (do not copy): "OTP sent successfully!" even when sending failed (`:359-363`, KNOWN-ISSUES X6/D0);
the Submit button simply disappears when redemption is switched off (`:1035`); "Insufficient cards" only after
pressing Submit (`:622-627`); changing the outlet after typing cases keeps the old figures (KNOWN-ISSUES D7);
"Number of Cases to be Sold" does not say it means the running total.

**New flow (`redeem/page.tsx`).** Clicks / fields: 5–6 clicks, 3–4 typed fields.
1. Bottom-bar "Redeem" (Redeem is first for SALES, `scratch-nav.ts:51`).
2. Title "Redeem to an outlet" + one-line purpose (`:406-407`). "Campaign" drop-down with "(CODE)" and "— closed"
   (`:421-437`), then small badges "Club: you hold N" (`:438-446`).
3. If the rep holds 0 cards: a **red error box** "You hold no cards for this campaign. Ask your manager…" (`:451-453`).
4. Card "New redemption — All four steps are checked again on the server when you submit." (`:457-460`). Steps
   open one at a time:
   1. Outlet ID + **"Look up" button** (`:467-492`) → summary: "In the outlet list / Not in list", "Club: X",
      "N cases so far · K cards given of CAP", registered mobile in full with a lock (`:496-526`).
   2. Mobile (pre-filled from the outlet list, `:287-288`) + "Send OTP" with resend countdown → OTP field (one box,
      phone auto-fill) + "Verify" → "Mobile verified. Change number" (`:530-596`). Test-server note in amber (`:555-563`).
   3. "Cumulative cases sold (this campaign)" + **"Check cards" button** (`:600-622`) → blue box
      "Club: N cards for this outlet now" and one dense line "A → B cases · earns E in total, G already given · you
      hold H" (`:625-636`).
   4. "Submit and send the link" (`:641-652`).
5. Result card replaces the form: "3 cards (Gold) given to Outlet", ref + mobile, a green / amber / red box per
   channel, "Send a new link" if anything failed, "Redeem another outlet" (`:657-683`); it scrolls into view (`:143-147`).
6. "My redemptions": one line per redemption, a badge **per channel** such as "WhatsApp: Sent — waiting for delivery
   report" (`:704-737`, words from `lib/scratch/redeem.ts:196-201`), labelled "Send a new link" with a confirm box
   that says the old link will stop (`:757-778`). Paging "Showing N — there are more" + "Show more" (`:741-752`).

New is clearly better at: never a false "sent" (`deliveryBanner`, `lib/scratch/redeem.ts:262-280`); changing an
earlier field clears later ones (`:221-248`); late answers dropped (`:259-268`); OTP expiry recovered in place
(`:358-371`); closed campaign / no cards explained before the rep starts (`:450-453`); labelled resend with confirm;
big touch targets (`min-h-11`, `:730`). **Keep all of that.**

Where the old one was easier for a rep — verdicts:

| # | Difference | Verdict | Why (plain words) | Effort |
|---|---|---|---|---|
| R1 | Old found the outlet by itself after typing; new needs "Look up" | **Take old** (keep the button too, run look-up automatically ~0.5 s after typing stops, keep the late-answer guard) | One less button; the rep sees the outlet name straight away | S |
| R2 | Old showed club + cards while typing cases; new needs "Check cards" | **Take old** (auto-check ~0.6 s after typing stops; button stays as retry) | The rep sees what the outlet gets without hunting for a button | S |
| R3 | Old: two labelled boxes "Club" and "Scratch cards"; new: one dense line with arrows | **Merge** — two big labelled figures ("Club: Gold", "Cards now: 2"), the detail line small underneath | The two numbers the rep needs should be the biggest thing on screen | S |
| R4 | Old: big per-club "Available cards" tiles on top; new: small badges | **Take old** (tiles, from the same `clubs[].held` data) | Reps think "how many cards do I have left" first | S |
| R5 | Old: warning "card is used for good once redeemed, even if declined"; new Redeem: not found (only on Approvals, `approvals/page.tsx:520`) | **Take old** — one line in step 4 next to Submit | The rep should know before giving cards that they cannot come back | S |
| R6 | Old hint "Enter more than Y cases"; new says "Y cases so far" in the outlet box | **Merge** — put "Enter the outlet's total so far — more than Y" as the help text of the cases field | Ties the history to the field the rep is filling | S |
| R7 | New card subtitle "All four steps are checked again on the server…" | **Merge** — replace with plain words, e.g. "Fill the steps in order. Nothing is given until you press Submit." | "Server" means nothing to a rep | S |
| R8 | New: "You hold no cards" shown as a red error | **Merge** — show as an amber/neutral notice | It is a normal state, not a failure; red scares reps | S |
| R9 | New "My redemptions": one badge per channel with technical words ("Sent — waiting for delivery report", "No delivery report after 24 h") | **Merge** — one simple status per row for SALES ("Link reached outlet" / "Link not delivered — send again" / "Sending…"), full per-channel detail on tap | The rep needs "do I have to do something?", not the delivery report | M |
| R10 | Old one-line total "Total transactions: N \| Scratched: M" | **Take old** — add "N given · M scratched" over My redemptions (only if the server gives totals; the list is paged, so do not count the loaded page) | Quick sense of progress | S (if the total is already returned; else M) |
| R11 | Old 6 separate OTP boxes; new one field with phone auto-fill | **Keep new** | Auto-fill from the SMS is faster on a phone; no OTP-box component in `components/ui` | — |
| R12 | Old form clears after submit; new shows a result card + "Redeem another outlet" | **Keep new** | The rep must see if the link really went out | — |
| R13 | Steps open one by one (new) vs all fields at once (old) | **Keep new** | Fewer things to look at; wrong order is impossible | — |

## 4. Allocate / Retrieve

**Who.** Old: everyone except reps (`roleAccess.ts:34-42`). New: HO, Gifsy, and sales people with someone below them;
MIS view only (`reports.rules.ts:59`, `allocate/page.tsx:316-320`).

**Old (`AllocateCardsToUsers.tsx`).** Same yellow "used for good" warning (`:1122-1128`); "My Card Balance" — one
table, **all clubs at once**: Received / Allocated / Self Redeemed / Total Redeemed / Available to Allocate
(`:1131-1176`); one form: big "+ Allocate Cards" / "− Retrieve Cards" toggle (`:1182-1198`), optional role filter and
"Which HQ" accordion filter (`:1201-1284`), searchable "Employee HQ" picker (`:1286-1343`), Club drop-down showing
"(N available)" (`:1345-1363`), count, one button (`:1377-1383`). **No confirm**; result by toast, including
"Allocated 3 of 5 … please retry those" (`:907-915`). "Card Distribution Overview" — a fold-out tree of the team with
allocated / redeemed per club (`:1459-1472,1489-1600`).

**New (`allocate/page.tsx`).** Campaign drop-down (`:207-224`); club buttons (`:322-328`); five figures **for the
chosen club only**: Received / Allocated / Held / Self-redeemed / Team-redeemed (`:330-345`); "Cards held by removed
users" with one-click Retrieve (`:347-348,424-463`); Allocate / Retrieve tabs (`:353-379`); Allocate = searchable
"Give cards to" + count + confirm dialog (`:510-545`); Retrieve = team or removed user + count + "Review retrieval"
showing exactly whose counts drop, then confirm (`:633-696`); success box stays after refresh (`:63-77,146-170`);
flat "Team balances — Club" table with "Reports to" column, search and paging (`:384-403`).

| # | Difference | Verdict | Why | Effort |
|---|---|---|---|---|
| A1 | Old: all clubs in one table; new: one club at a time | **Take old** — add a small "My cards — all clubs" table above the club buttons | A manager sees every club at once without clicking each | S |
| A2 | Old "Available to Allocate"; new "Held" | **Merge** — rename "Held" to "In hand (can give)" or similar | "Held" is not a word reps use | S |
| A3 | Old Redeemed Rate (Reports) gave "redeemed %" per person; new team table has the counts but no % | **Merge** — add a "Redeemed %" column to Team balances | Managers want to see who is not using their cards | S |
| A4 | Old hierarchy tree; new flat table | **Phase 2 (Take old if pulled forward)** — "card distribution tree view" is a listed non-goal (design `:80`) | Tree is easier for big teams, but owner already parked it | L |
| A5 | Old: no confirm, partial results by toast; new: confirm + retrieve preview + in-place success | **Keep new** | Stops mistakes and shows exactly what changed | — |
| A6 | Old role + HQ filters before picking a person; new one searchable list | **Keep new** | One search box is simpler | — |
| A7 | "Used for good" warning | **Take old** — same one line as R5 | Same reason | (in R5) |

## 5. Transactions (new only; old pieces were on Redeem, Approve and Reports)

**New** (`transactions/page.tsx`): everyone; SALES see self + team with "Me and my team / Only mine" (`:174-176`);
filters progress, club, outlet list, dates, search "Outlet ID, name or ref" (`:170-266`); Excel for allowed roles
(`:268-271`); row opens to cards (`:459`); "Send a new link", Gifsy "Get link" (`:506-527`); amounts hidden for SALES.
**Verdict: Keep new.** One gap vs old Approve, which searched by card number (`ApproveTransactions.tsx:669`):
**Merge (S–M)** — let the search box also take a card number (needs the server filter), so a dispute about one card
can be found in one step.

## 6. Unclaimed links (new only)

Old: no screen; resend icons only while the transaction was "created" on the Redeem list (`Redeem.tsx:1146-1183`).
New: own screen with progress, delivery and "Send a new link" with confirm (`unclaimed/page.tsx:111-379`).
**Verdict: Keep new.** Owner choice (S): for a rep with nobody below them, Unclaimed and Transactions show the same
rows as "My redemptions" on Redeem — three places for one list. Option: hide Unclaimed (and Transactions) for SALES
with no team, or keep them. Change sits in `navFor` (`api/src/scratch/reports/reports.rules.ts:55-66`), scratch
module only.

## 7. Card History (old only)

**Old** (`CardHistory.tsx:170-262`): "Scratch Card History — Card Timeline", search by card or user, columns Card,
Action, From → To, Performed by, Date & time; managers see their chain. **New:** not found in `/scratch` pages (grep
"history" in `app/scratch` finds only the redemption-history Excel). The data is stored (`ScratchAllocation`,
`ScratchAllocationHop`, `api/prisma/schema.prisma:5586,5614`) but no controller lists it (scratch controllers'
`@Get` routes checked).
**Verdict: Take old (L).** A read-only "Card history" (search one card → created, allocated hop by hop, retrieved,
given to outlet, scratched, approved, paid) answers "where did this card go?" without asking Gifsy. Needs a new
read endpoint + page; scope by hierarchy like Transactions.

## 8. Reports

**Old** (`Reports.tsx:520-760`, `FLOWS.md:136-143`): on-screen tabs — Scratch Cards per club, Weekly Redemption
chart, Redeemed Rate per person (xlsx), Login History (xlsx), Redemption History (xlsx). Open to all except reps.
**New** (`reports/page.tsx:75-142`): one "Redemption history (Excel)" with filters; menu only for HO / Gifsy / MIS /
ZNM / NSM (`reports.rules.ts:63`); others are pointed to Transactions / Unclaimed (`:60-73`). On-screen club totals
are on the Dashboard.
**Verdict: Keep new** for the Excel (server-built, masked). Charts, redeemed rate and login history are Phase 2
(design `:79-80`) — owner may pull any forward (each M–L). A3 above covers redeemed % cheaply.

## 9. Approvals

**Old** (`ApproveTransactions.tsx`): approver / admin / gifsy; 26-column table one row per card (`:688-753`); three
icon buttons Approve / Mark pending / Decline (`:862-924`); dialogs with optional / required remark (`:937-1008`);
Download Excel / Bulk Upload (`:639-661`); every approver sees everything.
**New** (`approvals/page.tsx`): CLIENT_ADMIN + Gifsy; totals tiles (`:234-238`); tabs Pending / Approved / Rejected
(`:260-280`); filters incl. "Not in list" (`:292-344`); one card per row with "Scratched / UPI given" (`:431`), Approve /
Reject buttons with words (`:453-460`); dialog warns on not-in-list outlets and that a decision is final
(`:509-541`); bulk Excel with preview and full "rows not applied" file (`:624-769`).
**Verdict: Keep new.** Old "mark pending" undo is gone on purpose (decisions final, D12). Note for the owner: Bajaj's
old separate "approver" role maps to CLIENT_ADMIN, who can also allocate.

## 10. Payments

**Old** (`Payments.tsx:318-397`): two big side-by-side cards "Download Payments" / "Upload Payments" and an "Excel
Format" list of the five columns. Known money bugs (KNOWN-ISSUES D1, D0).
**New** (`payments/page.tsx`): one-line purpose "create a payment file, send it to the bank, then upload the bank's
result" (`:128-131`), six totals tiles (`:189-194`), unpayable / no-amount lists in red (`:198-223`), "Create a
payment file" (`:279-314`), upload rules spelled out (`:587-590`), preview, background apply, failures, UPI fix, 194R.
**Verdict: Keep new.** Optional **Merge (S)**: number the three sections "1. Create file · 2. Pay in the bank ·
3. Upload result", like the old two-card layout, so a new Gifsy operator sees the order at a glance.

## 11. Setup (Gifsy)

- **Create cards.** Old: one form — count, amount, zone, club (`AllocateCards.tsx:106-170`), no checks on blank zone /
  zero amount (KNOWN-ISSUES D16). New: prize pool, multi-line form + confirm, Excel with preview, batches + cancel
  with reason (`setup/cards/[campaignId]/page.tsx:64,223-290,353-424,457-524`). Zone is now automatic. **Keep new.**
- **Campaigns, switch, clubs & bands, templates & look, outlet list.** Old: hard-coded constants
  (`constants/campaigns.ts`, `constants/redemptionConfig.ts`) and a back-end switch. New: real screens
  (`setup/campaigns/page.tsx:71-91`, `setup/campaigns/[campaignId]/page.tsx:112-157`, `setup/clubs/[campaignId]/page.tsx:272-328`,
  `setup/templates/[campaignId]/page.tsx:158-241`, `setup/outlets/page.tsx:292-477`). **Keep new.**

## 12. Manage users / Bulk create users (old only)

Old Gifsy screens (`ManageUsers.tsx`, `BulkCreateUsers.tsx`), with serious bugs (only ISR rows, mobile not saved,
operator signed in as the last user — KNOWN-ISSUES U1–U4). New: the team is the platform's employee hierarchy; the
empty-team text says "Add the team in the employee hierarchy first" (`allocate/page.tsx:411`) but there is no link.
**Verdict: Merge (S)** — add a "Manage the sales team" link (Gifsy only) in Setup and in that empty message, pointing
to the existing hierarchy screen. Do not rebuild user screens inside `/scratch`.

---

## Take old / Merge — recommended changes (prioritised; owner decides)

| # | Change | Screen | Verdict | Effort |
|---|---|---|---|---|
| 1 | Find the outlet automatically after typing (keep "Look up" as a fallback) | Redeem | Take old (R1) | S |
| 2 | Show club + card count automatically after typing cases (keep "Check cards" as retry) | Redeem | Take old (R2) | S |
| 3 | Show "Club" and "Cards now" as two big labelled figures; detail line small | Redeem | Merge (R3) | S |
| 4 | One campaign choice for the whole portal (header tabs like old), same memory on every page incl. Redeem; hide when only one campaign | All | Merge (§1) | M |
| 5 | Big per-club "cards you have" tiles at the top of Redeem | Redeem | Take old (R4) | S |
| 6 | One-line "given cards are used for good, even if head office rejects them" on Redeem (step 4) and Allocate | Redeem, Allocate | Take old (R5/A7) | S |
| 7 | One simple link status per row for reps ("reached outlet" / "not delivered — send again"), details on tap | Redeem | Merge (R9) | M |
| 8 | Plain words: help text "outlet's total so far — more than Y"; replace "checked again on the server"; "no cards" as amber not red; "Held" → "In hand" | Redeem, Allocate | Merge (R6–R8, A2) | S |
| 9 | All-clubs balance table on Allocate + "Redeemed %" column in Team balances | Allocate | Take old / Merge (A1, A3) | S + S |
| 10 | Card History screen (one card's full trail) | New screen | Take old (§7) | L |
| 11 | Card-number search in Transactions | Transactions | Merge (§5) | S–M |
| 12 | "Manage the sales team" link for Gifsy from Setup and the empty-team message | Setup, Allocate | Merge (§12) | S |
| 13 | "N given · M scratched" total over My redemptions | Redeem | Take old (R10) | S–M |
| 14 | Hide Unclaimed / Transactions for reps with no team (owner choice) | Nav | Owner choice (§6) | S |
| 15 | Number the Payments sections 1-2-3 | Payments | Merge (§10) | S |
| 16 | Pull forward any Phase 2 item: team tree view, weekly chart, login history | Allocate, Reports | Phase 2 | L each |

Everything else: **Keep new** (approvals, payments engine, setup, transactions, unclaimed, shell, honest send
results, confirm dialogs, retrieve preview, phone layout).
