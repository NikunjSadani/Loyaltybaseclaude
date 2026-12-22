# Credits upload — negative points become deductions (design note)

> **Status: ✅ in prod** (in `fe7900af`, deployed 2026-11-26, at the latest) — current prod: see `RESUME.md` §1.
> Owner decision 2026-11-25. Branch `feat/upload-negative-deductions` (from prod `main` `d1aeb786`).
> **Deductions are TENANT-SCOPED** (one per-client setting, default OFF; ON for Bajaj only). **The "Before you confirm"
> checks are for EVERY client, Deoleo included** (owner 2026-11-25, platform-wide approved): the upload preview call, the
> skipped / rounded / not-applied ticks and the row guards (no zero / negative payout rows; negative points refused when
> deductions are off) — decided in ONE place, `api/src/credits/upload-ack-scope.ts` (§11–§12).

> **2026-12-22 (branch `feat/engine-negative-rate-points`, not deployed):** the points engine can now produce these
> negative rows itself (tenant opt-in `pointsEngine.allowNegativeRatePoints` — returns exceeded sales on rate rules). Owner
> rule "ONE credit file per month": the engine's credit-upload file carries the month's credits AND deductions together
> (deduction narration "Deduction — returns exceeded sales", an About sheet); this upload is the ONLY place they are
> applied — engine in-portal credit is refused for a month with deductions, and the file itself is refused while this
> client's `creditUploadNegativeDeductions` switch is OFF (never a file that drops them). See POINTS-COMPUTE-ENGINE-DESIGN.md §3h.

## 1. What it does

In **Credits & Payouts → Upload**, a **negative POINTS value** (e.g. a target-achievement row of −320 because sales
returns exceeded sales) **deducts** those points from the outlet's wallet instead of being an error.

- **POINTS only.** A negative ₹ **PAYOUT** value stays an error: *"Payout amounts can't be negative — use Reverse on
  Payout Status."*
- **Rounding:** the magnitude is rounded half-up to a whole point (−199.5 → −200, −199.4 → −199); a value whose
  magnitude rounds to 0 (−0.4) is skipped ("nothing to deduct").
