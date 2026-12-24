# Scratch cards — UAT walkthrough on staging (Pladis India)

_Updated 2026-12-15: + Gifsy admin Edit / Delete of an unpaid redemption (14D), with the outlet's "no longer valid" page, the Card history rows, the Approvals refusal and the new refusals in 15. Earlier (2026-12-09): + Summary rates and charts, Login history (14A–14B). Earlier: staging `fc174e6b` (approver access, Card history, head office outlet list / hierarchy / Downloads, bulk allocation by Excel, resend by channel, the two Pladis switches). Screen and button names below are taken from the code, word for word._
_Use it for your own run-through first, then to walk Pladis through their UAT._

---

## 0. Before you start

| What | Value |
|---|---|
| Staging site | **https://uat-pladisindia.gifsy.in** (opens the "Sign In — Pladis India Loyalty" page) |
| OTP for every staging login | **123456** (staging never sends a login SMS) |
| Test campaign | **PLUAT1** "Pladis UAT Test" (live until 31 Dec 2026), 3 clubs — see the table below |
| Message templates on PLUAT1 | Placeholders (`uat_test_*`). **The outlet's WhatsApp / SMS link will most likely not arrive** until Pladis's real templates are in — see step 4. |
| The two Pladis switches | **Both OFF** on staging today. Steps 1–13 describe the screens with them OFF. Section 14 says what changes when Gifsy turns them ON. |

### Clubs and cards on PLUAT1 (set up 2026-12-07)

The rep's **Cumulative cases sold** decides the club and how many cards the outlet gets.

| Club | Cases | Cards the outlet gets | Cards created | With XSR1 at set-up (9000000325) |
|---|---|---|---|---|
| Classic | 5 – 14 | 1 card | 15 (from 1 Dec) | 4 |
| Privilege | 15 – 39 | 15–29 cases: 2 cards · 30–39: 3 cards | 22: 10 × ₹50, 8 × ₹100, 4 × ₹200 | 10 |
| Elite | 40 and above | 40–74: 3 cards · 75–99: 4 · 100+: 6 | 22: 10 × ₹100, 8 × ₹200, 4 × ₹500 | 10 |

The rest stays in the pool (Privilege 12, Elite 12) so you can practise **Allocate** yourself. Classic's pool is empty. (Counts change as you test.)

**Try it as XSR1:** redeem with 8 cases (Classic, 1 card), 20 cases (Privilege, 2 cards), 45 cases (Elite, 3 cards). Cases are **cumulative** for the outlet, so using the same outlet ID again counts from its earlier total; use a new outlet ID each time for clean tests.

### Test logins

| Who | Mobile | What they see |
|---|---|---|
| Pladis HO (client admin) | 9000000310 | Home, **Approvals**, Summary, Allocate, Transactions, Unclaimed, Reports, **Card history**, **Approver access**, **Outlet list**, **Employee hierarchy** |
| Pladis MIS user — **without** the approve right (the default) | 9000000311 | Home, Summary, Transactions, Unclaimed, Reports, Card history — **view only**, no Approvals, no resend. Header says "MIS (view only)". |
| Pladis MIS user — **with** the approve right (after HO turns on "Can approve scratch cards", step 7) | 9000000311 | The same, **plus Approvals** (its tile comes first on Home). Header says "MIS (view + approvals)". Everything else stays view only. |
| Sales hierarchy, top → bottom | 9000000320 (PLD-NSM) … 9000000324 | Home, Redeem, Summary, Allocate (if they have a team), Transactions, Unclaimed, Reports (NSM / ZNM only), **Card history** (if they have a team) |
| Sales rep **XSR1** | **9000000325** | Home, **Redeem**, My summary, Transactions, Unclaimed (no Allocate and no Card history — nobody below) |
| Sales rep XSR2 | 9000000326 | Same as XSR1 |
| Gifsy (you) | your own Gifsy admin login | Everything HO sees (except the **Outlet list** item — Gifsy uses Setup → outlets) **plus Payments and Setup** |

**Everyone lands on Home** — big tiles, one per screen you can use, most-used first, with counts on them (e.g. "23 cards in hand" on a rep's Redeem tile, "2 cards to approve" on HO's Approvals tile). The figures page is **Summary** ("My summary" for reps), one tap away.

**Gifsy login:** open Pladis India the way you open any client (assume it). The admin side menu then has a **Scratch cards** item that opens scratch **Home**. (It shows only for a Gifsy admin inside a client that has the scratch module on.) The old way still works: in that same tab, change the end of the address to **`/scratch/home`**. Sign-ins belong to a web address: if `uat-pladisindia.gifsy.in` is signed in as a Pladis user, links there open as that user.

**Campaign:** the campaign is chosen once, at the top of the screen (with one campaign it just shows its name). Every screen follows it.

**Phone vs laptop:** every screen works on both. On a phone the bottom bar shows Home plus the role's most-used screens (a rep: Home, Redeem, Summary, Transactions, Unclaimed), and **More** for the rest.

**Tip:** use one browser for yourself and a private / incognito window for the second role, so you don't keep signing out.

---

## 1. Gifsy — check the campaign setup (Setup)

Gifsy console (`uat-app.gifsy.in`) → **Clients** → **Pladis India** → **Scratch-card setup** (one click: switches into Pladis and opens Setup) → open **PLUAT1**. A scratch link opened without choosing a client shows **"Choose which client to work in"** — pick Pladis India and the same page opens.

