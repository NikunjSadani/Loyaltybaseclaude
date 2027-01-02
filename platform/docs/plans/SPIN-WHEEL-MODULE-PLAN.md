# Spin-the-Wheel Module — Plan, Decisions & Design (LIVING DOCUMENT)

> Read this first for any wheel work in Loyaltybase. The owner decides every trade-off; anything marked **OPEN** or
> **DEFAULT** is not final. ⚠️ = PLATFORM-WIDE (shared code reaching every client) — needs the owner's explicit
> in-session approval before it is built, and again before it is pushed.
>
> Branch / worktree: `feat/spin-wheel` at `.claude/worktrees/spin-wheel` (from `develop` `6d0e0650`, 2026-12-24).
> Source of the experience: repo `NikunjSadani/Spin-the-wheel`, `main` `182abde` (screens, sounds, draw rules).
> Closest precedent: `SCRATCH-CARD-MODULE-DESIGN.md` / `-PLAN.md`.

## 1. Status

| Item | State |
|---|---|
| Approach (module inside Loyaltybase, own backend, same screens) | Approved by owner 2026-12-25 |
| Design | v4, 2026-12-25: owner's answers applied; v1 and v3 independently reviewed (§13). **§14 build rules win over any looser wording above them** |
| Shared-code changes (§9) | Approved for building 2026-12-25; owner approved the push to staging 2026-12-29. Production needs a separate OK |
| Code | Phase 1 built and **on staging since 2026-12-29** (`85a2a9b4`, 3 add-only migrations applied to `gifsy_staging`). **Not on prod.** Switch ON for the Bajaj staging client only. Checked there: set-up, list upload, link sign-in, spins, gift, claim with PAN photo in real storage, results, Excel, sales view; the visitor address is stamped by the edge; Deoleo, Client B and Pladis have no wheel. Test campaign `STGTEST1` (https://uat-bajaj.gifsy.in/spin/stgtest1), ends 2027-01-12. **Not checked:** real phones, real OTP / SMS / WhatsApp, partner-portal door on staging (checked locally). |
| Phase 2 (claim checking, editing, delivery, messages) | Built 2026-12-29, **on staging since 2026-12-30** (`86565b60`, merged with `develop`). **Not on prod.** Staging check 2026-12-30 (Bajaj staging, STGTEST1): claims list, one claim, messages, history and staff pages answer; the outlet link opens; refused without sign-in and from inside Deoleo. Later that day the one test claim (TEST Shop Winner) was edited, approved, marked sent and marked delivered through the staff pages; a wrong pincode and sending before the tax decision were refused. Its tax decision is a test note ("TEST ONLY, no real tax decision"), NOT a CA answer. Delivery reports are off on staging, so "Sent" there only means MSG91 accepted the message. No new migration and no shared file changed since phase 1. Checked on the laptop: independent audits with re-checks (server, UI/UX), every flow in a real browser, two race tests on a real Postgres (19/19, 9/9), files saved by real Microsoft Excel, full test run green (14,694 server, 8,774 screen, after the merge). **Not checked:** messages really going out (no provider locally; test template ids on staging), real phones. Known limits: end of §15. **2027-01-01:** All claim and delivery steps tried on staging 2027-01-01 with 5 made-up shops (send back + correction, edit, cancel, failed, returned, lost + replacement, undo, proof files, bulk files with refused rows); stock and both report files agree. Shops STG-CLA to STG-CLE; 6 of the 8 winners are used. Found: parcel and proof dates showed a false "12:00 am"; fixed, on staging since 2027-01-01 (`351d5148`) |
| Phase 3 (reports, tax recording, clean-up) | Started 2026-12-31 (owner). **Reports: on staging since 2027-01-01** (`6eff6942`, §16); files, access and page checked there as Gifsy; client-admin view checked on the laptop only. Tax recording waits for the CA. Clean-up not built: nothing is due before December 2033 |
| Production release | Prepared 2027-01-02, **not released**: wheel-only branch, steps and message templates in [`SPIN-WHEEL-RELEASE.md`](SPIN-WHEEL-RELEASE.md) |
| Waiting on others | O1: CA / legal answer. Does not block phase 1 |

## 2. Decisions

| # | Decision | By |
|---|---|---|
| S1 | Build as a Loyaltybase module, switched on per client. Copy the screens closely; do not reuse Firebase | Owner 2026-12-25 |
| S2 | Must serve every client type and mix: loyalty, scratch-only, wheel-only | Owner 2026-12-25 |
| S3 | **Physical gifts only for now.** Vouchers, cash and points are out; Voucher Dispersal is not touched | Owner 2026-12-25 (replaces the earlier gifts + vouchers + cash answer) |
| S4 | Gifsy sets up and runs campaigns. No client approval of winners; Gifsy checks PAN/address, then sends | Owner 2026-12-25 |
| S5 | Client sales team: view only | Owner 2026-12-25 |
| S6 | Spins are uploaded, not calculated from sales or targets | Claude's recommendation, taken under the owner's "go with it" 2026-12-25 |
| S7 | A winner chooses a gift from their tier; the wheel lands on Prize / Try Again | As S6 |
| S8 | Spins belong to the OUTLET, not the mobile | As S6 |
| S9 | One common campaign link for outside outlets; mobile + OTP; only listed numbers | As S6 |
| S10 | Bajaj's current Firebase wheel stays; no data moved | Owner 2026-12-25 |
| S11 | After a win, remaining spins always lose and the outlet is NOT told, as today (Claude recommended telling them) | Owner 2026-12-25 |
| S12 | Spinning AND gift selection close when the campaign stops. A winner who has not chosen by then loses the gift | Owner 2026-12-25 |
| S13 | Nothing is open to the outlet after the campaign stops, including address / PAN and corrections. Gifsy collects missing details outside the system and enters them | Owner 2026-12-25 |
| S14 | Every winner gives PAN number + photo, except registered outlets whose PAN is already approved | Owner 2026-12-25 |
| S15 | An unlisted number is told at once; no OTP is sent | Owner 2026-12-25 |
| S16 | Zonal admins (ZTMSE) see wheel results for their zone in the first version ⚠️ | Owner 2026-12-25 |
| S17 | A Gifsy admin can edit anything a winner submitted: address, PAN number, PAN card photo and any other uploaded image, before or after the campaign stops | Owner 2026-12-25 |
| S18 | A winner who signs in again after finishing the claim keeps seeing the wheel with 0 spins ("No Spins Left" on tapping Spin), as in the original. Not their gift or its status (Claude recommended showing them) | Owner 2026-12-31 |

### Open / defaults

| # | Item | Default used |
|---|---|---|
| O1 | Tax rule for chance prizes (old 194B / new s.393, vs 194R), and whether the draw is legally fine. **CA / legal answer needed** | No real gift is sent until recorded (§8.2). Owner 2026-12-27: CA not asked yet; a note for them was drafted |
| O2 | How long data is kept | **Everything 7 years, winners and non-winners** (owner 2026-12-31; replaces 365 days for PAN photos): mobiles, names, addresses, PAN numbers and photos, proof files, edit history. No clean-up runs yet (phase 3). Rows stamped `filesDeleteAfter` with 365 days before this change must be moved to 7 years before any clean-up runs |
| O3 | Closing date and time shown on the wheel page, because S12 forfeits unchosen gifts | Shown |
| O4 | Wording of the PAN sentence. It is the last paragraph of the terms and conditions, not a line on the claim form (owner, 2026-12-27); owner / CA to approve the wording before a real event | "If you win, your PAN number and PAN card photo will be used to check and deliver your prize and to meet tax rules." |
| O5 | Side-by-side check of the ported screens against the running old app (§5 acceptance) | Stills compared 2026-12-27 on the link door: close match. Claim form, terms and timings are repeated on the final screens. **Font: keep Poppins** (owner, 2026-12-27); the old build asks for it but never loads it |

## 3. Who sees what

| Role | Access |
|---|---|
| Gifsy admin (working in the client) | Everything |
| Client admin, MIS | Read-only results and reports. Win chances are NOT shown |
| Sales team | Read-only: unused spins, wins, unfinished claims for outlets in their own team. No PAN or win chances |
| Zonal admin | Same view as sales, for their zone |
| Outlet | Its own spins, gift and claim |

Sales visibility = the outlet's Loyaltybase sales assignment when linked, else the "Employee code" in the upload, applied
with the shared downline helper `descendantSalesUserIds`. A zonal admin's zone is the manager's downline from
`api/src/sales/zonal.ts`; the wheel list's free-text zone is never used for access. Outlets with neither mapping are shown
to client admin, MIS and Gifsy, and counted in a visible "not mapped to anyone" figure.

## 4. How an outlet gets in

### 4.1 Building the list
1. **Pick from Loyaltybase:** filter by type, zone, state or outlet ID, then set tier, zone and spins.
2. **Excel:** mobile, name, tier, zone, spins; optional outlet ID, state, cases purchased, email, employee code, win chance.

Scratch-only and wheel-only clients normally have no Loyaltybase outlets to pick, so they use Excel with employee codes.

### 4.2 One outlet, one entry
Every row is checked against the file AND the existing entries, by outlet ID and by mobile.

| Case | Result |
|---|---|
| Outlet ID matches a Loyaltybase outlet (ignoring case and repeated spaces) | Linked |
| No outlet ID, and the mobile is known (below) | Held: "same outlet", give it its own outlet ID, or leave out |
| Outlet ID matches nothing registered or listed, and the mobile is known (for example an ID that lost its leading zeros in Excel) | Held: "same outlet", "really a different outlet", or leave out |
| A number ID that matches nothing, but equals a listed or registered ID, or another row of the file, apart from leading zeros | Held, whatever its mobile; every match is shown |
| New rows of one file share a mobile and not every ID is registered | The unregistered ones are held; the other rows are named |
| The outlet is blocked (4.3) | Rejected with the plain reason |
| Same mobile on several outlets | Each needs its own outlet ID. No question when every ID is registered; otherwise the uploader must say they are different |
| Row with a registered outlet's own ID, mobile differs from the registered one | Rejected with the reason |
| "Same outlet" chosen for a registered outlet that signs in with another number than the row's (its second number, or an ID that lost its zeros) | Listed and linked under its Loyaltybase ID with its CURRENT number; a note says that the row's number is not used |
| "Same outlet" that could not be saved (already won, tier frozen, needs "Link to outlet") | Said beside that outlet (`cannotSave`) before anything is chosen; those that can be saved are shown first. A fault that stops the row whatever is chosen, such as an unknown tier, is said once on the row, which then offers only "leave out"; "different outlet" and "its own outlet ID" are offered only when they could be saved |
| Mobile belongs to active client staff | Warning the uploader must accept |

A held row shows at most 10 known outlets and 5 other rows of the file, with the true numbers beside them. Everything is decided
on all of them, and a decision counts only while the whole set is the same. "Same outlet for all" decides exactly the rows where
one outlet matches in all and that answer can be saved. The work grows with the rows, never with their square: one odd file would
otherwise hold the slot for long work (§14.2) and freeze the server for every client.

A mobile is **known** when it is an entry's current mobile, one it had before ("Change mobile", "Link to outlet", or an uploaded
number that Loyaltybase has since replaced), or ANY number of a registered outlet: the outlet's, its partner's and the login's.
Only the current one (4.3) signs in. When an entry's ID was registered later but is not linked yet, the registered numbers count as
that entry's. Preview, confirm, "Change mobile" and "Link to outlet" all use this one check (`api/src/spin/list/known-mobile.ts`).