- **Safety cap:** the rounded magnitude counts against the existing per-row points cap (`safetyCapPoints`).
- One upload row per (outlet, field), as today (the parser's duplicate check). The server also refuses a batch in
  which the same (outlet, field) has both a credit and a deduction (a line is one or the other — needed for undo).

## 2. The setting

| | |
|---|---|
| Key | `creditUploadNegativeDeductions` (row in `program_settings`, scalar boolean) |
| Default | `false` (absent row, a read error, anything but a strict `true` → OFF) |
| Read on the money path | `TenantSettingsService.getCreditUploadNegativeDeductionsUncached(clientId)` — uncached; create + the confirm pre-checks read it only when a batch carries a negative row; the upload preview (every client) reads it to report `deductionsEnabled`. **The confirm re-reads it INSIDE its transaction** under a SHARED advisory lock (`creditDeductionsLockKey(clientId)` = `CDEDUCT\|<client>`); the console toggle TRIES the same lock EXCLUSIVELY — so an OFF is refused (409, try again) while a confirm is in flight, and a confirm that starts after the OFF commits is refused ("Deductions were switched off for this client while this batch was waiting …", batch stays waiting) (dual audit 2026-12-21) |
| Read by the screen | `EffectiveSettings.creditUploadNegativeDeductions` via `GET /v1/settings` (admins only — omitted for partner / sales, like `creditsPayouts`) |
| Write | **ONLY** `PUT /v1/gifsy/clients/:slug/credit-deductions` body `{"enabled": true\|false}` (`CreditDeductionsService`, `api/src/gifsy/credit-deductions.service.ts`) — GIFSY_ADMIN only (no permission path: a GIFSY_STAFF is refused), strict JSON boolean (`"true"`, `1`, `null` → 400; the DTO reads the raw value so the pipe's implicit conversion can't turn `"false"` into `true`), written for the PATH client (never the caller's JWT tenant). Inside ONE transaction: exclusive advisory lock taken with pg_try_advisory_xact_lock — if a deducting confirm (or another save) holds it, a clear 409 "Another change to this setting or a credits confirm is in progress — try again in a minute. Nothing was changed." (shown as is in the console; never a lock wait that times out into a 500) → read the before-value → write → audit row `CREDIT_UPLOAD_NEGATIVE_DEDUCTIONS` (entityId = slug, `oldValues`/`newValues` `{enabled}`, actor) — concurrent saves never write two audit rows for one change; unchanged = no write, no audit. Settings cache busted. The generic `PUT /v1/admin/settings` **refuses** this key (403, no bypass) since 2026-12-21 |
| Read by the console | `GET /v1/gifsy/clients/:slug/credit-deductions` → `{ slug, enabled, canEdit, lastChange: { byName, at, enabled } \| null, pendingNegativeBatches }` — GIFSY_ADMIN (canEdit true); GIFSY_STAFF with `tenancy:read` + a tenant grant see it read-only (canEdit false, no pending count). Reads the row directly so a DB error shows as an error, never a misleading OFF. `lastChange` falls back to an older generic-settings `PROGRAM_SETTINGS` audit row for this client's setting. `pendingNegativeBatches` = waiting operator batches (newest 50) with a negative OK POINTS row, shown in the OFF confirmation |

### How to switch it on (or off)

Owner decision 2026-12-21 — a real on/off switch replaced the old raw API call:

1. Sign in to the Gifsy console as a **Gifsy Admin** (owner). GIFSY_STAFF (with `tenancy:read` + access to the client)
   see the section read-only ("Read-only — only a Gifsy Admin can change this.").
2. **Clients → <client> → "Credits upload deductions"** (deep link `/gifsy/clients/<slug>#credit-deductions`).
3. The switch *"Deduct negative points from wallets (credits upload)"* shows the client's current state (ON / OFF) and the
   last change (who, when). Click it → a confirmation (focus moves to Cancel; Escape cancels) names the client and the
   effect — ON: wallets may go below zero, an outlet below zero can't redeem until back to zero or more, and a deduction
   can be undone only until new points arrive; OFF: how many waiting batches have negative rows (they'll be refused at
   confirm) → **Yes, turn ON / OFF for <client>**.
4. A green note confirms the new state. A 4xx refusal says "The setting was not changed"; a 5xx / lost reply says the
   change "may or may not have been saved"; both re-read the real state — if that re-read fails too, the old state is
   cleared ("the current state is unknown" + Retry), never shown as current.

ON → negative points in that client's credits uploads are deducted from outlet wallets (a wallet may go below zero and
is repaid from future earnings). OFF → any upload with a negative points row is refused. Turning it OFF does not undo
deductions already applied. Component: `platform/src/components/operator/credit-deductions-section.tsx`; service:
`CreditDeductionsService.get / set` + `CreditDeductionsController` (`api/src/gifsy/credit-deductions.*.ts`); tests
`api/src/gifsy/credit-deductions.spec.ts`, `platform/src/components/operator/__tests__/credit-deductions-section.test.tsx`,
`platform/src/app/gifsy/clients/[slug]/__tests__/credit-deductions-section.test.tsx`.

## 3. The ledger path reused (no parallel ledger)

A deduction is **one wallet movement through the single write path** `WalletService.applyMovement` → `applyMovementV2`
(row lock first, the WP0 oracle computes the transition, one guarded wallet `UPDATE` advancing `movementSeq`, a
`PointsLedger` row, a `WalletTransaction` row with `seq` / `pointsDelta` / `pointsLedgerId`, FIFO lot consumption).

- **Transition:** the WP0 oracle's existing debt-creating debit `legacyDebtDebit(d)` (design §3.2 "Legacy
  debt-creating debit"): `B −= d; D += max(0, d − H); lots consume min(d, H) FIFO`. This is the only WP0 debit that may
  take a balance below zero, and it keeps every engine invariant (I1 `D ≥ 0`, I2 `H = B + D ≥ 0`). The owner rule
  "negative wallets repay from future earnings" then holds automatically: the next credit repays `D` first (§3.2
  Credit, Q12). It is opted into by a new movement flag `allowDebt` used **only** by upload deductions — every other
  debit keeps its guarded (redemption, admin debit) or floored behaviour.
- **Row written:** `WalletTransaction` `DEBIT_ADJUSTMENT`, `points = pointsDelta = −d`, `referenceType 'CREDIT_BATCH'`,
  `referenceId = batch id`, metadata `{ kind: 'UPLOAD_DEDUCTION', fieldId, fieldName, outletCode, rowNum, period }`;
  `PointsLedger` `ADJUST`, `points −d`, `sourceType 'CREDIT_FIELD'`, `sourceId = fieldId`, remaining 0.
- **Passbook line:** "320 points deducted — Target Achievement, 2026-10" (+ " · <narration>" when the row has one);
  dated at confirm like the credits. The field name also resolves through `resolveCreditFieldNames` (it matches the
  batch row by signed amount).
- **Why not `/wallet/adjust`:** the manual debit is *guarded* (refuses when the wallet holds less), so it cannot
  express "negative wallets repay from future earnings"; the reversal engine's `applyCreditReversal` needs a credit
  position to reverse. The deduction uses the same primitive both of them use (`applyMovement` / the WP0 model).

### Unsequenced wallets (the `WALLET_NOT_SEQUENCED` gate)

A wallet with points history the wallet backfill has not sequenced writes through the pre-engine path, which floors
debits at 0 — a deduction there would silently deduct less than the row says. So, exactly like a POINTS reversal:
- the **preview** marks such an outlet ("wallet not prepared for deductions — Gifsy must run the wallet backfill");
- the **confirm** refuses the WHOLE batch (409 `WALLET_NOT_SEQUENCED` / `WALLET_NEEDS_ATTENTION`, outlets named,
  nothing credited or deducted, batch stays `PENDING_CONFIRM`) — checked read-only before the transaction and again
  under the wallet lock inside the movement (`allowDebt` never takes the legacy path);
- the refusal is audited (`REVERSAL_ENGINE_REFUSAL`, phase `CONFIRM_DEDUCTION`) so the attention banner lists it.
A brand-new (pristine) wallet is fine: its first movement is seq 1.

## 4. Confirm — atomic with the credits

`confirmBatch` keeps its ONE all-or-nothing transaction (timeout 180 s):
1. guarded `PENDING_CONFIRM → CONFIRMED` claim (a retry / double click can never deduct twice — the claim is in the
   same transaction, so a failed confirm rolls back whole and is retried safely);
2. PAYOUT entries (unchanged);
3. B9 wallet pre-lock in ascending id + sorted wallet creation — now over the credit **and** deduction outlets;
4. every credit row (CSV order, unchanged), **then** every deduction row (CSV order). Credits first keeps the passbook
   readable and makes the preview's "balance after" the true end state; the final balance and debt are the same in
   either order (the WP0 algebra).
The held-opening-balance pre-check covers deduction outlets too. An outlet that can't be resolved / isn't linked to a
partner is skipped WITH its reason exactly like a credit ("NOT deducted" on the done screen and in the report).

Response (only when the batch has deduction rows — a Deoleo response is unchanged): `pointsDeducted` (rows),
`pointsDeductedTotal`, `deductions[] { outletId, fieldName, points, balanceBefore, balanceAfter }`, skipped
deductions carry `kind: 'DEDUCTION'`.

`CreditBatch.totalPoints` stays the **credited** total (positive rows only; the DTO's `@Min(0)` is kept). The deducted
total is derived from the rows wherever it is shown.

## 5. Preview / confirm screen

- Summary cards: OK rows (credits + deductions, with the split), Skipped, Errors, **Total credited**, **Total
  deducted** (the last only when there are deductions).
- **"Will be deducted"** panel: row, outlet, field, typed value → rounded deduction.
- **Below-zero call-out** (no silent pass-through): `POST /v1/admin/credits/deduction-preview { outletCodes }` returns
  each deduction outlet's current balance and readiness; the panel lists every outlet whose balance would go below zero
  as "balance will go below zero: <current> → <after>" (after = current + this file's credits − its deductions), and
  every outlet whose wallet is not prepared (confirm will be refused) or not linked to a partner (will be skipped).
- Done screen: "N outlets credited · X pts · M deductions · Y pts deducted", plus "NOT deducted" rows.
- **Stale screen settings** (the switch is cached in the browser for ≤ 60 s): the preview call answers 400 "not turned on"
  when the server's switch is OFF → red call-out, Confirm disabled. If the switch is turned off between preview and
  confirm, the confirm reply carries no `pointsDeducted` and the done screen shows a red "N deduction rows were NOT
  deducted" alert — never silent.
- Confirm is also disabled while the balance check is running and while any outlet's wallet is not prepared.

## 6. Undo (reversal) semantics

Batch reversal is **per row** (maker-checker: the client requests on Payout Status, Gifsy approves). A deduction row
gets the same per-row request, labelled **Undo deduction**:
- **Create** (`POST /batches/:id/reversals`, `awardType POINTS`): the line is recognised as a deduction line by its
  wallet rows (`DEBIT_ADJUSTMENT`, `CREDIT_BATCH`, `kind UPLOAD_DEDUCTION`). Cap = Σ deducted − Σ already given back −
  Σ pending requests (never more than was deducted). Batch row lock, one pending request per line (the existing partial
  unique index), the one-engine marker audit row, the maintenance pause — all as for a credit reversal.
- **Approve** (Gifsy): batch lock → reversal lock → guarded flip → for each deduction row of the line (normally one)
  the SAME wallet that was charged gets the points back as a credit movement through `applyMovement`
  (`CREDIT_REVERSAL` / ledger `REVERSE` — not new earning, so `earnedPoints` / `lifetimeEarned` are untouched; a
  spendable lot with the tenant's normal expiry, like a refund), `referenceType 'CREDIT_REVERSAL'`, `creditReversalId`,
  and `reversedCreditTxId` = the deduction row (so "already given back" is exact per row). The credit repays the debt
  the deduction created first (WP0 credit transition), so undoing a deduction fully restores B and D.
  Passbook: "320 points given back — deduction undone (Target Achievement, 2026-10)".
- Partial undo (approve less than requested) works like a partial reversal. Reject moves nothing.
- Outcome text: "Approved · 320 pts given back to the wallet — deduction undone".
- No credit position is involved, so a deduction line never interacts with the position engine's caps.

## 7. Notifications

Today a credit sends "points credited" (bell + push + the tenant's configured SMS / WhatsApp). A deduction sends the
**free channels only** (bell + push) after commit: "Points deducted — 320 points were deducted from your wallet
(Target Achievement, October 2026). Balance now −220 points." No SMS / WhatsApp: there is no approved template and
adding a notification event is a platform-wide change (open question for the owner). Failure never affects the batch.

## 8. Reports and other consumers (all traced)

| Consumer | Behaviour with deductions |
|---|---|
| Upload report (xlsx) | rows carry the signed amount; Status "OK"; type column "Deduction" |
| Payout Status rows + report | negative rows shown as "Deduction −320", "Undo deduction" instead of "Reverse"; expanded batch shows credited / deducted totals |
| Points Ledger report | balance exact (signed sum); a deduction counts in *burn* like every other negative ADJUST (manual debits, reversal clawbacks) |
| Program Health "Issued", Finance "issued" / breakage | EARN only → stays the **gross** points issued; liability (positive balances) is exact |
| Daily ops digest `batchPoints` | `CreditBatch.totalPoints` = credited total (unchanged meaning) |
| Team "batch confirmed" email | adds `totalPointsDeducted` only when > 0 |
| Wallets in debt (reversal-engine screen) | a below-zero stretch caused by an upload deduction is explained ("Upload deduction · field · period · −320"), never "from imported history" |
| Fund / TDS / 194R | read only payout entries, redemptions and off-platform entries — **no TDS event** from a points deduction (verified: no TDS path reads wallet credits or POINTS rows) |
| Wallet backfill / verify | only touches un-sequenced wallets; a deduction is only ever written on a sequenced wallet |
| Position-engine gates (`assertReceivingWalletsSequenced`, `explainNoPosition`) | filter `CREDIT_POINTS_EARNED` → never mistake a deduction for a credit |

## 9. Edge cases

- Wallet goes below zero → allowed (owner rule), shown in the preview, the outlet can't redeem until it is ≥ 0, debt is
  repaid from future earnings.
- Outlet with a credit in one field and a deduction in another (same file): both apply; credits first.
- Outlet not found / not linked → skipped with the reason, listed "NOT deducted".
- Wallet not sequenced / blocked → whole confirm refused, named, audited.
- Held opening balance not yet posted for a deduction outlet → whole confirm refused (existing rule).
- Retry / double confirm → guarded claim; no double deduction.
- Setting turned OFF while a batch with deductions is pending → (OFF path is unchanged, see §10).
- Setting turned OFF while the client's points-engine "Returns can make points negative (rate rules)" is ON → **refused
  (409, nothing changed)** — turn that points-engine setting off first (2026-12-22). The reverse also holds: the
  points-engine setting can only be turned ON while this switch is ON. Both take the same `CDEDUCT|<client>` lock.
- A credit reversed in a later batch after a deduction: the credit's reversal cap is its own credit position; a later
  deduction does not reduce it (cross-batch, operator judgement — open question).

## 10. OFF path (Deoleo) — unchanged, and the latent gaps found

**As built (2026-11-25):** setting key `creditUploadNegativeDeductions`; `allowDebt` movement flag +
`WalletService.debitUploadDeduction` / `findUploadDeductions` / `undoUploadDeduction` / `uploadDeductionReadiness`;
`POST /v1/admin/credits/deduction-preview`; reversals list tags undo requests `kind: 'DEDUCTION_UNDO'` (create marker
metadata `kind UPLOAD_DEDUCTION_UNDO`); wallets-in-debt lists `UPLOAD_DEDUCTION` sources; the DTO's
`originalAmount ≥ 0` rule moved into `createBatch` (same 400 for every tenant without the switch).

With the setting OFF nothing new runs: the parser errors "Amount cannot be negative", the server makes no extra read.
Found while tracing (pre-existing, every tenant, **not changed** because a fix is platform-wide and needs the owner's
approval): a hand-crafted API batch can (a) carry a negative POINTS row, which confirm silently ignores, and (b) carry a
negative PAYOUT row, which confirm turns into a negative payout entry. The UI never sends either.

## 11. Fix round after 3 audits (owner decisions 2026-11-25) — supersedes §4, §5, §6, §7 and §10 where they differ

**D1 — row guards, EVERY tenant (platform-wide, owner-approved), at create AND confirm** (confirm covers batches saved
before the guard): an OK PAYOUT row ≤ 0 → "Payout amounts can't be negative — use Reverse on Payout Status."; an OK row
of amount 0 → refused; an OK POINTS row < 0 while the switch is OFF → "Deductions are switched off for this client —
remove the negative rows or ask Gifsy" (F3 — never silently ignored). §10's "OFF path unchanged" no longer holds for
hand-made API batches; the upload screen never sent any of these.

**D2 — undo blocked once repaid:** each deduction records `debtCreated` (the part beyond what the wallet held). An undo is
refused at create AND at approve (re-checked under the wallet lock) when what is still owed for it
(`debtCreated − givenBack`) exceeds the wallet's current debt — later points repaid it: "This deduction has already been
repaid by later points — correct it with a manual wallet adjustment." A deduction that created no debt can always be
undone. Known limit: a later, unrelated debt on the same wallet can keep the current debt high enough to allow it.

**F2 — expiry first:** under the wallet lock, the wallet's due lots (expiresAt ≤ now, not yet swept) are expired through
the sweep's own code (EXPIRE rows written) before the deduction.

**L1 — undo expiry:** the deduction records the lots it consumed (`consumedLots`, `consumedLotPoints`,
`earliestLotExpiresAt`); the give-back lot gets the EARLIEST of those expiries (no expiry when a consumed lot never
expires); a deduction that consumed no lot (pure debt) gets the tenant's normal expiry. A give-back whose restored expiry
is already past is expired by the next sweep.

**Owner rule "no silent failure" (every tenant, owner-requested platform-wide UI):** the preview has one "Before you
confirm" section; each present category — SKIPPED (blank / zero / NA rows), ROUNDED, NOT_APPLIED (points rows whose outlet
isn't found / linked), BELOW_ZERO (wallets this file deducts from that end below zero), REPEAT_DEDUCTION (same outlet +
field + period already deducted in another confirmed batch — L4) — needs its own tick before Confirm. Hard blocks (error
rows, a wallet not prepared, deductions switched off, the preview check failed / loading) can't be ticked away. The
confirm body carries `{ acknowledged, skippedRows }`; the server re-derives ROUNDED, NOT_APPLIED, BELOW_ZERO and
REPEAT_DEDUCTION and refuses (400, `missingAcknowledgements`) any not ticked; SKIPPED rows never reach the server, so they
are recorded as reported. Programmatic batches (points engine, `sourceKind` set) have their own preview and are exempt.

*(2026-12-16, period picker on the upload page — all tenants.)* New category **REPEAT_CREDIT**: a credit / payout row
(amount > 0) whose outlet + field + period already has a credit in ANOTHER batch of the client (confirmed, partially
reversed or still pending; manual or engine) — key `${outletCode}|${fieldId}|${priorBatchId}|${prior amount}`; the preview
returns `priorCredits` (request `creditLines`) so the box shows before saving. New **hard block** (no tick): an
invoiceable payout (VISIBILITY field, frozen 194C) for an outlet that already has the month's LIVE SERVICE invoice —
owner decision: block second batches, never re-link to the old invoice (the old re-link left the invoice's amounts
stale). Preview `invoiceConflicts` (request `payoutLines`), createBatch and confirm (under the invoice-month lock) all
refuse (409, `details.invoiceConflicts`); `generateForBatch` refuses too. **Re-payment exception (owner 2026-12-16):**
when every payout entry on that invoice is CANCELLED or REVERSED and, per field re-paid, the new amount equals what the
invoice covered, the batch is allowed and its entries LINK to that invoice (`api/src/invoices/invoice-conflict.ts`,
`REPAYABLE_ENTRY_STATUSES`). FAILED entries still block (reason FAILED): GLM-2 re-banks every FAILED entry in the next
payout file, so a re-upload would pay twice — cancel the failed payout first. A re-check after save sends
`excludeBatchId` (the saved batch is never its own repeat); REPEAT_CREDIT keys are de-duplicated and the confirm compares
ack keys as sets. The preview now
also runs for PAYOUT-only files. The page also checks the file's own month (template title row) against the picked
period (mismatch = hard block; no month = explicit "I confirm this file is for <Month>" tick), and the server caps
manual uploads at 3 months back (`MAX_UPLOAD_MONTHS_BACK`, engine batches exempt).
The confirm writes one `CREDIT_BATCH_CONFIRM` audit row (same transaction): acknowledged, required counts, reported
skipped rows, every row NOT applied with its reason. Payout Status reads it back (`getBatch.notApplied`,
`acknowledged`) and lists "Not applied (N)" + a report sheet.

**Preview endpoint:** `POST /v1/admin/credits/upload-preview { outletCodes, period, lines }` (every tenant; replaces
`deduction-preview`) → `{ deductionsEnabled, outlets[{ outletCode, found, linked, walletId, partnerId, balance,
heldOpeningBalance, ready, reason, code }], priorDeductions[] }`. "current → after" is per WALLET (F5) and includes a
PENDING held opening balance (F6, it posts first at confirm).

**Payout Status (F3):** labels and "Undo deduction" come from the actual wallet deduction rows (`getBatch.deductionLines`
with `givenBack` and `undoBlockedReason`), never from the batch rows — a row skipped at confirm shows "Not deducted".

**Wording:** passbook "320 points deducted — Target Achievement, November 2026 · <narration>" (statement type "Deducted",
the field name not repeated); give-back "… given back — deduction undone (<field>, <Month YYYY>)"; the tenant refusal for
unprepared wallets: "Some outlets' wallets aren't ready for deductions yet — ask Gifsy to prepare them, then upload
again. Outlets: …" (the runbook pointer only in the audit row `gifsyNextStep` / the Gifsy banner); notification: "320
points were deducted from your wallet — <field>, <Month YYYY> (<narration>). Your balance is now −220 points. You can
redeem again once your balance is 0 or more."

**Reports:** the Daily Ops Digest "Points" line adds "points deducted (uploads)" and "given back" when > 0 (L3).
Wallets in debt list a deduction net of partial give-backs; the wallet summary adds `owedFromDeduction` +
`owedDeductionFields` ("balance is below zero because points were deducted (<field>)"), and an undo give-back is never
counted as "from a reversed credit" (F4).

## 12. Fix round 2 (owner decisions + audits, 2026-11-25) — supersedes §11 where they differ

**D2 = STRICT BLOCK** (replaces §11's debt comparison, which let A's undo through after B created new debt and refused B's
after A's undo): "Undo deduction" is refused — at create, at approve under the wallet lock, and on Payout Status — when
ANY points were added to that wallet after the deduction (any positive movement with a higher movement seq, or later in
time on an un-sequenced row), except give-backs of THIS deduction: "Can't undo: points were added to this wallet after
the deduction on <date>. Give the points back with a manual credit instead."

**Give-back expiry (money audit #1):** each deduction records `giveBackSegments` in GIVE-BACK order = the reverse of
consumption: the debt part first (`'NEW'` = the tenant's normal expiry for a new credit), any points whose lot could not
be found (`'NEW'`), then every consumed lot last-consumed-first with ITS OWN expiry (`null` = never expires). An undo
posts one credit movement per segment it covers; a partial undo takes the next segments in that order, so a later undo
continues where the earlier one stopped. `debtCreated` is the wallet's ACTUAL debt change (audit #7).

**Refused confirms are recorded (audit #5):** any refused confirm (missing ticks, row guards, held balance, unprepared
wallet, upload window) writes `auditLog` action REJECT, entityType `CREDIT_BATCH`, metadata
`{ event: 'CREDIT_BATCH_CONFIRM_REFUSED', status, reason, missingAcknowledgements, acknowledged }`. The required ticks
are computed INSIDE the confirm transaction, after the wallet locks.

**Refused-for-missing-ticks flow (UI audit U1):** the 400 says "Before confirming, reload the page and tick: …" and
carries `details.missingAcknowledgements` (the global error envelope now passes an opt-in `details` object through —
no other exception changes). The screen re-runs the preview, shows the missing boxes, and Retry confirm re-sends the
ticks — never "upload again".

**Preview and tick check agree (U2–U5):** current balance = balance − points due to expire first (`dueExpiry`, the same
due lots the deduction expires) + the partner's held opening balance ONLY when it would post first (wallet missing or
empty), counted once per wallet; no-wallet outlets grouped by partner; "possible repeat" is net of give-backs (fully
undone deductions are not repeats).

**One scope switch:** `api/src/credits/upload-ack-scope.ts` — `uploadAckScope()` returns the categories a client must
tick (the preview returns them as `ackCategories`; the screen shows / requires exactly those) and whether OK rows of
amount 0 are refused. `ALL_CLIENTS = true` (owner: every client, Deoleo included).

## 13. Fix round 3 (re-audits, 2026-11-25) — supersedes §12 where they differ

- **D2 strict block, one shared rule** (`WalletService.undoBlockedMap`, used by undo create, approve under the lock and
  Payout Status): "new points" = any positive movement after the deduction by movement seq, EXCLUDING every upload
  deduction give-back on that wallet (`metadata.kind UPLOAD_DEDUCTION_UNDO`, any deduction's). Undoing field A then B,
  or a partial then the rest, is allowed; a real credit still blocks.
- **Refused-confirm audit:** not written for the claim race / "Batch is already …"; an unprepared wallet is audited once
  (REVERSAL_ENGINE_REFUSAL), not twice.
- **Past expiry (no silent):** points an undo returns on a lot whose own expiry already passed are named on the undo
  request reply (`pastExpiryPoints`), Payout Status lines, the pending approval card, the approve outcome and the passbook
  line ("N pts returned already past their expiry and will expire at the next sweep").
- **Ticks bind to items:** the confirm body carries `ackItems` — per category the exact item keys the admin saw
  (ROUNDED `outlet|field|award|amount|typed`, NOT_APPLIED `outlet|field`, BELOW_ZERO `partnerId|after`, REPEAT
  `outlet|field|batch|points`). The server recomputes them inside the transaction and refuses unless they match; the 400
  returns `details.items` (key + text) so the screen shows the rows with each re-shown box; the screen clears a tick when
  its item list changes.
- **Expiry in "after" (U5):** the deduction expires due lots after the file's credits land, so after = balance + held +
  credits − min(due, max(0, balance + held + credits)) − deductions (preview `dueExpiry` is now the raw due total).
- **Saved pending batch + hard block:** the screen says how to resolve it and retry — never "upload again".

## 14. Values on a Not Applicable field (owner 2026-12-21, platform-wide approved — every client)

Before: the parser's "field is Not Applicable (NA) for this outlet type" check ran BEFORE the negative check, so a
negative value on an NA field was silently counted as one more skip, and a positive value on an NA field was a skip
row with no value shown (buried among the blank cells). Now (`platform/src/lib/credits-payouts-parser.ts`, rule 8):

- **Negative value on an NA field → ERROR, whatever the deductions switch:** *"Field "X" is set to Not Applicable (NA)
  for outlet type "T" — a value (here −N) can't be applied; remove it."* With the switch OFF the usual *"Amount cannot
  be negative (got −N)."* is listed too. It is never a deduction. Any error blocks the file, as before.
- **Other non-zero value on an NA field → SKIP carrying the value:** `originalAmount` = the typed number and the reason
  *"Value N NOT applied — Field "X" is set to Not Applicable … or remove the value."* (a non-numeric entry is named the
  same way, quoted). In "Before you confirm" the SKIPPED list puts every value-bearing skip FIRST (so it is visible
  within the panel limit) and adds a line *"N rows have a value on a field that is Not Applicable for the outlet type —
  the value will NOT be applied (listed first)."* The downloaded report shows the value in "Typed Amount".
- Zero / blank on an NA field: the plain skip, unchanged. An unknown outlet: the "not found" error, unchanged.
- NA rows carry `notApplicable: true` (their `awardType` is a placeholder): the downloaded report shows them as Award
  Type "NA (Not Applicable)" / Type "Not applied", never POINTS / Deduction (`platform/src/lib/credits-upload-report.ts`).
  A float-noisy negative is trimmed in the message (−14.499999999999998 → −14.5).
- **Server:** see §15 — the API now re-resolves every OK row's award type itself.

## 15. Dual audit fixes (2026-12-21, platform-wide approved)

- **Server-side award-type enforcement** (`CreditsService.assertAwardTypesMatchConfig`): at `createBatch` (operator
  uploads — no `source`) AND inside the `confirmBatch` transaction (no `sourceKind`), every OK row's award type must equal
  `field.outletTypeAwards[outlet's OutletType.code] ?? 'NA'` from the CURRENT Field Configuration (the same resolution the
  parser mirrors). Refused with a 400 listing every outlet + field (first 10 + "…and N more", `details.awardTypeMismatches`):
  POINTS vs PAYOUT, any row on an NA field (incl. a negative there), a field that no longer exists. At confirm this also
  catches a pending batch whose field settings changed after it was saved (claim rolled back; batch stays waiting). An
  outlet that can't be found is left to the existing OUTLET_NOT_FOUND skip. Points-engine batches are NOT checked (their
  award type comes from the engine rule, not the field's per-type map). Rows that match pass untouched (Deoleo unchanged).
- **Switch re-read inside the confirm transaction** + **audit before-value inside the toggle transaction** — §2.
- **Console:** Gifsy staff see the switch read-only; focus/Escape handling; honest save-failure wording; stale state
  cleared after a failed re-read; ON/OFF confirmation copy (redeem block, undo window, waiting batches) — §2 "How to
  switch it on"; last change also from an older generic-settings audit row.

### 15.1 Re-audit fixes (2026-12-21)

- **No field = refused:** an OK row with an empty / missing `fieldId` is refused by the row check (and the upload-row DTO
  now has `@IsNotEmpty` on `fieldId`).
- **Outlets by `outlet.clientId`:** the row check looks outlets up by the outlet's own tenant tag (not via its partner), not
  soft-deleted. A **PAYOUT** row whose outlet is unknown / deleted / has no partner is refused (a payout entry is created
  for every PAYOUT row — it would be an orphan). A POINTS row whose outlet can't be resolved stays the listed
  OUTLET_NOT_FOUND / not-linked skip (acknowledged before confirm). The refusal is one 400 with `details.code`
  `UPLOAD_ROWS_STALE` + `details.rowProblems`.
- **Toggle vs running confirm:** try-lock + 409 (§2) instead of waiting into Prisma's 5 s transaction timeout.
- **Upload page:** on `UPLOAD_ROWS_STALE` (save or confirm) it says "Field settings changed — reload this page and upload
  again", re-fetches fields + outlets, and — for a saved batch — tells the admin to leave the old batch unconfirmed (it is
  never credited unless confirmed; there is no discard action for a waiting batch).
- **createField** validates the award map exactly like patchField (shared `assertValidAwardMap`).

### 15.2 Follow-up audit fixes (2026-12-21)

- **Partner-less outlets are NOT refused** (corrects 15.1): a PAYOUT row for a pre-KYC outlet with no partner is accepted
  and its payout entry is created at confirm — `createPayoutDownload` holds it (PARTNER_INACTIVE) until KYC links the
  partner, exactly as before this branch. The only outlet refusal left is at CREATE: a PAYOUT row whose outlet code does
  not exist for this tenant at all (`outlet.clientId`, deleted rows count as existing). At CONFIRM an outlet soft-deleted
  after the save is not refused (held at download, as before).
- **Refusal copy split by kind** (server + upload page): field-setting problems → "Field settings changed — reload this
  page and upload again"; outlet problems → "These outlets aren't in the outlet master — remove the rows or add the
  outlets first" (no "download a fresh template"). `details.fieldProblems` / `details.outletProblems`.
- **Discard batch** (`POST /v1/admin/credits/batches/:id/discard` `{ reason }`, permission `credits:upload`): a WAITING
  (PENDING_CONFIRM) manual-upload batch → new terminal status `DISCARDED` with `discardedAt` / `discardedBy` /
  `discardReason` + an audit row (`CREDIT_BATCH_DISCARDED`), via the same guarded `status = PENDING_CONFIRM` flip the
  confirm claim uses (a discard and a confirm can never both win). Points-engine batches are refused. A discarded batch
  can never be confirmed or reversed and is excluded from the repeat-credit check (`priorCredits` / REPEAT_CREDIT), the
  deductions-switch waiting-batch count and the sales-month "credit batches exist" warning; invoice checks read invoices
  (a discarded batch never creates one). Migration `20261221100000_credit_batch_discard` (additive: one enum value + three
  nullable columns). UI: "Discard batch" (reason required, confirmation) on each waiting manual batch in Payout Status
  (status shows "Discarded" + reason) and on the upload page when a saved batch is refused as stale.
- ⚠️ NOT changed (points-engine boundary for this branch): the points-engine "other batches this period" warning
  (`points-compute.service.ts` `priorBatchesThisPeriod` / `priorBatches`) still counts a discarded batch — an
  over-warning only, no money effect. Follow-up for the points-engine owner.
- Toggle 409 wording: "Another change to this setting or a credits confirm is in progress — try again in a minute.
  Nothing was changed."

### 15.3 Discard hardening (2026-12-21)

- **Permission:** discarding needs `credits:confirm_payout` (the same as confirming), not `credits:upload`.
- **No 500 during a long confirm:** the discard transaction takes the batch row with `SELECT … FOR UPDATE NOWAIT`; while a
  confirm of that batch is running (its claim holds the row) the discard answers a clean 409 "A confirm of this batch is
  in progress, or it was confirmed or discarded a moment ago — reload Payout Status and try again. Nothing was changed."
  A confirm that loses the race to a discard answers "Batch is already DISCARDED — this batch was discarded, so nothing
  was credited." (the upload page shows its discarded message).
- **DISCARDED handled everywhere:** the batch list returns `sourceKind` + `discardedAt` / `discardedBy` / `discardReason`
  (no Discard button on engine batches; the expanded batch says "Discarded by X on <date> — <reason>" and shows no "To
  credit / To deduct" line); the per-batch payout status treats only CONFIRMED / PARTIALLY_REVERSED as confirmed (a
  discarded batch: 0 credited points + "This upload was discarded …"); evidence on a discarded batch can't be removed
  (own message); the points-engine "other batches this period" count / list exclude DISCARDED (one-line filters — the
  points-engine branch `feat/engine-negative-rate-points` touches the same file, so merge with care).
- **Rollback note:** once ANY batch has been discarded, rolling the API back to a build without `DISCARDED` is NOT safe
  as is (the old build's Prisma client does not know the value — any query returning a DISCARDED row, e.g. the batch list /
  Payout Status, would error). Roll back = fix
  forward, or first reset the DISCARDED rows (shown SQL, backup, owner OK) before deploying the older build. The
  migration itself is additive (enum value + nullable columns) and needs no down-migration.