| Screen | What to check |
|---|---|
| Campaign page | **Redemption switch** is ON and says "Everything needed to switch on is in place." Switching it OFF stops new redemptions, card moves by the sales team and every outlet link at once; head office and Gifsy can still allocate and retrieve; approvals and payouts carry on. |
| **Clubs & bands** | Club "Classic": **Minimum cases** 5, **Cap per outlet (1–6)** 3. Bands = how many cards each case count earns. |
| **Cards** (card stock) | Create cards: **Denomination (₹)** + **Number of cards** → "Create these cards?". A batch can be cancelled only while none of its cards are given out. |
| **Templates & look** | Message template IDs, **DLT-registered link prefix**, colours, **Payout promise text**, **Terms & conditions link**. Pladis's real template IDs go here when they arrive. |
| **Outlet list** (Setup → outlets) | Upload Pladis's outlet Excel. The preview shows New / Updated / Unchanged / Rejected / Conflicts / With warnings **before** anything is saved. Head office has the same screen as **Outlet list** in its own menu (step 10). |

---

## 2. HO and managers — give or take back cards (Allocate)

Sign in as **HO (9000000310)** → **Allocate** → **Allocate/Retrieve Cards**. The screen has the old app's three sections:

1. **The warning** (old wording): "Scratch card will be blocked for future use once it is redeemed, irrespective of whether transaction is approved or declined."
2. **My Card Balance** — every club at once. Sales: **Received · Allocated · Self Redeemed · Total Redeemed · Available to Allocate**. HO / Gifsy / MIS see **Card Balance — campaign pool**: **Total cards · Allocated · Total Redeemed · Available to Allocate**.
3. **Card Management** (not shown to MIS):
   - **+ Allocate Cards** / **− Retrieve Cards**.
   - **Allocation to** — pick a role (top of the hierarchy first), or All Roles.
   - **Which HQ (Filter by)** — appears after you pick a role: search, then tick the managers whose people you want (a person shows when their direct manager is ticked). **Clear All** resets.
   - **Employee HQ** — the person, shown as "ERP ID – Name".
   - **Club** — e.g. "Privilege (12 available)". In Retrieve it shows what the chosen person holds and switches to a club they actually hold.
   - **Number of Cards** → **Allocate Cards** / **Retrieve Cards** → confirm. Retrieve first shows which levels lose cards.
   - Removed users who still hold cards are listed separately with their own **Retrieve** button.
4. **Card Distribution Overview** — the whole team as an expandable tree, every club side by side with **Allocated** and **Redeemed**. Use **Expand all**, or the arrows, to drill down level by level; search by name or ERP ID.

Try: HO → Allocate → Allocation to **XSR** → Which HQ: tick the SO above XSR1 → Employee HQ **PLD-XSR1** → Club **Privilege** → 2 → **Allocate Cards**. Then **− Retrieve Cards** the same 2 back.

✅ Expect: you can only give to people below you; you can't give more than is available. People whose manager isn't listed are tagged "(manager not listed)"; removed users' Redeemed shows their own redemptions only (marked *).

For many people at once, use **Bulk allocate with Excel** on the same screen (step 9).

---

## 3. Sales rep — redeem cards to an outlet (Redeem)

Sign in as **XSR1 (9000000325)** → tap the big **Redeem** tile on Home. At the top, under **Cards in hand**: one tile per club with your cards. Then:

It is **one screen** — every box is visible from the start (owner 2026-12-09):

1. **Outlet** — type part of the outlet's **name or ID**; matching outlets appear as you type ("Name · ID · Beat"). Pick one — its **beat** is filled in. With "Outlet beats + ISR mapping" ON you see only your own / your team's outlets and unmapped ones. Not there? The last option **Not in the list — add …**: switch ON → type the **Outlet name** and **Beat name** (the ID stays blank — head office adds it later); switch OFF → type the new outlet's ID (+ optional name). The add option works only once the search has answered. **Change outlet** reopens the search; **Keep <name>** (or Escape) goes back.
2. **Outlet mobile number** — 10 digits (filled in from the outlet list when known). **To see the outlet side yourself, type your own mobile here** (see step 4). Press **Send OTP** — the only extra tap; on staging the page says in amber "No SMS went to … — this is a test server. Enter the test OTP below."
3. **OTP** — type **123456** in the OTP box. There is **no Verify button** — Submit checks it.
4. **Cumulative cases sold (this campaign)** — the cards are **worked out automatically** a moment after you stop typing: **Club** and **Cards now** (no club for ISR when "Hide the tier" is on). Under 5 shows "No cards can be given for these cases."
5. Read the amber warning (cards given are used up even if later rejected) → **Submit**. If the cards weren't on screen yet, the first tap only works them out ("Check the cards, then press Submit again.") — cards are never given before you've seen the count. A wrong OTP or any problem shows **next to its box**, and everything you typed stays. Success: the reference (e.g. `SC-PLUAT1-00000x`), "Link sent to the outlet on WhatsApp and SMS." and **Redeem another outlet**.

Below it, **My redemptions** lists what you gave. "Amounts stay hidden until the outlet scratches." Each row shows **one plain status: how far the outlet got** — **Link sent**, **Opened**, **UPI given**, **Scratching** or **Scratched**.

**The sales team never sees WhatsApp / SMS delivery status** — not here, not on Transactions or Unclaimed. (It caused confusion.) Head office, MIS and Gifsy still see it (step 5).