"Change mobile" is refused when an outlet without an ID would share a number that another outlet holds now. A number another outlet
only had earlier gives a warning Gifsy can accept. "Link to outlet" is refused, naming the other entry, when it would move this
entry onto a mobile another entry holds, unless each has its own registered outlet ID. When the two already share that mobile,
linking is allowed after a warning that names the other entry. Linking always asks first, naming the registered outlet, its ID and
its current mobile, because a link cannot be removed.

"Change mobile" and "Link to outlet" are separate actions that keep the same entry and its spins; an upload never does
either silently. Spins change by "add N" or "set total to N" (never below spins used). Added spins are refused for an entry
that has already won. Tier and zone are frozen after the first spin.

An upload shows the spins of the whole list before and after it, and the most for one outlet of the file. Rows still waiting for a
choice are not counted. A saved upload keeps its own numbers.

### 4.3 The two doors
| | Portal door | Link door |
|---|---|---|
| Who | Linked outlet with a partner login | Any listed outlet, linked or not |
| Path | `/partner/spin` | `/spin/<campaign code>` on the client's domain |
| Identity | Partner session via the existing `resolveActivePartnerId`; the header alone is never trusted | OTP to the listed mobile, then a wheel-only session |
| More than one listed outlet | "Choose your outlet" step | Same step |

The portal selects a partner, not an outlet, and one partner can own several outlets; hence the step on both doors. Both
doors reach the same entry, so spins can never be used twice.

Each outlet in the list carries `step`, from the same function as its own page (`play/spin-step.ts`): `SPIN`, `FINISHED`,
`CHOOSE_GIFT`, `CLAIM`, `THANK_YOU` or `CLOSED`. So an owner of several shops sees where a gift still waits. The list never
names the gift, the win, a chance or a loss reason. The portal also lists outlets of paused and not yet started campaigns:
there `step` is where the outlet stands, but its page opens only while the campaign is live.

**The owner's other shops (portal only).** Each shop of a group has its own partner, and the portal answers for the active one.
So that a gift waiting at another shop is not lost, `GET spin/partner/outlets` answers:

- `outlets`: the rows of the active partner, as before;
- `others`: `[{ partnerId, entries }]`, one item per other shop this login may switch to, with rows exactly like `outlets`.
  Shops with nothing open are left out; `[]` when there are none.

`resolveOperableContexts` alone decides which shops these are (same client, group and phone; no login of their own, unless it is
the login's own shop), never anything the browser sends. The filters are those of `outlets`, and the outlet must also be active. A
shop whose current mobile differs is left out silently; `MOBILE_CHANGED` still depends on the active partner only. This is
information, not access: to open, spin, choose or claim there, the owner switches to that shop first.

**Terms and conditions (both doors).** The campaign answer carries `terms` and `termsHash`: the campaign's own terms, then the
PAN sentence as the last paragraph (the campaign's `consentText`, or the default in O4). One function builds the text
(`termsOf` in `play/play-rules.ts`).

- The outlet ticks the box, and the page sends that `termsHash` with the spin and the claim. The server saves the hash, the
  time and the acting mobile on the entry (`SpinEntry.termsHash`, `termsAcceptedAt`, `termsMobile`) in the same transaction as the
  spin or claim. The first time is kept.
- A tick belongs to the person: it counts only while `termsMobile` is the outlet's current mobile (10 digits, however it is
  written elsewhere). A new number is asked again, and its tick replaces the saved one with its own time.
- Every outlet row (`outlets`, `others`, link list) has `termsAccepted`: true only for exactly the current text, ticked by the
  current mobile. While true, the hash may be left out. A tick counts for that entry only, at both doors.
- Refusals, 409, both with the current `terms` and `termsHash`, nothing saved: `TERMS_CHANGED` (another version was ticked) and
  `TERMS_NOT_ACCEPTED` (this mobile never ticked and no hash was sent).
- A repeated spin still gets its saved result after a change of the terms. Choosing a gift needs no hash.
- At the claim the win keeps its proof: `SpinWin.consentText` now holds the FULL terms accepted, and `consentAt` the time
  that agreement was first saved: the first spin or claim sent with the tick, so never earlier than the tick itself.
- An outlet that ticks again (new terms, or a new mobile) replaces its agreement; the earlier one stays in the history
  (`TERMS_REPLACED`), and a corrected claim keeps the earlier `consentAt` and `consentText` there too. **Phase 2:** decide how
  a claim that Gifsy enters for an outlet records the agreement.

**Which mobile:** linked with a login → login `User.phone`; else `ChannelPartner.phone`; else `Outlet.phone`; else the
uploaded mobile. One helper (`api/src/spin/core/current-mobile.ts`) decides this for matching, OTP, session checks and
messages, with three outcomes: a number held in Loyaltybase; none held, so the uploaded mobile is used; or **blocked**, with a
plain reason for staff. Only an empty number moves on to the next one. If the number that counts cannot be used (login switched
off or removed, partner or outlet removed, not a valid mobile), the outlet is blocked and no older number is used, because it
may belong to someone else by now.

**Wheel-only session:** random token in an httpOnly cookie, stored hashed, bound to client + campaign + mobile, 12 hours,
revocable. Every write re-checks that the mobile is still the outlet's current one. No other API accepts it.

## 5. Outlet experience

Ported from the current wheel: login → access check → wheel → gift carousel → claim form → thank you.

| Item | Treatment |
|---|---|
| Wheel, timing, sounds, confetti, carousel, forfeiture warning, "Cases purchased / Eligible" card | Kept (card hidden when no cases are uploaded) |
| Popups, including "complete your remaining spins to claim" after a win | Kept word for word (S11) |
| Logo, colours, tier names and colours, zones | Set per campaign |
| Login and access check | Skipped at the portal door |
| Claim form | Name, address, PAN, PAN photo. Prefilled from KYC when linked, and the name from the list otherwise (the winner can change it); PAN + photo skipped when already approved |
| Consent for using PAN | No line on the claim form: it is part of the terms and conditions (owner, 2026-12-27) |
| "Terms & Conditions" tick box | At the link door at sign-in, and in the portal before the first spin (owner, 2026-12-27). The server refuses a spin or claim without it (§4.3) |
| Closing date and time | Added (O3) |
| Spin history after a refresh or new sign-in | Kept: the outlet answer lists its own spins (number and result only) |
| WhatsApp on claim submission | Kept. The answer does not wait for older unsent messages; those are sent by the next claim, by any opened outlet page (at most once a minute) or by the timer |
| Email and cases in the admin table and Excel | Kept |
| SM / ASM / SO HQ export columns | Replaced by the sales mapping |
| "Start a new event" roster archive | Replaced by creating a new campaign; old ones stay readable |

**Gift selection opens** when the outlet's spins reach zero, as today, and only while the campaign is live. A winner with
unused spins when the campaign stops loses the gift (S12).

The current app uses `framer-motion`, React 18 and Tailwind 3; Loyaltybase has React 19, Tailwind 4 and no
`framer-motion`. Plan: add `framer-motion` (wheel pages only) and port styles into a wheel-scoped stylesheet.
Acceptance = side-by-side screenshots against the current app at 360 px and desktop.

## 6. Data model (new tables, all carry `clientId`)

| Table | Holds |
|---|---|
| `SpinCampaign` | code, name, start / end, status DRAFT / LIVE / PAUSED / CLOSED, look, templates, terms, tax setting |
| `SpinTier` | name, colours, order |
| `SpinRule` | per tier + zone: win chance (basis points), cap, winners so far |
| `SpinPrize` | tier, name, image, value (paise), stock, reserved, retired |
| `SpinEntry` | outlet ID, name, mobile, tier, zone, cases, spins total / used, own win chance, accepted terms (hash, time, mobile), links to outlet / partner / employee |
| `SpinPlay` | one row per spin: result, request key, forced loss, time |
| `SpinWin` | at most one per entry: tier + zone snapshot, gift + value snapshot, claim status, fulfilment status, details, who entered them |
| `SpinDispatch` | delivery attempts: courier, tracking, proof, outcome |
| `SpinListUpload`, `SpinSession`, `SpinMessage`, `SpinChange` | uploads, sessions, messages, audited changes with before / after + reason |

Database guards: unique `(campaignId, outletKey)`, `(entryId, requestKey)`, `SpinWin.entryId`; one open dispatch per win;
checks `spinsUsed <= spinsTotal`, `winners <= cap`, `reserved <= stock`. A later prize type can be added as a new column.

## 7. Rules

**Lock order everywhere:** campaign → entry → rule → the tier's prize rows sorted by ID (detail in §14.2). Counts are read after the locks are held.
Lock conflicts are retried, never shown to the outlet.

### 7.1 The spin (server only, one transaction)
1. Same request key seen before → return the earlier result.
2. Campaign LIVE and within dates; spins remain.
3. Already won → forced loss; cap and stock untouched. Recorded as forced, visible to Gifsy only.
4. No win when the cap is full, or when `free stock in tier <= winners who have not chosen`.
5. Draw with a cryptographic random number. Chance = the outlet's own, else tier + zone. 0 is respected.
6. Save the play and spins used; on a win, also the win and the winner count.

The browser never receives chances, caps or stock. The wheel animates to the server's answer.

### 7.2 The gift guarantee
Invariant while the campaign is not closed: **free stock in a tier >= winners in that tier who have not chosen.** It is
checked by the spin, by choosing, and by every stock or gift edit, under the same locks. Gifts are retired, never deleted.
Choosing reserves one unit; a change before submission swaps it.

### 7.3 Edits
| Edit | Rule |
|---|---|
| Switch on / resume | Blocked, listing every gap: gifts in stock for every tier with listed outlets or a cap above 0, chance + cap for every tier + zone in the list, caps <= stock in every tier, dates, terms, templates, trusted visitor IP available |
| Lower a cap | Not below winners so far |
| Raise a cap | The tier's caps must stay <= the tier's stock |
| Lower stock / retire a gift | Must keep §7.2 and the tier's caps <= the tier's stock |
| Upload with a new tier + zone | Rejected until that pair has a chance and cap |
| Remove a tier | Any time before the stop, while it has no outlets, gifts, wins or spins |
| Outlet chance of 100% | Allowed after an explicit warning |

Screens say "winner limit" for the cap. The campaign page also gives facts that never block (`setup/run-facts.ts`): how many more
outlets could still win (caps, gifts not kept for winners, outlets with a chance and a spin left), the tier + zone groups where nobody
can win and why, and the winners who chose a gift but sent no details. The full outlet link uses the client's primary address, as ticket
and scratch-card links do; without one, and on a local machine, there is none (`setup/spin-public-url.ts`).

### 7.4 Pause and stop
- **Paused (temporary):** the outlet can do nothing. Nothing is forfeited; everything resumes when switched back on, within
  the campaign dates. If the end date passes while paused, the campaign stops.
- **Stopped (end date reached, or closed by Gifsy):** final. Spins, gift selection and claim details all close at once for
  the outlet. Before closing early, Gifsy sees how many winners would lose their gift and must confirm. It also sees how many chose
  a gift but have not sent their details.
- Winners who have not chosen are FORFEITED and listed for Gifsy. They never held a reserved unit, so stock counts do not change.
- Winners who HAVE chosen keep the gift. Gifsy can enter or correct their details (§8.0).
- A request that reaches the server after the stop is refused even if the page was opened before it.

## 8. Checking and sending gifts

- **Claim:** `WON → CHOSEN → SUBMITTED → CHECKED`; also `SENT_BACK` (outlet corrects, only while live), `FORFEITED`, and
  `CANCELLED` by Gifsy with a reason when details never arrive (stock rule: §14.4).
- **Fulfilment:** `NOT_SENT → DISPATCHED → DELIVERED`; also `FAILED`, which can be sent again.

### 8.0 Gifsy edits of submitted details (S17)
- Gifsy admin only, at any time, whether the outlet submitted the details or Gifsy entered them: name, address, PAN number,
  PAN card photo, any other uploaded image.
- Every edit needs a reason and records who, when, old and new values. A replaced image is kept in the history until the
  normal retention date.
- Editing the name, PAN number or an image after CHECKED returns the claim to SUBMITTED, so it is checked again.
- Editing the address after dispatch warns that the parcel already sent is unaffected; it applies to a re-send.
- For a linked outlet the edit changes this claim only, never the outlet's Loyaltybase KYC record.
- If the outlet and Gifsy save at the same time, the later save is refused with "details have changed, reload".

### 8.1 Delivery tracker
Own tracker: courier, tracking number, dispatched / delivered, proof; single or Excel. `RedemptionOrder` is not used: it
requires a registered partner, a catalogue item and points. Messages: claim submitted (phase 1); sent back, dispatched
(phase 2).

### 8.2 Tax (O1)
Loyaltybase knows only 194R and 194C. A chance prize may instead fall under the lottery rule (30% above ₹10,000, with tax
settled before an in-kind prize is released). The module therefore stores each gift's value and the winner's PAN from day
one, blocks dispatch until the campaign's tax setting is recorded, and writes nothing to the shared TDS registers until the
CA has answered. Recording is then designed with the central TDS work. If tax must be collected first, a step is added
between CHECKED and dispatch.

## 9. Shared code touched — ⚠️ PLATFORM-WIDE, approved for building by the owner 2026-12-25 (not for pushing)

| # | Change |
|---|---|
| P1 | Client switches `spinWheel`, `spinOnly` in the Gifsy console. `spinOnly` needs `spinWheel`; `scratchOnly` and `spinOnly` cannot both be on |
| P2 | Public paths `/spin/` and `/api/public/spin/` in the edge proxy, plus the `/spin/` exemption in `SessionExpiryGuard`. Campaign images get their own public route that can never serve PAN photos |
| P3 | Staff area `/wheel`: portal roles, return-to list, landing for wheel-only clients |
| P4 | **Replace the scratch-only server block with a "modules only" block:** per client, the set of allowed modules; per module, its own routes; wording that fits the client. Today's guard decides before looking at the client, and pinned tests fix its exact list, so those tests change too. Scratch-only behaviour must stay identical |
| P5 | "Spin the Wheel" item in partner, admin and sales menus, only when switched on |
| P6 | New OTP purpose `SPIN_OUTLET` |
| P7 | `framer-motion` package, loaded on wheel pages only |
| P8 | Sign-in wording for wheel-only clients |
| P9 | **Zonal admin access to wheel results** (S16): that login is refused everywhere except scratch today, in the server block, the edge proxy and pinned role tests |

| P10 | **Creating zonal admins** (Employee Hierarchy): allowed when the client has scratch cards OR the wheel; before, scratch cards only. Clients with neither see no change. Approved by the owner separately, 2026-12-25 |

P4, P9 and P10 change live code paths; the rest are inactive while a client's wheel switch is off. Voucher Dispersal: no change.

**Not approved, do not build (owner, 2026-12-26):** masking the full mobile number that the shared `notifications/msg91.service.ts` logs when an OTP send fails. It stays as it is for every client, wheel outlets included. Do not raise it again.

Mixes: loyalty + wheel = `spinWheel`; scratch-only + wheel = `scratchOnly` + `spinWheel` (scratch home gets a wheel tile);
wheel-only = `spinOnly` + `spinWheel`.

## 10. Security
- Client comes from the host (link door) or login (portal door), never the request body.
- OTP sends: limits per mobile, per campaign and per visitor IP (edge-stamped address only), and 30 seconds between two sends
  to one mobile from one network, also across counting windows. The limits are taken before anything is written.
- **Limits confirmed by the owner, 2026-12-26:** kept as built, because outlets mostly spin from their own shops. For an event with
  many outlets on one Wi-Fi, raise the per-network limits (60 OTP sends, 30 unlisted numbers in 10 minutes) first.
- OTP guesses: 5 per code, 10 in 30 minutes per mobile and network, 60 in 30 minutes per network. There is NO total per mobile,
  because a stranger could use it up and lock the outlet out. A guess with an unknown `otpRef`, or one of another mobile, uses up
  nothing of the outlet and is answered exactly like a wrong code.
- **Most guesses possible at one mobile:** 10 codes in 10 minutes x 5 tries = 150 in 30 minutes, of 900,000 codes: 1 in 6,000.
  Kept up for 24 hours that is 7,200 guesses, about 0.8%; it needs at least 15 networks and sends the outlet 1,440 OTPs. Over a
  whole campaign the send limit allows 30,000 guesses in 30 minutes, about 3% for some listed mobile, from at least 500 networks.
- Unlisted-number checks have their own per-campaign and per-IP limits stored in the database. Without a trusted visitor IP
  the campaign cannot be switched on. When the campaign limit is passed, listed outlets cannot sign in at the link door until the
  10 minutes are over; the server logs one error starting with `ALERT LOOKUP_CAMPAIGN`, without any mobile or IP.
- Consent: part of the terms and conditions. A spin or claim is refused (`TERMS_CHANGED`) when the text ticked is no longer the
  current one (§4.3).
- Mobiles on entries (`mobile`, `termsMobile`) are kept 7 years like everything else (O2); the clean-up is phase 3. After a change
  of number `termsMobile` holds the earlier person's mobile until the new one ticks. It is never in an answer, the history or a log.
- PAN photos: private storage, short-lived signed links, Gifsy admin only, every view logged. When the database does not say
  whether a claim was saved, the photo is kept. If the claim does not use it, a history row names it (`replacedFileKeys`,
  `filesDeleteAfter`). **Clean-up must still skip any file a win uses.** Every edit row has `filesDeleteAfter`, also without a
  file, because it may hold an old PAN number.
- Wheel responses are `no-store`. PAN is never written to application logs; the edit history (§8.0) is visible to Gifsy
  admins only and is cleaned up with the same retention as PAN photos.

## 11. Work packages and hours (Claude's working time; rough)

| Phase | Contents | Hours |
|---|---|---|
| 1 | Tables; switches and access for all client types (P4, P9); setup; list; both doors; wheel and claim; draw; results; sales and zonal view; staging | 16–21 |
| 2 | Claim checking; Gifsy entry and editing of details and images, with history; delivery tracker; messages | 7–10 |
| 3 | Tax recording once O1 is answered; extra reports; clean-up of old claim files | 4–8 |

Excludes owner approvals, client testing, message-template approval and the CA's answer. Phase 1 alone can run a test
event on staging. **No real event should start before phase 2 and O1 are done**, or winners could not be sent their gifts.

## 12. Tests that must pass
- Real Postgres: 50 parallel spins never exceed cap or stock; the same request key spins once; both doors at once never
  overspend; two winners choosing the last unit → one gets it; stock edits racing spins keep §7.2.
- Stop: a spin, choice or submission racing the stop is either fully saved or fully refused; unchosen wins are forfeited
  once; chosen gifts survive; pausing forfeits nothing.
- Gifsy edits: each field and image, before and after the stop; history correct; PAN edit forces a re-check; every other
  role refused; KYC record unchanged.
- An outlet that won never wins again and the cap is unchanged.
- Every double-entry case in §4.2; mobile changed mid-session → next write refused.
- Role matrix and cross-client isolation for every endpoint; the wheel session is refused by every other API; a zonal admin
  sees only their zone and still nothing outside scratch and wheel.
- Deoleo, Bajaj and scratch-only clients unchanged.
- Real screens on staging: both doors, winner and non-winner, phone size, all client types.
- Independent dual audit (draw, access) plus a UI/UX review against the current wheel.

## 13. Review log

**2026-12-25, independent review of v1 (code reading only, nothing run): 5 blockers, 11 major, 4 minor; all addressed in v2.**
Blockers were: voucher sent twice across runs; winner stuck on pause or added spins; gift guarantee lost by later edits;
one outlet getting two entries; voucher runs editable outside the wheel. The voucher and cash findings no longer apply (S3).
**v3:** owner's answers applied; S12 replaces v2's "claims stay open after the end".
**2026-12-25, independent review of v3 (code reading only): 3 blockers, 10 high, 2 medium; all resolved as the build rules in §14 (v4).**
Not checked at that time: runtime behaviour, KYC "PAN approved" detail, tax.
**2026-12-29, phase 2 as built:** server audit 9 findings, UI/UX audit 19, re-audits 9 and 7, final audit 4, browser walk 9; none high. All fixed except
the known limits at the end of §15.

## 14. Build rules (binding for every builder)

### 14.1 When a campaign is stopped
- `stopped = closedAt IS NOT NULL OR (status is not DRAFT AND clock >= endAt)`. The end instant itself is stopped (scratch
  counts it as still live). LIVE / PAUSED matter only when not stopped. Nothing depends on a scheduled job.
- A DRAFT was never live, so a passed end date does not stop it: its dates can be edited and it can be switched on later,
  but only with an end date in the future. A campaign never returns to DRAFT, as that would revive forfeited wins.
- Effective claim status: a stored `WON` in a stopped campaign IS `FORFEITED` in every read, count, filter, export and
  write check. One shared helper and one shared SQL expression decide this; no other code may compare dates or raw `WON`.
  Storing `FORFEITED` is idempotent bookkeeping, done by Close or the next Gifsy write.
- Switching the client's wheel off acts as a pause; the end date still applies.
- A new end date must be in the future. Shortening it shows the same warning and count as Close. After the stop, date
  changes, resume and re-open are refused.
- After the stop both doors show a closed page: no OTP is sent and nothing can be saved.

### 14.2 Locks
- Order: campaign → entry → rule → prizes by ID → win. Outlet writes take the campaign row `FOR SHARE`; close, pause, resume,
  uploads and every date, cap, stock or gift edit take it `FOR UPDATE`. READ COMMITTED.
- After all locks are held, re-check state with `clock_timestamp()` (never `now()`, which is the transaction's start).
- A repeated request key returns its saved result even after the stop, and writes nothing.
- Before the campaign row comes the **campaign queue**: a transaction-level advisory lock, shared for outlet writes, exclusive for
  every write that takes the campaign `FOR UPDATE`. Postgres lets new `FOR SHARE` locks pass a waiting `FOR UPDATE`, so without the
  queue Close and Pause had to wait until the traffic ended. With it they wait only for the writes already running, and later
  spins wait behind them and are then refused. It adds fairness only; the row locks protect the data. `lockSpinRows` takes it, so
  every campaign lock must go through that function, once and first.
- **Database slots** (`core/spin-gate.ts`). A server has 10 database connections for all clients: the default of the `pg` library,
  as `prisma.service.ts` sets none. A write waiting for a lock keeps its connection, so work that may wait for the campaign takes
  a slot first; without one it waits in memory and holds no connection. Per server: outlets 3, at most 2 per client, clients
  in turn; staff 2, at most 1 for long work (list uploads and choices, results pages, Excel), so Close and Pause wait neither for
  outlets nor for one long upload. One client writes in one staff slot at a time, so its edits, also those waiting behind its own
  confirm, leave the other slot to other clients.
  Up to 200 outlets per client (400 in all) wait up to 10 s, then the answer is BUSY and nothing was started.
  - `withSpinTx` takes the slot. Outlet code passes `outletOf: clientId`; without it the work counts as staff work.
  - A single insert that names a campaign waits for a staff lock too, through its foreign key. In outlet code outside
    `withSpinTx` it goes through `withOutletSlot` (sign-in counters, OTP message rows).
  - Never take a slot while holding one. Plain reads take none: they never wait for these locks.
  - Staff code uses `spinWrite` and `spinRead` (`setup/spin-write.ts`), which name the client. `spinRead` is one REPEATABLE READ
    snapshot, counts as long work and never as a write. The PAN photo view is recorded through `spinWrite` before the link exists.
- Close returns the count actually forfeited, not the count shown in the warning.
- Gifsy edit, check, dispatch and cancel lock the win row before reading its status.

### 14.3 Stock
- `stock` = units ever supplied. `free = sum(stock - reserved)` over the tier's active gifts. `unchosen` = wins whose effective
  status is `WON`. A winning spin needs `free > unchosen`.
- `reserved` changes only on choose, swap, a permitted cancel, or a replacement for a lost parcel. Forfeiting changes neither
  `reserved` nor the winner count.

### 14.4 Claims and delivery
- Gift choice can change until the first submission, never after.
- Edits by Gifsy: allowed on CHOSEN, SENT_BACK, SUBMITTED, CHECKED; never FORFEITED or CANCELLED. Saving complete details on
  CHOSEN or SENT_BACK moves the claim to SUBMITTED. After the stop those two keep their status, are never forfeited, and
  "Send back" is disabled.
- Dispatch and re-send need CHECKED. If a claim already dispatched or delivered falls back to SUBMITTED, delivery status is
  untouched and it shows "Re-check needed".
- Cancel is allowed at NOT_SENT, or at FAILED when the parcel came back; it releases the unit. A FAILED parcel is marked
  Returned or Lost. Lost keeps its unit used up, and a re-send takes another free unit or is refused with a clear message.
- PAN is skipped only when the outlet's latest KYC is APPROVED, has a PAN number AND a PAN card file. The number and a separate
  copy of the file go on the claim. Clean-up deletes wheel-owned files only, never KYC files.

### 14.5 Outlet key
- `outletKey` is NOT NULL: `ID:<id trimmed, repeated spaces made one, upper case>`, or `M:<10 digits>` with no ID. Also unique `(campaignId, outletId)` on the
  Loyaltybase link.
- One function (`outletIdKey`) makes the key from uploaded and registered IDs alike. Number cells in Excel are read as displayed.
- An ID row whose ID is unknown but whose mobile is known (4.2) is held for the uploader; "same outlet" on an `M:` entry updates
  that entry's key.
  "Link to outlet" is refused when that outlet already has an entry. No ID + unknown mobile = a new entry.
- Confirming an upload checks everything on one snapshot before the campaign lock. Under the lock it checks that nothing changed,
  brings spins and wins up to date, or loads and checks everything again. A choice changed in between is refused.

### 14.6 Access
| Client | Scratch routes | Wheel routes | Shared allowed routes | Everything else |
|---|---|---|---|---|
| Neither "only" switch | as today | wheel feature guard decides | as today | as today |
| `scratchOnly` | yes | only if `spinWheel` | yes | refused, today's exact text and code |
| `spinOnly` | landing only | yes | yes | refused, wheel wording |

- Ordinary clients cause no extra database query. Both switches are cached per client from one query, fail-open as today; each
  module's feature guard is the second check.
- Switch rules, checked on the merged result at create and update: `spinOnly` needs `spinWheel`; `spinOnly` is refused with
  `scratchCards` or `scratchOnly`. Scratch + wheel only = `scratchOnly` + `spinWheel`.
- `GET scratch/landing` stays open to every client and adds `spinWheel`, `spinOnly`. The web app keeps its strict check on the
  two scratch values and reads MISSING wheel values as false, so an older API never locks staff out.
- Clients with an "only" switch use the link door only. GIFSY_STAFF has no wheel access, as with scratch.
- Zonal admin: reads only, on individually pinned routes, no exports. Landing: `scratchCards` on → `/scratch/home` (wheel tile
  if on); else `spinWheel` on → `/wheel`; else a "nothing is switched on" page with sign-out.
- Zonal zone = `zoneMembers(...)`. An entry is visible when its linked outlet has an active assignment to a member; when it is
  not linked, or linked but unassigned, when its uploaded employee is a member. An unusable zone shows an empty list with the
  reason. An upload refuses a zonal admin's employee code. The sales view uses the same linked-then-employee order.

### 14.7 Database
- Rules across tables (caps vs stock, unchosen vs free) are enforced in code under §14.2's locks. Row checks and partial unique
  indexes are hand-written in the migration, noted in `schema.prisma`, and pinned by a spin schema-guard test.
- Open dispatch = unique `(winId) WHERE outcome IS NULL`. The new `OtpPurpose` value has its own migration.

## 15. Phase 2 contract (started 2026-12-29; owner: "Build phase 2: claim checking, editing, delivery, messages")

Everything here is tenant-scoped: wheel folders only, no shared file, no new migration. Gifsy admin working inside the client
(`SPIN_GIFSY_ROLES` + `gifsyClientOf`), behind `SpinFeatureGuard`, like the setup screens. Other roles keep their read-only results.

**Common rules**
- Writes: `spinWrite` + `lockSpinRows({ mode: 'SHARE', entryId, winId })`, plus `prizes: 'TIER'` when stock moves. Decide only through
  `checkClaimStep`, `checkFulfilmentStep`, `checkReplacementUnit`. Every write takes the win's `version` (409 STALE), raises it by
  one, and writes a `SpinChange` row in the same transaction. Errors are those of `setup/spin-write.ts`.
- A message is queued inside the transaction (`SpinMessengerService.queue`) and delivered after the commit. It never fails the step.
  Its outcome is shown on the claim. A blocked mobile: the step is saved, no message row can be made, and the answer's `warnings` say so.
- Every write answers `{ claim: ClaimDetail, warnings: string[] }`, read again after the commit.
- PAN values never reach a log, a message or a non-Gifsy role. Private files are opened only through a recorded, two-minute link.

**Claims** `spin/claims/campaigns/:campaignId` (`api/src/spin/claims/`)

| Call | Body / query | Answer |
|---|---|---|
| GET `wins` | `view, q, tierId, zone, page, pageSize` | `{ campaign: { id, name, code, state, stopped, taxRecorded }, counts: Record<View, number>, items: ClaimRow[], page, pageSize, total }`. `counts` use the same `q`, tier and zone |
| GET `wins/:winId` | | `ClaimDetail` |
| PATCH `wins/:winId` | multipart: `version, reason`, any of `claimantName, address, city, state, pincode, panNumber`; files `panPhoto`, `otherImage` (one) with `otherImageLabel`; `removeOtherImage` (a file id) | write answer |
| POST `wins/:winId/check` | `{ version }` | write answer |
| POST `wins/:winId/send-back` | `{ version, reason }` | write answer; queues SENT_BACK |
| POST `wins/:winId/cancel` | `{ version, reason, confirm?: true }` | first 409 NEEDS_CONFIRMATION `confirm: 'confirm'`; releases the unit |
| POST `wins/:winId/file-link` | `{ fileId }` | `{ url, expiresAt }`; recorded as PAN_PHOTO_VIEW with the kind of file |
| GET `spin/claims/file?token=` | | the file, `private, no-store` |

View: `TO_CHECK` (SUBMITTED), `WAITING_OUTLET` (CHOSEN, SENT_BACK), `TO_SEND` (CHECKED and NOT_SENT, or FAILED with a known parcel),
`ON_THE_WAY` (DISPATCHED), `FAILED` (FAILED, parcel not decided), `DELIVERED`, `NO_GIFT_CHOSEN` (effective WON), `FORFEITED`, `CANCELLED`,
`ALL`. A claim is in one view, except `ALL`; a sent parcel whose claim fell back to SUBMITTED is in `TO_CHECK`. Oldest waiting first.

`ClaimRow` = `{ winId, version, entryId, outletCode, outletName, mobile, mobileProblem, tierName, zoneName, giftName, claimStatus,
fulfilmentStatus, claimantName, wonAt, submittedAt, checkedAt, detailsSource, recheckNeeded, courier, trackingNumber, dispatchedAt, lastMessage:
{ kind, status } | null }`.
`ClaimDetail` = `ClaimRow` plus `{ campaignId, giftValuePaise (text), address, city, state, pincode, panNumber, panSource, chosenAt, sentBackAt,
sentBackReason, cancelledAt, cancelReason, checkedByName, detailsEnteredByName, termsAgreedAt, termsText, missing: string[], files: ClaimFile[],
allowed: Record<'edit'|'check'|'sendBack'|'cancel'|'dispatch'|'resend'|'markDelivered'|'markFailed'|'markReturned'|'markLost'|'undoOutcome',
{ ok: boolean, reasons: string[] }>, dispatches: Dispatch[], messages: Message[] }`. `allowed` runs the real rule, so a screen never guesses.
`ClaimFile` = `{ fileId, kind: 'PAN'|'OTHER'|'PROOF'|'OLD', label, addedAt, isImage }`. A `fileId` is an opaque id; storage keys never leave the server.

- **Agreement of a claim Gifsy enters:** a winner has always spun, so its tick is on the entry. The first time Gifsy's save makes the
  claim SUBMITTED, `consentAt` = `SpinEntry.termsAcceptedAt`; `consentText` = the terms only when the entry's `termsHash` is the current one,
  else empty and the screen says "an earlier version of the terms". Gifsy never ticks for an outlet.
- Editing marks `detailsSource = GIFSY`, `detailsEnteredById`; replaced files stay in the history until `filesDeleteAfter`. Up to 5 other images.
- A pincode, when given, is 6 digits.
- Added while building: `ClaimDetail.kycPan` (`{ available: true }` or null) with the PATCH field `useKycPan = 'true'`: Gifsy completes a claim of a
  registered outlet with its approved KYC PAN (S14), copied as in `submitClaim`; `panRemovedAt`; `endAt` and `closedAt` (also on the queue's
  campaign); `allowed.editParcel`. After a clean-up deleted the PAN, edit and check are refused; dispatch stays possible.
- A RETIRED gift may still replace its own lost parcel, and Gifsy may change its number of units (nothing else), also after the stop.
- Delivery uploads: `GET uploads` lists them; one confirm call works for about 40 seconds and answers `SAVING` until all rows are done; the
  same call continues it. `savedWithoutMessage` counts saved gifts whose outlet could not be messaged. Up to 5,000 rows. A row whose claim
  changed after the preview is not saved. Exact shapes: the comment on top of `delivery/spin-delivery.controller.ts`.
- After the audits (29 Dec 2026):
  - Claims list: `after` + `afterSince` (next claim, past the page), `waitingSince`, `failedParcel`, `lastMessage.deliveryStatus` and `.tried`;
    `allowed.confirmUnchanged` with the PATCH field `confirmUnchanged = 'true'` (a sent-back claim whose details were right).
  - Delivery files: `on-the-way.xlsx` has "Parcel number", which must match the latest parcel; `rejected.xlsx` keeps the recipient columns. A changed
    name, mobile or address = warning `ADDRESS_CHANGED`; missing recipient columns = `ADDRESS_NOT_COMPARED`; both must be accepted.
    `readyWithoutMessage` says before saving how many outlets get no message. A download with nothing in it answers 422 with a reason.
  - Both wheel uploads refuse a file that unpacks to more than 30 MB (`list/spin-xlsx.ts`). Other Loyaltybase uploads are not changed.
  - Messages: a late one is sent only if it is still true (newest event, claim still in that state). `POST …/send-waiting` sends what still waits;
    the staff pages also trigger the sweep. There is no scheduler.
  - Discarding an upload is in the history (`UPLOAD_DISCARD`).
  - Measured with 5,000 gifts: preview 1.5 s, confirm about 5 minutes in calls of 40 s, others are answered meanwhile.
  - Phase 3 clean-up must also cover names, mobiles and addresses kept in `spin_list_uploads.rows`: rows not saved, previews nobody confirmed
    or discarded (both kinds), and discarded outlet lists (a discarded delivery file is emptied at once).
  - A message that cannot go out yet (template or WhatsApp not set up) waits, on every path, for at most 3 days after it was made; then it ends as
    "Not sent: it waited too long". It can be resent by hand if it is still true. "Claim received" is never sent once a parcel was sent.
  - Sending pauses for 10 minutes per campaign and kind after 3 general provider errors in a row, or 10 errors of any kind; then one message is
    tried. Only a sent message or a changed template name ends the pause.
  - `POST …/send-waiting` always answers 200: `{ tried, sent, failed, waiting, leftReason, stopped }`. Claims carry `lastMessage.waitingReason`;
    delivery uploads carry `messagesHeld`, `readyMessagesHeld`, `messagesHeldReason`.
  - Delivery upload confirm: a mobile that changed since the preview is not saved (compared again under the lock). `remaining` and `counts` move about
    every 4 seconds while a confirm call runs.
  - The outlet's claim state has `detailsBy`. The outlet page says SUCCESS only when its last details are known to be the saved ones.
  - `chosenNotSubmitted` counts winners who still have to send OR correct their details.
  - A retired gift's units may be raised or lowered, never below those taken by winners.
- Known limits, accepted for now (all low):
  - The tax decision is only a note (treatment + text) and must be recorded after the CA's answer; nothing can be dispatched without it.
  - No scheduler: waiting messages go out when someone uses the wheel's staff pages or an outlet acts. A held message ends after 3 days.
  - After Back from an unsaved upload preview, one more Back is needed to leave the page (shared guard helper).
  - An outlet that lost the reply to a save and then reloads the page sees the wheel with 0 spins until it opens the campaign again.
  - The outlet page does not show the delivery status, nor that its WhatsApp message is waiting.
  - Which provider errors are about one phone number is a guess from the texts; not checked against real MSG91 errors.
  - PANs typed in unusual groups ("AB CDE1234F") inside free text are not hidden.

**Delivery** `spin/delivery/campaigns/:campaignId` (`api/src/spin/delivery/`)

| Call | Body | Notes |
|---|---|---|
| POST `wins/:winId/dispatch` | `{ version, requestKey, courier, trackingNumber?, dispatchedOn }` | `DISPATCH` or `RESEND` by the present status. Copies the recipient. Lost parcel: another unit. Queues DISPATCHED. Same key = the saved result |
| PATCH `wins/:winId/dispatches/:dispatchId` | `{ version, courier?, trackingNumber?, reason }` | corrects the latest parcel; DISPATCH_EDIT. No new message |
| POST `wins/:winId/outcome` | multipart `{ version, outcome: DELIVERED or FAILED, outcomeOn, note? }`, files `proof` (up to 3; image or PDF) | FAILED needs a note |
| POST `wins/:winId/parcel` | `{ version, failedParcel: RETURNED or LOST }` | LOST raises `lostUnits` |
| POST `wins/:winId/undo-outcome` | `{ version, reason }` | only the latest parcel, DELIVERED, or FAILED with the parcel not decided: back to DISPATCHED. DISPATCH_EDIT |
| GET `to-send.xlsx` | | every claim of TO_SEND with recipient, gift, and empty courier / tracking / date columns; also the dispatch upload template |
| GET `on-the-way.xlsx` | | parcels on their way, with empty outcome / date / note columns |
| POST `uploads` | file, `type: DISPATCH or OUTCOME` | preview (`SpinListUpload.kind = DISPATCH`); GET `uploads/:id`, POST `uploads/:id/confirm`, `/discard`. Rows are matched by the hidden-from-nobody "Claim ID" column (win id) and the outlet name must agree. Confirm applies the good rows one claim at a time, each re-checked under its own locks; a row that can no longer be saved is listed with the reason |
| GET `uploads/:id/rejected.xlsx` | | rejected rows + reason |
| POST `tax` | `{ version, treatment, note, confirm?: true }` | records the CA's answer as text (`taxTreatment`, `taxDetails.note`), who and when; CAMPAIGN_TAX. Writes to NO tax register (phase 3). May be changed later, with history |

Dates are IST calendar days, never in the future, never before the win (dispatch) or the dispatch (outcome).

**Messages, history, rejected rows** (`api/src/spin/messages/`)

| Call | Notes |
|---|---|
| GET `spin/messages/campaigns/:campaignId?status=&kind=&winId=&page=&pageSize=` | `{ items: Message[], counts by status, page, pageSize, total }`; `Message` = `{ id, kind, status, error, phoneMasked, outletName, entryId, winId, createdAt, sentAt, deliveryStatus, sentAgain, canResend, cannotResendReason }`. OTP rows are counted and listed without a resend |
| POST `spin/messages/campaigns/:campaignId/:messageId/resend` | a NEW row for the same event to the CURRENT mobile; refused while the first is QUEUED and never tried, or when the event is over. A row that was tried without an answer warns that the outlet may have it (NEEDS_CONFIRMATION). MESSAGE_RESEND in the history |
| GET `spin/history/campaigns/:campaignId?entryId=&winId=&group=&page=&pageSize=` | every `SpinChange`: `{ id, at, action, actionText, group: CLAIM, DELIVERY, LIST, SETUP, VIEW or MESSAGE, subject, entryId, winId, byName, byRole, reason, changes: [{ field, before, after }], fileIds }`; plain field names, no raw JSON, no storage keys, no hash or `termsMobile` |
| GET `spin/setup/campaigns/:campaignId/outlets/uploads/:uploadId/rejected.xlsx` | (`api/src/spin/list/`) rejected and left-out rows of an outlet upload, same columns as the template + "Reason", so it can be corrected and uploaded again |

**Screens** (`platform/src/app/wheel/claims/`, menu "Claims", Gifsy only): claim queue with the views as tabs; claim page (details, files, check /
send back / edit / cancel, delivery, messages, history); delivery uploads. Setup gets: tax decision panel, "History", "Messages", rejected-rows
download. Sales, client and zonal views stay as they are.

## 16. Phase 3 reports (built 2026-12-31, `api/src/spin/results/`)

| File | Who | Sheets |
|---|---|---|
| GET `spin/results/campaigns/:campaignId/export.xlsx` + filters | Gifsy, client admin, MIS | Outlets; Winners (now with parcels sent, courier, tracking number, sent on, delivered on, every failed delivery with its reason); Summary; Gift stock; About |
| GET `spin/results/campaigns/:campaignId/ca-winners.xlsx` | Gifsy admin only (menu Results, "Download winners for the CA") | Winners with a gift: name, PAN, gift, value, delivery; About. Always the whole campaign. NO tax is calculated. Audited as `SpinCaWinnersExport`, `private, no-store` |

- All sheets of a file come from one read. Summary is counted from the rows of the file, so it follows the filters; Gift stock is always the
  whole campaign. A client never gets PAN numbers or win chances.
- Owner 2026-12-31: clients see why a delivery FAILED, in the file and on the outlet screen (a PAN in the text is hidden). A remark on a
  delivered parcel stays with Gifsy. The outcome form and the bulk file tell staff that the client can read it.
- Stock adds up as: loaded = won + lost in delivery - winners waiting for a replacement + left. Cancelled claims are not in "won".
- Winner rows keep the gift name and value from when the winner chose; Gift stock shows the set-up now.
- The CA list shows `MISSING` for a PAN that is not there and counts whom it leaves out (gift not chosen, forfeited, cancelled).
- A file holds up to 20,000 outlets; more is refused, never cut. Local check: 4,000 winners in about a second.
- Known limit: courier and tracking number are free text and are shown to clients as typed.
