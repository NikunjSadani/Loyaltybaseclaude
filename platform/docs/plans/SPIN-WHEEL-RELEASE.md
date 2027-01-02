# Spin-the-Wheel: production release

Prepared 2027-01-02. **Not released. Every step marked OWNER needs the owner's own go-ahead.**

## What goes out
- **Wheel only:** branch `release/spin-wheel-prod` = `origin/main` (`91a94217`, what production runs) + `feat/spin-wheel`. It leaves out
  the newer work on `develop` (background UTR apply, re-KYC payment, wallets in debt), which has its own release.
- ⚠️ PLATFORM-WIDE: the shared pieces P1 to P10 in `SPIN-WHEEL-MODULE-PLAN.md` §9. P4, P9 and P10 run for every client;
  the rest sleeps until a client's `spinWheel` switch is on.
- 3 migrations, add-only: a new OTP purpose, the `spin_*` tables, one terms column. No existing table loses or changes data.
- No new secret or setting. `EDGE_SECRET`, `GCS_BUCKET` and `MSG91_AUTH_KEY` are present on production (names checked 2027-01-02).

## Steps
1. Full gates green on the release branch.
2. OWNER: go-ahead, naming production.
3. If `main` has moved, merge it in and run the gates again.
4. Database backup on demand (note its id).
5. Push the release branch to `main`. Do not merge `develop`.
6. OWNER: Actions → "Deploy — Production (main)" → Run workflow. Never re-run an old run.
7. Check: serving version, migrations, sign-in page of every live client, no `/spin` or `/wheel` for clients without the
   switch, scratch-only client and zonal admin sign-in as before, no error logs.
8. Merge `main` back into `develop`.

**Going back:** redeploy the previous `main`. The new tables can stay; the old version does not read them.

## Before the first real campaign
| Item | Who |
|---|---|
| Real-phone test on staging (STGTEST1, until 2027-01-12) | Owner |
| Templates below approved in MSG91 and typed into the campaign | Owner submits, Gifsy admin types |
| One OTP and one claim on a real phone on production, in a small TEST campaign | Owner + Claude |
| Client's `spinWheel` switch on | Owner |
| CA's answer. Gifts cannot be marked as sent before the campaign's tax decision is recorded | Owner |

## Message templates
Without the OTP template and "claim submitted" a campaign cannot be switched on. WhatsApp: category **Utility**, language
**English (`en`)**, body text only, no header, footer, buttons or links. The order of the values is fixed in the code.

**OTP (SMS, MSG91 template ID).** First choice: the client's sign-in OTP template that is already approved, if its wording
does not name another purpose. Otherwise a new DLT template:
> ##OTP## is your OTP to sign in to the Spin the Wheel campaign. Do not share it with anyone. - GIFSY

**`spin_claim_submitted`** (1 outlet, 2 gift, 3 campaign)
> Hello {{1}}, we have received your details for your gift {{2}} from {{3}}. We will check them and then send your gift to the address you gave. You do not need to do anything now.

**`spin_details_sent_back`** (1 outlet, 2 gift, 3 campaign, 4 reason)
> Hello {{1}}, we could not accept the details you sent for your gift {{2}} from {{3}}. Reason: {{4}}. Please open the same campaign link, sign in and correct your details before the campaign ends.

**`spin_gift_sent`** (1 outlet, 2 gift, 3 campaign, 4 courier, 5 tracking number or "-")
> Hello {{1}}, your gift {{2}} from {{3}} has been sent. Courier: {{4}}. Tracking number: {{5}}. Please keep your phone reachable for the delivery.

Samples for the approval form: Sharma Stores; Mixer Grinder; New Year Wheel; The PAN photo is not clear; Blue Dart; 1234567890