**Resend:** while the outlet has not scratched everything and the campaign is live, each row has **Send a new link:** with three buttons — **Resend on WhatsApp**, **Resend by SMS**, **Resend on both**. The confirm box says which channel the new link goes on, and that "The outlet's current link stops working — including the one they got by SMS; no new SMS message is sent." (or the WhatsApp version). Afterwards the rep sees only "New link sent on WhatsApp. The old link no longer works." (or by SMS / on WhatsApp and SMS).

✅ Expect: the rep never sees prize amounts or delivery status. The cards come off the rep's holding. The same OTP can't be used twice ("This OTP was already used for a redemption — verify the outlet mobile again.").

---

## 4. Outlet — open the link and scratch (the outlet's phone)

The outlet gets a WhatsApp + SMS link (`…/sc/<code>`). **On staging the link probably won't arrive**: PLUAT1 still has placeholder templates. Until Pladis's real templates are set, get the link yourself as Gifsy:

1. Your Gifsy login (inside Pladis India) → **Transactions** → click the redemption to open it.
2. **Get link (Gifsy)** → "Get a new link?" ("The outlet's current link stops working. The new link is shown to you once — you pass it on yourself.") → **Get new link**.
3. The link appears once in an amber box, with **Copy link**. Open it on your phone (or a phone-sized browser window). The row says "New link handed over manually — not sent by WhatsApp/SMS. The current link was given by hand (Get link)." Later, the row's delivery line (and the Excel's WhatsApp / SMS link columns) reads "Link handed over by Gifsy (no message with the current link)" — this is not a delivery failure.

Notes: the outlet's previous link stops working. The button doesn't appear once the redemption can no longer get a new link, for example when every card is scratched or the campaign is closed (the reason shows next to the buttons). Only Gifsy sees it. It works on prod too, for support (an outlet lost its message).

When the link opens, the outlet sees:

1. **Transaction details** — Outlet ID, Outlet name, Mobile number, Cases bought, Club, Scratch cards. (No Club when "Hide the tier from reps and outlets" is ON — section 14.)
2. **UPI step** — **Scan UPI QR code**, or type the UPI ID twice (**Type it again**). Tick "Your reward will be paid to this UPI ID." and **I agree to the Terms and Conditions** → **Continue to Scratch Cards**.
3. **Scratch & Win!** — "Tap any card, then scratch it with your finger to reveal your reward." → **Scratch here!** → "Congratulations! You won ₹X".
4. Once every card is scratched: **Total amount won**, **Payout UPI ID** (masked), and "Your reward will be paid to your UPI ID after approval by the company." After payment it reads "✅ ₹X paid to your UPI ID on <date>."

✅ Also try: reopen the link (it remembers what was scratched), and open an old link after a resend ("This link has been replaced"). After Gifsy deletes the redemption, or changes its mobile, the old link shows "This link is no longer valid." (14D).

---

## 5. Everyone — follow up (Summary, Transactions, Unclaimed, Reports)

| Screen | What to check |
|---|---|
| **Summary** ("My summary" for reps) | Cards issued / scratched, Redemptions, **Links not yet scratched**, **Needs attention** (e.g. amber "Redemptions to check", **Removed users holding cards**), Zones, Message counters. |
| **Transactions** | Every redemption in your area (a manager sees their whole team; HO / MIS see everything). Filters: Whose, Club, From, Search, **Flagged to check only**. Click a flag to see **Why this redemption is flagged**. Open a row for the detail and the resend buttons. Download the **Outlet list** / **Outlet progress**. |
| **Unclaimed** | Links the outlet hasn't finished, with **Where the outlet stopped**. Rep / manager / HO can resend (**Resend on WhatsApp** / **Resend by SMS** / **Resend on both**); MIS can only look. |
| **Reports** | The history Excel (NSM, ZNM, HO, MIS, Gifsy). Filters: Whose, Club, From, Search. |

**Delivery status — who sees it:** HO, MIS and Gifsy see the WhatsApp / SMS delivery per channel (in the opened row, and "Message failed" / "No delivery report" / "No message sent" on the row when something went wrong). Delivery is shown for the **current** link only. Sales (rep and managers) see only how far the outlet got.

✅ Expect: a rep sees only their own redemptions; a manager sees their whole team; amounts appear only after the outlet scratched; no sales login sees delivery status.

---

## 6. HO — approve or reject (Approvals)

Sign in as **HO (9000000310)** → **Approvals**. (An MIS user with the approve right sees the same screen — step 7.)

1. The totals: **Awaiting approval**, **Not in list (awaiting)**, **Approved**, **Rejected**. Below them, tabs to switch between Awaiting / Approved / Rejected / All.
2. Approve / reject card by card, with a **Remark**. **Approve** is a filled button; **Reject** is outlined in red, so they can't be confused.
3. Or in bulk: **Approve in bulk with Excel** → download, fill in, **Upload filled Excel** → the preview shows **Rows not applied** and why, before anything is saved.

✅ Expect: two people deciding the same card at once → the second gets "Your decision for card X was NOT saved: …". Every decision is recorded under the name of the person who made it. A card whose redemption Gifsy deleted and that was then given out again is refused from an old screen with "This card was re-issued after a delete — reload approvals." (in red; the list reloads by itself — 14D).

---

## 7. HO — let an MIS user approve (Approver access)

By default an MIS user is view only. Head office (or Gifsy) can let chosen MIS users approve.

Sign in as **HO (9000000310)** → **Approver access**.

