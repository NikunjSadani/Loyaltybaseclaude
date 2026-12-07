# Scratch cards — UAT walkthrough on staging (Pladis India)

_Updated 2026-12-07 for staging `ff437768` (new look, tile Home, simpler Redeem). Screen and button names below are taken from the code, word for word._
_Use it for your own run-through first, then to walk Pladis through their UAT._

---

## 0. Before you start

| What | Value |
|---|---|
| Staging site | **https://uat-pladisindia.gifsy.in** (opens the "Sign In — Pladis India Loyalty" page) |
| OTP for every staging login | **123456** (staging never sends a login SMS) |
| Test campaign | **PLUAT1** "Pladis UAT Test" (live until 31 Dec 2026), 3 clubs — see the table below |
| Message templates on PLUAT1 | Placeholders (`uat_test_*`). **The outlet's WhatsApp / SMS link will most likely not arrive** until Pladis's real templates are in — see step 4. |

### Clubs and cards on PLUAT1 (set up 2026-12-07)

The rep's **Cumulative cases sold** decides the club and how many cards the outlet gets.

| Club | Cases | Cards the outlet gets | Cards created | With XSR1 at set-up (9000000325) |
|---|---|---|---|---|
| Classic | 5 – 14 | 1 card | 15 (from 1 Dec) | 4 |
| Privilege | 15 – 39 | 15–29 cases: 2 cards · 30–39: 3 cards | 22: 10 × ₹50, 8 × ₹100, 4 × ₹200 | 10 |
| Elite | 40 and above | 40–74: 3 cards · 75–99: 4 · 100+: 6 | 22: 10 × ₹100, 8 × ₹200, 4 × ₹500 | 10 |

The rest stays in the pool (Privilege 12, Elite 12) so you can practise **Allocate** yourself. Classic's pool is empty.

**Try it as XSR1:** redeem with 8 cases (Classic, 1 card), 20 cases (Privilege, 2 cards), 45 cases (Elite, 3 cards). Cases are **cumulative** for the outlet, so using the same outlet ID again counts from its earlier total; use a new outlet ID each time for clean tests.

### Test logins

| Who | Mobile | What they see |
|---|---|---|
| Pladis HO (client admin) | 9000000310 | Home, **Approvals**, Summary, Transactions, Unclaimed, Allocate, Reports |
| Pladis MIS user | 9000000311 | Home, Summary, Transactions, Unclaimed, Reports — **view only**, no Resend |
| Sales hierarchy, top → bottom | 9000000320 (PLD-NSM) … 9000000324 | Home, Redeem, Summary, Allocate (if they have a team), Transactions, Unclaimed, Reports (NSM / ZNM only) |
| Sales rep **XSR1** | **9000000325** | Home, **Redeem**, My summary, Transactions, Unclaimed (no Allocate — nobody below) |
| Sales rep XSR2 | 9000000326 | Same as XSR1 |
| Gifsy (you) | your own Gifsy admin login | Everything above **plus Payments and Setup** |

**Everyone lands on Home** — big tiles, one per screen you can use, most-used first, with counts on them (e.g. "23 cards in hand" on a rep's Redeem tile, "2 cards to approve" on HO's Approvals tile). The figures page that used to be the landing is now **Summary** ("My summary" for reps), one tap away.

**Gifsy login:** the Gifsy pages have no menu link into scratch cards yet. Open Pladis India the way you open any client, then — **in that same tab, keeping its web address** — change the end of the address to **`/scratch/home`**. Sign-ins belong to a web address: if `uat-pladisindia.gifsy.in` is signed in as a Pladis user, links there open as that user.

**Campaign:** the campaign is chosen once, at the top of the screen (with one campaign it just shows its name). Every screen follows it.

**Phone vs laptop:** every screen works on both. On a phone the bottom bar shows Home plus the role's most-used screens (a rep: Home, Redeem, Summary, Transactions, Unclaimed), and **More** for the rest.

**Tip:** use one browser for yourself and a private / incognito window for the second role, so you don't keep signing out.

---

## 1. Gifsy — check the campaign setup (Setup)

