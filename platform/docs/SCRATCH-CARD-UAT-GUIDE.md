# Scratch cards — UAT walkthrough on staging (Pladis India)

_Written 2026-12-05 for staging `1231b8d6`. Screen and button names below are taken from the code, word for word._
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

| Club | Cases | Cards the outlet gets | Cards created | With XSR1 (9000000325) |
|---|---|---|---|---|
| Classic | 5 – 14 | 1 card | 15 (from 1 Dec) | 4 |
| Privilege | 15 – 39 | 15–29 cases: 2 cards · 30–39: 3 cards | 22: 10 × ₹50, 8 × ₹100, 4 × ₹200 | 10 |
| Elite | 40 and above | 40–74: 3 cards · 75–99: 4 · 100+: 6 | 22: 10 × ₹100, 8 × ₹200, 4 × ₹500 | 10 |

The rest stays in the pool (Privilege 12, Elite 12) so you can practise **Allocate** yourself. Classic's pool is empty.

**Try it as XSR1:** redeem with 8 cases (Classic, 1 card), 20 cases (Privilege, 2 cards), 45 cases (Elite, 3 cards). Cases are **cumulative** for the outlet, so using the same outlet ID again counts from its earlier total; use a new outlet ID each time for clean tests.

### Test logins

| Who | Mobile | What they see |
|---|---|---|
| Pladis HO (client admin) | 9000000310 | Dashboard, Allocate, Transactions, Unclaimed, Reports, **Approvals** |
| Pladis MIS user | 9000000311 | Dashboard, Transactions, Unclaimed, Reports — **view only**, no Resend |
| Sales hierarchy, top → bottom | 9000000320 (PLD-NSM) … 9000000324 | Dashboard, Allocate (if they have a team), Redeem, Transactions, Unclaimed, Reports (NSM / ZNM only) |
| Sales rep **XSR1** | **9000000325** | Redeem, Dashboard, Transactions, Unclaimed (no Allocate — nobody below) |
| Sales rep XSR2 | 9000000326 | Same as XSR1 |
| Gifsy (you) | your own Gifsy admin login | Everything above **plus Payments and Setup** |

**Gifsy login:** the Gifsy pages have no menu link into scratch cards. Open Pladis India the way you open any client, then go to **`https://uat-pladisindia.gifsy.in/scratch/dashboard`**. The Pladis users land there on their own after signing in.

**Phone vs laptop:** every screen works on both. On a phone the bottom bar shows each role's 4 most-used screens plus **More** (the rest).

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

## 2. HO and managers — give cards down the team (Allocate)

Sign in as **HO (9000000310)** → **Allocate** → **Allocate cards**.

1. Pick **Campaign** PLUAT1 and the **Club**.
2. The figures at the top: **In pool**, **Allocated from pool**, **Held**, **Received**, **Self-redeemed**, **Team-redeemed**.
3. **Give cards to** → the person directly below you → **Number of cards** → confirm "Allocate cards?".
4. Sign in as each level below in turn and pass cards down until **XSR1 (9000000325)** holds some.
5. Also try **Take back from (team)** → "Retrieve cards?" — cards come back up one level.

✅ Expect: you can only give to your own team; you can't give more than you hold.

---

## 3. Sales rep — redeem cards to an outlet (Redeem)

Sign in as **XSR1 (9000000325)** → **Redeem** → **Redeem to an outlet**. The four steps:

1. **Look up the outlet** — type an **Outlet ID**. A known outlet shows "In the outlet list". An unknown one shows "New outlet — it will be added as "not in list"" (you can then type **Outlet name (optional)**).
2. **Outlet mobile number** — 10 digits. **To see the outlet side yourself, type your own mobile here** (see step 4).
3. **Verify the OTP** — on staging the page says in amber "No SMS went to … — this is a test server. Enter the test OTP below." → type **123456**.
4. **Cumulative cases sold (this campaign)** — e.g. 6. Under 5 shows "No cards can be given for these cases."
5. Submit → a success box with the reference (e.g. `SC-PLUAT1-00000x`) and **Redeem another outlet**.

Below it, **My redemptions** lists what you gave. "Amounts stay hidden until the outlet scratches." Each row shows whether the link message went out, and has **Send a new link** (the old link stops working).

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

## 5. Everyone — follow up (Dashboard, Transactions, Unclaimed, Reports)

| Screen | What to check |
|---|---|
| **Dashboard** | Cards issued / scratched, Redemptions, **Links not yet scratched**, **Needs attention** (e.g. amber "Redemptions to check", **Removed users holding cards**), Zones, Message counters. |
| **Transactions** | Every redemption in your area (a manager sees their whole team; HO / MIS see everything). Filters: Whose, Club, From, Search, **Flagged to check only**. Click a flag to see **Why this redemption is flagged**. Download the **Outlet list** / **Outlet progress**. |
| **Unclaimed** | Links the outlet hasn't finished, with **Where the outlet stopped**. Rep / manager / HO can send a new link; MIS can only look. |
| **Reports** | The history Excel (NSM, ZNM, HO, MIS, Gifsy). Filters: Whose, Club, From, Search. |

✅ Expect: a rep sees only their own redemptions; a manager sees their whole team; amounts appear only after the outlet scratched.

---

## 6. HO — approve or reject (Approvals)

Sign in as **HO (9000000310)** → **Approvals**.

1. The totals: **Awaiting approval**, **Approved**, **Rejected**.
2. Approve / reject card by card, with a **Remark**.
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

- Rep redeems with no cards held → "You hold no cards for this campaign. Ask your manager to allocate cards before redeeming."
- Campaign switched OFF → redeem says "This campaign is closed."; the outlet's link says "This campaign is closed", with "Rewards you already scratched will still be processed, and paid if the company approves them."
- Wrong outlet ID format → "This outlet ID does not match the campaign format."
- MIS user tries to send a new link → no button.
- A Pladis user opens `/admin/...` → sent back to the scratch dashboard.

---

## Cautions on staging

- Placeholder message templates: link messages most likely won't deliver (step 4). Once Pladis's real templates are in, messages really go out — **only use your own number as an outlet mobile** and don't press **Send a new link** on other test outlets.
- Payments are not real money on staging: no bank is involved; you upload the bank-result Excel yourself.
- Scratch cards are on prod but switched off. Nothing you do on staging touches prod.