1. The page lists the brand's MIS users: name, masked mobile, and a switch **Can approve scratch cards**.
2. Turn the switch on → "Allow <name> to approve scratch cards?" → **Allow to approve**. The row then shows "allowed to approve since <date> by <name>".
3. Turn it off → "Stop <name> approving scratch cards?" → **Stop approving**. "They can no longer approve or reject cards from the moment you confirm (a decision already being saved finishes first). Decisions they already made stay as they are."

**What the MIS user can then do:** open **Approvals**, approve or reject cards one by one, and download and upload the approvals Excel. Approved cards go on to be paid. **Everything else stays view only** — no allocating, redeeming, payments, setup or resending links.

Notes:
- Only active users can be turned on ("Only active users can be allowed to approve. Gifsy can reactivate them in User Accounts.").
- If a user is deactivated, removed, or stops being MIS, the right switches off by itself and the row says so. It never comes back on its own.
- This screen never creates users: "MIS users are created by Gifsy in User Accounts."
- An MIS user or rep who opens this page sees "Head office chooses who may approve scratch cards. Your role can't change this."

✅ Try: HO turns it on for 9000000311 → sign in as 9000000311 → the **Approvals** tile is first on Home, header says "MIS (view + approvals)" → approve one card. HO turns it off → 9000000311 refreshes → Approvals is gone (an open Approvals page refuses the next decision).

---

## 8. HO, managers, MIS — where did a card go? (Card history)

Menu **Card history**. For HO, Gifsy, MIS (view only) and sales managers with a team. Not for a rep with nobody below them. Two tabs:

**Cards** — one row per card.
- Search box **Card number, person, outlet ID or ref**; filters **Club** and **Where the card is now** (e.g. "In the campaign pool", "With a team member", "With an outlet (not scratched)", "Scratched — awaiting approval", "Approved — not paid yet", "Rejected", "Paid", "Payment failed") → **Search** / **Clear**.
- Click a card → its details (**Now**, **Club**, **Held by**, **Outlet**, **Amount**) and its whole story, oldest first, in plain words: "Card created", "Taken back from …", "The outlet opened its link", "The outlet gave its UPI ID", "The outlet scratched the card", "Approved for payment", "Paid to the outlet", and so on.

**All actions** — the old screen's flat list, newest first. Columns **Card · Action · From → To · Performed by · Date & time**. Filter by action (**Every action**, Created, Given, Taken back, Sent to outlet, Scratched, Approved, Rejected, In payment file, Paid, Payment failed, …), person, card, club and dates. Click a card number to open its story.

**Managers see only their own team.** A card that left their team shows "With another team" (or "Outside your team (with a manager above you)"), and its story ends with "Moved to another team" — "What happened to the card after it left your team is not shown." Amounts appear only after the outlet scratched.

✅ Try: as HO, search a card XSR1 redeemed and read its story. Then as the SO above XSR1: the same card is visible; a card of another team is not.

---

## 9. HO / Gifsy — allocate to many people at once (Bulk allocate with Excel)

On **Allocate**, head office and Gifsy see a card **Bulk allocate with Excel** (also while the campaign is switched off or not started; not after it has ended).

1. **Download template**. It has three sheets: **Allocations** (Employee ID, optional name, Club, Number of cards), **How to fill**, and **Clubs**. Delete the example row.
2. Choose the file under **Filled-in file (.xlsx)** → **Preview**. Nothing moves yet. The preview shows:
   - "… rows read — N rows to allocate (X cards), N rows rejected … Nothing has moved yet." The preview can be confirmed for a limited time (about an hour).
   - A table per club: **To allocate**, **In the pool**, **Short by**. If a club asks for more than the pool has, the file can't be confirmed.
   - **Rejected rows — these will NOT be allocated** (Row, Employee ID, Club, Cards, Why), with **Download rejected rows**.
   - **Check these names (the rows are allocated by Employee ID)** — a name that doesn't match the record is a warning only.
   - **Rows that will be allocated**.
3. Press **Allocate X cards (N rows)** → "Allocate from the pool?" → **Confirm allocation**.
4. It runs **in the background**: "Allocating in the background… X of N rows done". You can leave the page. At the end: "Done: X cards allocated on N rows". The cards pass down through every level above each person, exactly like allocating one by one.
5. The full result (every row allocated / not allocated, with the reason) is on **Downloads** (link on the card; step 12).

**Re-upload warnings:**
- **The same file again** (even re-saved): "This exact file was already allocated to this campaign … Confirming allocates nothing more." Rows already allocated are never allocated twice, unless you tick **Allocate this file again** on purpose (the dialog then says "Allocate this file AGAIN?").
- **A run that stopped part-way:** preview the same file again — only the rows not yet allocated go.
- **A changed file** with people who already got cards of that club from a bulk file: an amber warning lists them (**Row, Person, Club, Now, Given before, Last given**) — "They WILL be allocated again if you confirm." Remove those rows if they were already done.

**Refused rows** include: unknown Employee ID, a club that isn't in the campaign, the same person + club on two rows, and **hidden or filtered rows** — "Hidden row (hidden or filtered out in Excel) — unhide it or delete it, then upload again." What you see in Excel is what gets applied.

✅ Try: a 3-row file (one good row, one row with a wrong club, one hidden row) → preview shows 1 to allocate and 2 rejected → confirm → result on Downloads. Upload the same file again → "already allocated" warning.

---

## 10. HO — the outlet list (Outlet list)