Menu **Setup** → **Scratch-card campaigns** → open **PLUAT1**.

| Screen | What to check |
|---|---|
| Campaign page | **Redemption switch** is ON and says "Everything needed to switch on is in place." Switching it OFF stops new redemptions, allocations and every outlet link at once; approvals and payouts carry on. |
| **Clubs & bands** | Club "Classic": **Minimum cases** 5, **Cap per outlet (1–6)** 3. Bands = how many cards each case count earns. |
| **Cards** (card stock) | Create cards: **Denomination (₹)** + **Number of cards** → "Create these cards?". A batch can be cancelled only while none of its cards are given out. |
| **Templates & look** | Message template IDs, **DLT-registered link prefix**, colours, **Payout promise text**, **Terms & conditions link**. Pladis's real template IDs go here when they arrive. |
| **Outlet list** (Setup → outlets) | Upload Pladis's outlet Excel. The preview shows New / Updated / Unchanged / Rejected / Conflicts / With warnings **before** anything is saved. |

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

---

## 3. Sales rep — redeem cards to an outlet (Redeem)

Sign in as **XSR1 (9000000325)** → tap the big **Redeem** tile on Home. At the top: one tile per club with your **cards in hand**. Then the steps:

1. **Outlet ID** — just type it; the outlet is **found automatically** a moment after you stop typing. A known outlet shows "In the outlet list". For an ID that isn't in the list yet, it says "No outlet with this ID yet. Finish typing the ID, then press Look up to add it as a new outlet." → press **Look up** once (deliberate, so a half-typed ID never creates an outlet). You can then type **Outlet name (optional)**.
2. **Outlet mobile number** — 10 digits. **To see the outlet side yourself, type your own mobile here** (see step 4).
3. **Verify the OTP** — on staging the page says in amber "No SMS went to … — this is a test server. Enter the test OTP below." → type **123456**.
4. **Cumulative cases sold (this campaign)** — the outlet's total so far (the help text shows the last recorded total). The cards are **worked out automatically**: two big figures, **Club** and **Cards now**. E.g. 20 → Privilege, 2 cards. Under 5 shows "No cards can be given for these cases."
5. Read the amber warning above Submit (cards given are used up even if later rejected) → **Submit** → a success box with the reference (e.g. `SC-PLUAT1-00000x`) and **Redeem another outlet**.

Below it, **My redemptions** lists what you gave. "Amounts stay hidden until the outlet scratches." Each row has **one plain status** — e.g. "Reached the outlet" (delivered, or the outlet opened the link), "Waiting for delivery report", "Not delivered — send a new link" — with **Delivery details** (per channel) underneath, opened automatically when a message failed. **Send a new link** makes a fresh link (the old link stops working).

✅ Expect: the rep never sees prize amounts. The cards come off the rep's holding. The same OTP can't be used twice ("This OTP was already used for a redemption — verify the outlet mobile again.").

---

## 4. Outlet — open the link and scratch (the outlet's phone)

The outlet gets a WhatsApp + SMS link (`…/sc/<code>`). **On staging the link probably won't arrive**: PLUAT1 still has placeholder templates. Until Pladis's real templates are set, get the link yourself as Gifsy:

1. Your Gifsy login (inside Pladis India) → **Transactions** → click the redemption to open it.
2. **Get link (Gifsy)** → "Get a new link?" → **Get new link**.
3. The link appears once in an amber box, with **Copy link**. Open it on your phone (or a phone-sized browser window). The row now shows "New link handed over manually — not sent by WhatsApp/SMS".

Notes: the outlet's previous link stops working. The button doesn't appear once the redemption can no longer get a new link, for example when every card is scratched or the campaign is closed (the reason shows next to the buttons). Only Gifsy sees it. It works on prod too, for support (an outlet lost its message).

When the link opens, the outlet sees:

1. **Transaction details** — Outlet name, Mobile number, Cases bought, Scratch cards.
2. **UPI step** — **Scan UPI QR code**, or type the UPI ID twice (**Type it again**). Tick "Your reward will be paid to this UPI ID." and **I agree to the Terms and Conditions** → **Continue to Scratch Cards**.
3. **Scratch & Win!** — "Tap any card, then scratch it with your finger to reveal your reward." → **Scratch here!** → "Congratulations! You won ₹X".
4. Once every card is scratched: **Total amount won**, **Payout UPI ID** (masked), and "Your reward will be paid to your UPI ID after approval by the company." After payment it reads "✅ ₹X paid to your UPI ID on <date>."

✅ Also try: reopen the link (it remembers what was scratched), and open an old link after **Send a new link** ("This link has been replaced").

---

## 5. Everyone — follow up (Summary, Transactions, Unclaimed, Reports)

| Screen | What to check |
|---|---|
| **Summary** ("My summary" for reps) | Cards issued / scratched, Redemptions, **Links not yet scratched**, **Needs attention** (e.g. amber "Redemptions to check", **Removed users holding cards**), Zones, Message counters. |
| **Transactions** | Every redemption in your area (a manager sees their whole team; HO / MIS see everything). Filters: Whose, Club, From, Search, **Flagged to check only**. Click a flag to see **Why this redemption is flagged**. Download the **Outlet list** / **Outlet progress**. |
| **Unclaimed** | Links the outlet hasn't finished, with **Where the outlet stopped**. Rep / manager / HO can send a new link; MIS can only look. |
| **Reports** | The history Excel (NSM, ZNM, HO, MIS, Gifsy). Filters: Whose, Club, From, Search. |

✅ Expect: a rep sees only their own redemptions; a manager sees their whole team; amounts appear only after the outlet scratched.

---

## 6. HO — approve or reject (Approvals)

Sign in as **HO (9000000310)** → **Approvals**.

1. The totals: **Awaiting approval**, **Not in list (awaiting)**, **Approved**, **Rejected**. Below them, tabs to switch between Awaiting / Approved / Rejected / All. (Known: the selected tab is hard to read in Pladis red — fix pending.)
2. Approve / reject card by card, with a **Remark**. **Approve** is a filled button; **Reject** is outlined in red, so they can't be confused.
3. Or in bulk: **Approve in bulk with Excel** → download, fill in, **Upload filled Excel** → the preview shows **Rows not applied** and why, before anything is saved.

✅ Expect: two people deciding the same card at once → the second gets "Your decision for card X was NOT saved: …".

---

## 7. Gifsy — pay the outlets (Payments)

Your Gifsy login → **Payments**.

1. Top figures: Ready to pay, **Awaiting approval**, **In open payment files**, **Approved, no UPI — unpayable**, **Paid**, **Failed**.
2. **Create a payment file** → "Create this payment file?" → download the bank Excel. Those cards are locked into that file until its bank result is uploaded.
3. **Upload the bank result** (the bank's returned Excel). It is applied in the background; watch **Bank result apply** for paid / failed counts.
4. Failed payments go into the next payment file automatically. If the UPI ID was wrong, fix it first with **Correct an outlet's UPI ID**.
5. Check the 194R figures (**194R per card**, **194R status totals**).

✅ Expect: after "paid", the outlet's link shows "✅ ₹X paid to your UPI ID on <date>.".

---

## 8. Things to try that should be refused

- Rep redeems with no cards in hand → an amber note to ask the manager to allocate cards before redeeming.
- Campaign switched OFF → redeem says "This campaign is closed."; the outlet's link says "This campaign is closed", with "Rewards you already scratched will still be processed, and paid if the company approves them."
- Wrong outlet ID format → "This outlet ID does not match the campaign format."
- MIS user tries to send a new link → no button.
- A Pladis user opens `/admin/...` → sent back to scratch **Home**.

---

## Cautions on staging

- Placeholder message templates: link messages most likely won't deliver (step 4). Once Pladis's real templates are in, messages really go out — **only use your own number as an outlet mobile** and don't press **Send a new link** on other test outlets.
- Payments are not real money on staging: no bank is involved; you upload the bank-result Excel yourself.
- Scratch cards are on prod but switched off. Nothing you do on staging touches prod.