Head office menu **Outlet list** — the same screen Gifsy has under Setup → outlets. Pick the campaign, **download the template**, fill it, upload, check the preview, confirm. Nothing is saved before confirm. **Confirm sits at the top of the preview**; below it each group of rows is one closed line with its count — not applied (red), rows to check and new mobiles (amber), updates, new outlets. Click a line to open it; Download sits on the red and amber lines (2026-12-23). Below it: **Upload history** (also a closed line) and the list of outlets (search by outlet ID, name or mobile).

---

## 11. HO — the team structure (Employee hierarchy)

Head office menu **Employee hierarchy** — "Your sales team structure — who reports to whom." It opens the shared hierarchy page **without the loyalty menus** (Pladis only has scratch cards), with **← Back to scratch cards** at the top. The back arrow also returns to scratch cards. Head office can't open any other admin page this way.

---

## 12. HO — Downloads

Background results (for example the bulk-allocation result, step 9) are on **Downloads**. Head office (and Gifsy) open it from the **Downloads** item in the scratch menu (also a Home tile; under **More** on a phone) or from the link on the bulk-allocation card. Sales users and MIS do not see this item. Like the hierarchy page, it opens without the loyalty menus, with **← Back to scratch cards**.

---

## 13. Gifsy — pay the outlets (Payments)

Your Gifsy login → **Payments**.

1. Top figures: Ready to pay, **Awaiting approval**, **In open payment files**, **Approved, no UPI — unpayable**, **Paid**, **Failed**.
2. **Create a payment file** → "Create this payment file?" → download the bank Excel. Those cards are locked into that file until its bank result is uploaded.
3. **Upload the bank result** (the bank's returned Excel). It is applied in the background; watch **Bank result apply** for paid / failed counts.
4. Failed payments go into the next payment file automatically. If the UPI ID was wrong, fix it first with **Correct an outlet's UPI ID**.
5. Check the 194R figures (**194R per card**, **194R status totals**).

✅ Expect: after "paid", the outlet's link shows "✅ ₹X paid to your UPI ID on <date>.".

---

## 14. Gifsy — the Pladis switches

Gifsy console → **Clients** → Pladis India → **Feature Flags**. Under **Scratch cards module** there are extra Pladis switches (shown only while the scratch module is on) — this section covers "Hide the tier", "Outlet beats + ISR mapping" and "Outlet name is free text" (OFF everywhere, added 2026-12-16). Only Gifsy can change them. **"Hide the tier from reps and outlets" is ON for Pladis on staging since 2026-12-14** (Pladis asked: the field rep must not know the club or the amount; SO and above see it). "Outlet beats + ISR mapping" is still OFF everywhere. On prod, turn "Hide the tier" on for Pladis at go-live.

### Hide the tier from reps and outlets

When ON:
- **ISR / XSR (the lowest sales level)** never sees the club (Classic / Privilege / Elite). Redeem shows one **Cards in hand** total instead of a tile per club, and only **Cards now** (no Club figure). Refusal messages never name a club.
- **The outlet page** shows no Club row.
- The system still picks the right club from the cases, as before.
- SO and above, head office, MIS and Gifsy still see clubs everywhere.
- Message templates may not use the club variable while it is on.

### Outlet beats + ISR mapping

When ON:
- **The outlet Excel** gets four more columns: **Beat ID**, **Beat Name**, **ISR ID** (the employee code of the ISR who looks after the outlet; it must be an active ISR) and **New outlet ref**. The outlet list on screen shows **Beat** and **ISR** ("Unmapped" when no ISR).
- **Redeem, step 1** becomes a searchable list: **Outlet** — "Type outlet ID or name". It shows only outlets this rep may give cards to, each with its beat and a tag: **Your outlet**, **Your team** or **Open to all**.
- **A mapped outlet** can get cards only from its ISR or their managers. Anyone else gets: "This outlet is mapped to another ISR — only they or their managers can give it cards." Unmapped outlets: anyone in the sales team.
- **A new outlet:** type the shop name in the search and tap the last option **Not in the list — add "…"** — the **Outlet name** (filled with what you typed) and **Beat name** boxes appear on the same screen. The outlet ID stays blank — head office adds it later. If an ISR adds it, it is mapped to that ISR; if a manager adds it, it is left open to the whole team.
- **Duplicate refused:** adding a new outlet with the same name and beat as one already in the list gives "This outlet is already in the list — pick it from the search."
- **In the lists**, an outlet with no ID shows **— (new, no ID yet)**, and the outlet list shows its **New outlet ref**. Head office gives it its real ID by putting that ref in the **New outlet ref** column of the next upload, with the real Outlet ID. A **Possible duplicate outlets** box (**Check now**) lists same-beat outlets with the same or similar names; nothing is blocked.

**Gifsy fixes and the 194R tax (one paragraph):** prizes won by an outlet with no ID are still recorded for 194R straight away, under a temporary reference. When the outlet gets its real ID, its 194R rows move to that ID automatically and the screen lists them under **194R rows moved to the new Outlet IDs**. If a rep added a shop that already exists, Gifsy presses **Same shop as…** on that row, types the **Outlet ID of that shop** and a **Reason**, and presses **Move to that outlet**: its 194R rows move there. If an upload gave the wrong ID, Gifsy presses **Undo wrong ID** (or **Undo same shop**), with a reason, and the rows move back. Rows from an earlier, already-closed financial year keep what was recorded; the platform never redoes TDS already worked out, and says so loudly when it finds such rows.

✅ Try (only after Gifsy turns the switch on for a test): as XSR1, search an outlet mapped to XSR2 → it is not in your list. Add a new outlet with a name + beat → redeem → it shows "— (new, no ID yet)" in the HO outlet list. Add the same name + beat again → refused.

### Outlet name is free text (no character rules) — added 2026-12-16

A Gifsy-only switch, OFF for every client until turned on (for Pladis). When ON, an outlet name — typed by a rep for a new outlet, given in the outlet Excel, or set by Gifsy when editing a redemption — can hold **any characters**: brackets, #, @, +, long numbers, web addresses, emoji, any language. Up to **100 characters** (60 when OFF). Line breaks, tabs and invisible characters are still removed and extra spaces are collapsed (WhatsApp refuses them in a message). The outlet Excel's "How to fill" sheet describes whichever rule the client has. When OFF, nothing changes: letters, numbers, spaces and . , & ' - / only, no web address, no 6+ digits in a row, up to 60.

✅ Try (after Gifsy turns it on for the test client): add a new outlet named `Sharma (Main) #2 @Gate+1` → accepted and shown exactly like that in Redeem, Transactions and on the outlet's link page. A name of 101 characters → "The outlet name is longer than 100 characters — shorten it." Download the approvals Excel: a name starting with = + - @ shows as plain text (with a leading '), never as a formula. Turn the switch OFF → the same name is refused again.

---

## 14A. Everyone — rates and charts (Summary)

Menu **Summary** ("My summary" for reps), below "Needs attention". Counts only — never amounts.
- **Rates:** **Redeemed rate** = cards redeemed ÷ cards that reached you (and your team), and **Scratched rate** = cards scratched ÷ cards redeemed, e.g. "62% — 310 of 500". "—" when there is nothing to divide by. Head office, MIS and Gifsy see the whole campaign.
- **People table:** head office / MIS / Gifsy see the top of the team; a manager sees their direct reports — each row includes that person's whole team. A vacant manager post is replaced by the people below it (their own cards show on a "(removed) — own cards only" row); a manager's own cards show on "You — own cards". The rows add up to the Rates figure. Over 100% is marked ⚠ ("people moved between teams after receiving cards").
- **Zones** (head office / MIS / Gifsy): Redeemed, Scratched, Scratched % by the zone recorded on each redemption — the same as the Zones list.
- **Charts:** **Redemptions per day** (the last 90 days of the campaign, or the campaign so far) and **Cards by club** (Allocated / Redeemed / Scratched). Each chart has **Show as a table**. The club chart is not shown to ISR / XSR when "Hide the tier" is on.

✅ Try: as HO, the people rows add up to the Rates card. As the SO above XSR1, only your team appears. As XSR1, only your own rates (no table).

---

## 14B. HO / Gifsy — who signs in (Login history)

Menu **Login history** (head office and Gifsy only; under **More** on a phone). One row per person: Name, Employee ID, Role / level, Mobile (masked), Status, **Last sign-in**, **Sign-ins** (each OTP sign-in — staying signed in is not a new one), **Active days** this month, last month and per month for 6 months (a day the person used the app; counted from 30 Jun 2026).
- Filters: Role / level, Search (name, employee ID, or the **last 1–4 digits** of the mobile), **Never signed in**, **Not active in the last 30 days**, **Hide removed / left people (N)** (on by default). **Download Excel** gives the same filtered rows (mobiles masked).

✅ Try: tick "Never signed in" — the count next to it matches the rows. MIS / sales users don't see this menu item.

---

## 14C. Head office + ZTMSE — zonal quota (ZTMSE)

A **ZTMSE** looks after one zone (one ZNM's area). Head office or the NSM gives them a **quota** of cards; they give
cards only from that quota to anyone in their zone (the ZNM included) and can take back any unused card in their
zone (it returns to their quota). They see their zone's Summary, Transactions, Unclaimed (view only), Card history and
Reports. They can **never** redeem to an outlet or approve prizes, and never see another zone.

**Set up (head office or Gifsy)** — Employee hierarchy → **ZTMSE** panel (shown only for clients with scratch cards):
1. Turn the level on (the name can be changed — Pladis: "ZTMSE").
2. **Add a ZTMSE**: Employee ID, name, mobile, and **Zone** = pick the ZNM. Their NSM is set automatically (the NSM
   above that ZNM). ZTMSEs are added and changed only on this panel — never through the hierarchy Excel.
3. **Change zone**: the panel first shows what will happen (cards they hold stay with them; cards the old NSM gave
   them stay counted under the old NSM) and saves only after **Change zone anyway**.
4. Moving a ZNM to another NSM in Edit user shows the same kind of warning and saves only after **Save anyway**.

**Try (staging):**
1. As HO, add a ZTMSE for the ZNM's zone → Allocate → give the ZTMSE 20 cards (from the pool, through the NSM).
2. Sign in as the ZTMSE → lands on scratch Home ("Your zone: …", "20 cards in your stock"). Allocate → give 5 to an
   XSR in the zone (the cards pass through the ZNM, so the ZNM's "received" goes up too). Try someone outside the zone
   → "That person is not in your zone."
3. As the ZTMSE, take back 2 unused cards from someone in the zone → back in the ZTMSE's stock.
4. Redeem is not in the menu; opening it shows "A ZTMSE gives and takes back cards in their zone but cannot redeem".
5. Summary as the NSM: the rows (the ZNM and the ZTMSE's own cards) add up to the NSM's received.
6. Card history shows "Taken back by ZTMSE <name> from <holder>". Login history (HO) lists the ZTMSE.

✅ Expect: a ZTMSE can open only the scratch-card portal (every other page sends them back); nothing outside their
zone is visible; every figure adds up for the ZNM, NSM and head office.

---

## 14D. Gifsy admin — Edit / Delete an unpaid redemption

**Who:** only a **Gifsy admin** who has opened Pladis India (assumed). Head office, MIS, Gifsy staff and the sales team never see these buttons, and the server refuses them too.

**Where:** **Transactions** → click the redemption to open it → **Edit** or **Delete** (next to the resend buttons).

**The lock:** once **any** card of the redemption is in a payment file — exported, paid, or failed after it was exported — the redemption can no longer be changed.
- The opened row shows **"Locked — in a payment file"** instead of the two buttons.
- If it got locked while the dialog was open, the dialog names the payment file and its date (e.g. "Locked — card(s) already in payment file PAY-PL25-3 (12 Dec 2026).") and shows only **Close**.
- A redemption with 194R tax records is locked the same way.

**The reason:** both dialogs need a **Reason (required)**, 5 to 500 characters. "Visible to the rep and their managers in card history." The button stays grey until the reason is long enough.

**Both dialogs** first show a short summary: **Outlet**, **Cards** (count · club), **Outlet progress** (Link sent / Opened / UPI given / Scratching / Scratched) and **Redeemed by** (rep, date).

### Delete

The confirm box lists, in plain words, exactly what will happen — for example:
- "2 cards go back to Ravi Kumar; they can be given again."
- "The outlet already scratched and saw ₹150." (only if it scratched)
- "Head office approved 2 cards (₹150) — these approvals are discarded." (only if approved)
- "The outlet's UPI ID, club and mobile link are cleared." (only when this was the outlet's only redemption)
- "The outlet is NOT sent any message; its link will just say it's no longer valid."
- "The outlet can be given cards again." — only when it is true. With "one redemption per outlet" on and the same shop (or its twin) still holding a redemption, or with the outlet already at its card limit, this line instead says plainly why it **cannot** be given cards again.
- **"This cannot be undone."** (in bold red)

Then **Reason** → red **Delete redemption**. What happens:
- The cards go back to the rep **unscratched** and can be given again. A card given again gets a **new** value — never the old one.
- The outlet's cases and cards from this redemption come off its totals.
- When this was the outlet's **only** redemption: its club, its mobile link and the UPI ID it gave on that link are cleared.
- Messages still waiting to go to the outlet are cancelled. **No message is sent to the outlet.** Its link now shows "This link is no longer valid."
- The outlet can be redeemed again — also when "one redemption per outlet" is on — unless the same shop still has another redemption, or the outlet is already at its card limit (the confirm says so before you delete).
- A message that was already on its way at that moment is checked again just before sending and is normally stopped; the note says if any may still reach the outlet.
- It **cannot be undone**. To put it back, the rep redeems again.
- The row disappears from Transactions; the green note above the list says what happened (e.g. "Deleted SC-PLUAT1-000004 — 2 cards are back with Ravi Kumar.").

### Edit

What can be changed:
- **UPI on a mobile change (owner decision, 15 Dec 2026):** if the outlet gave its UPI ID through the old link, changing the mobile **clears it** — the new number's owner is asked for their own UPI ID on the new link before scratching. Before you save, an amber note says "The UPI ID entered through the old link (ma***ed@ybl) will be cleared; the new number will be asked for UPI."; the result says it "was cleared". A UPI ID the outlet already had before this link (or one Gifsy corrected) is kept.
- **Outlet mobile** — the same checks as at redemption (e.g. a sales user's phone is refused). Pasting "+91 98765 43210" or "098765 43210" becomes 9876543210; any other number longer than 10 digits is refused with "Enter the outlet's 10-digit mobile number." (never cut short). A **new link goes to the new number** and the old link shows "This link is no longer valid." **No link is sent** when the campaign is closed or the outlet has already scratched every card — the grey note says so: "Mobile updated. No link sent — the campaign is closed." / "…the outlet has already scratched every card." Refused when the outlet has other redemptions on that mobile.
- **Outlet** — **Keep this outlet**, **Move to an outlet from the list** (search → pick), **Type an outlet ID (not in the list)**, or, with "Outlet beats + ISR mapping" on, **New outlet with no ID** (Outlet name + Beat). The move runs the same mapping and "once only" checks as a redemption, **for the rep who redeemed** (not for Gifsy). The cases and cards move with it. Refused when the target outlet is in another club, would go over its card cap, or has a different UPI ID.
- **UPI ID** is not changed here: **Change UPI ID** opens **Payments → Correct an outlet's UPI ID** (the dialog shows the outlet ID to look for).
- **Cases cannot be edited.** To fix cases, delete the redemption and redo it.

If you press Save again while the new link is still being sent (or the reply was lost), the amber note says the link "is being sent — the outcome is not known yet" — check the link's delivery on the Transactions row before pressing **Send a new link**. It never claims "not sent" when that is not known.

Only what you changed is sent. If the new link did not go out on every channel, an amber note names the channel and the reason (e.g. "SMS: not sent — …"); use **Send a new link** on the row.

**Safe to retry:** a double click, or pressing the button again after "It may or may not have been saved", does the change **once**. If the change was not confirmed and you close the dialog, the row is re-read so it shows what really happened. If someone deleted the redemption meanwhile, you see "This redemption was already deleted …" and the row is re-read.

While the change is being saved, the dialog cannot be closed (Escape or Close shows "Working… please wait").

### What others see afterwards

- **Outlet's link** — "This link is no longer valid." (no cards, no retry). It appears after a delete, and on the old link after a mobile change.
- **Card history** — each card of the redemption gets a row **"Deleted by Gifsy: <reason>"** (with who it went back to) or **"Edited by Gifsy: <reason>"** (with what changed, e.g. "Mobile 98xxxxxx01 → 98xxxxxx02"). They show in the card's story and in **All actions** (filter **Deleted by Gifsy** / **Edited by Gifsy**). The deleted redemption's **"Redeemed"** step stays in the story.
- **Approvals** — a decision on a card that was given out again after a delete is refused with "This card was re-issued after a delete — reload approvals." The list reloads by itself.

✅ Try: redeem 2 cards (XSR1) → as Gifsy admin, **Edit** the mobile to your own → the new link arrives (or the grey note says why not) and the old link says "no longer valid". Then **Delete** with a reason → read every confirm line → the cards are back with XSR1, Card history shows "Deleted by Gifsy: …", and XSR1 can redeem the same outlet again. Create a payment file for another redemption → its row says "Locked — in a payment file".

---

## 14E. Gifsy — measure outlets by sales value (₹) instead of cases — added 2026-12-17

**Who:** Gifsy admin (setup), then a sales rep, head office and MIS. **On staging since 2026-12-18.** A ready test campaign exists: **INR measure test (INRTST)** — switched off; Gifsy switches it on to test (clubs Classic ₹5,000 / Privilege ₹15,000 / Elite ₹40,000; test rep XSR Two holds 20 cards).

**What it is:** a per-campaign setting **"Measure outlets by: Cases / Sales value (₹)"**. In ₹ mode the clubs,
bands and cap use the outlet's total sales value in rupees instead of total cases. The rules are the same.

1. **Set it** — on a **fresh** campaign (no cards yet), Setup → **Measure outlets by** → **Sales value (₹)** → save.
2. **Thresholds in ₹** — set club minimums and bands in rupees (e.g. Silver ₹10,000; Gold ₹50,000). The screen shows
   ₹ labels and help text; values show as ₹1,00,000 (Indian grouping).
3. **Create and allocate cards** as usual (§2).
4. **Rep redeems** — enter `15,000` → the right club and card count show; redeem a second time to the same outlet with
   `₹ 40,000` → only the extra cards are given. Also try `Rs 15000` and `1,00,000.50` → accepted.
5. **Errors in ₹** — enter a lower value than last time → the message talks about rupees, not cases. Try 3 decimals
   (`1000.555`) or more than 8 digits before the point → refused with a clear message.
6. **Everywhere in ₹** — Transactions, Summary, Unclaimed, Reports, Card history, and every Excel download: column
   headers say rupees and the values are in ₹ (no "cases" anywhere for this campaign).
7. **Locked once cards exist** — on this campaign (cards now created) try to change **Measure outlets by** → refused
   with a clear message; the setting stays ₹.

✅ Expect also: a **Cases** campaign (e.g. PLUAT1) looks and behaves exactly as before — "cases" labels, and `1,000`
(with a comma) is still refused there.

---

## 15. Things to try that should be refused

- Rep redeems with no cards in hand → an amber note to ask the manager to allocate cards before redeeming.
- Campaign switched OFF → redeem says "This campaign is closed."; the outlet's link says "This campaign is closed", with "Rewards you already scratched will still be processed, and paid if the company approves them."
- Wrong outlet ID format → "This outlet ID does not match the campaign format."
- MIS user tries to send a new link → no button.
- MIS user without the approve right → no Approvals in the menu or on Home.
- MIS user or rep opens Approver access → "Head office chooses who may approve scratch cards. Your role can't change this."
- Bulk allocation file with a hidden row → that row is rejected.
- With "Outlet beats + ISR mapping" ON: redeem an outlet mapped to another ISR → refused; add a new outlet that is already in the list → refused.
- With "Outlet name is free text" OFF (every client but Pladis): an outlet name with a symbol like # or @, a web address or a 6+ digit number → refused. ON: a name over 100 characters → refused.
- A Pladis user opens `/admin/...` (other than Employee hierarchy and Downloads for head office) → sent back to scratch **Home**.
- Head office, MIS, Gifsy staff or a sales user → no **Edit** / **Delete** on Transactions (the server refuses them too). Only an assumed Gifsy admin can (14D).
- A redemption with a card in a payment file (exported, paid, or failed after export) → the row shows "Locked — in a payment file"; no Edit / Delete.
- After a delete: **Send a new link** / **Get link (Gifsy)** on that redemption → "This redemption was deleted by Gifsy — no new link can be sent."
- After a delete: the rep's redeem form that was still open for that outlet (same OTP) is refused with "This redemption was deleted by Gifsy — start a new redemption."
- After a delete and the card given out again: approving / rejecting it from an old Approvals screen → refused with "This card was re-issued after a delete — reload approvals." (14D).

---

## Cautions on staging

- Placeholder message templates: link messages most likely won't deliver (step 4). Once Pladis's real templates are in, messages really go out — **only use your own number as an outlet mobile** and don't resend on other test outlets.
- Payments are not real money on staging: no bank is involved; you upload the bank-result Excel yourself.
- Don't leave either Pladis switch ON after a test unless Pladis asked for it.
- Scratch cards are on prod but switched off. Nothing you do on staging touches prod.
