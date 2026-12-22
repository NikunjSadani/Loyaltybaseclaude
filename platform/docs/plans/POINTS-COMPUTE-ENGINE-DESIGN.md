# Points Compute Engine — Phase 0 Design (platform capability)

> **Status:** ✅ in prod. The payment rules in §3e–§3g (KYC gate, strict pay-once, Bajaj client-format payout file)
> are in prod since `c9967185` (~2026-12-03); Bajaj November 2026 was the first month paid from it. The Phase 0 text
> below is the original design.
> **Author aid:** synthesized from three research threads (rules-engine architecture, loyalty/incentive
> domain modeling, and a grounded codebase-fit pass). Read `[[platform-real-model]]` first — this
> *re-introduces a compute layer* the platform deliberately dropped in the P4 de-scaffold, so it is
> built **clean, additive, and opt-in**, NOT by resurrecting the old World-A tier/multiplier engine
> (confirmed dead — see §9).

---

## 1. Goal & framing

Today the platform is **no-compute**: tenants upload raw per-outlet-per-KPI-per-month values (achievements)
+ targets, and SEPARATELY upload pre-computed points as credits. This feature lets the **portal compute the
points** from the raw parameter values + targets via a configurable rule set, then credit the wallet through
the existing rail.

**The engine is a pure, deterministic function**, not a general rules platform:

```
compute(outlet, params, targets, ruleVersion) → { points: wholeInt, trace: Step[] }
```

evaluated over (tens of thousands of outlets) × (KPIs) × (months). That reframing is the key
anti-over-engineering move: bounded typed inputs, a non-negative integer output + a trace, pure and
snapshot-pinned. (Since 2026-12-21 a tenant may opt in to negative RATE points when returns exceed sales — §3h.) Everything downstream (versioning, preview, audit) is easy *only because* compute is pure.

**Non-negotiables baked in from the start:**
- **Additive + opt-in per tenant.** The verbatim credits-upload path stays; a tenant either uploads final
  points (as today) OR turns on the engine. Never both for the same field/period.
- **Money path.** Computed points become real wallet balance → it flows through the existing
  `CreditBatch → confirm → wallet ledger` rail (inherits every money safeguard) and gets a dual audit.
- **Immutable, versioned, explainable.** Editing a rule never silently restates already-paid history.

---

## 2. The model — a hybrid "ordered pipeline of typed nodes"

Both the architecture and domain research independently landed here. A rule is an **ordered pipeline of
typed nodes**; each node reads the running context (+ points so far) and returns a points delta + a trace
step. **L1–L4 are not four engines — they are which node types a rule happens to use:**

| Node type | Tier | What it does |
|---|---|---|
| `rate` | **L1** | `points += measure × rate` (the ~90% case; first-class so simple rules never see a formula box) |
| `slab` | **L2** | explicit ordered bands; `basis: absolute \| pct_of_target`; `apply: marginal \| whole` |
| `gate` | **L3** | pay nothing (or skip) unless a predicate holds (e.g. achievement ≥ 80%) |
| `segmentFilter` | **L3** | restrict to a program / category / outlet-type segment |
| `milestone` | **L3** | flat lump on crossing a discrete threshold |
| `floor` / `cap` | **L3** | clamp min / max (always applied last, floor→cap) |
| `formula` | **L4** | cross-parameter arithmetic — the **only** node that uses the expression evaluator (§5) |

Declarative nodes (L1–L3) stay as **structured, validatable data** — diffable, business-readable, each row a
test case. Only genuine multi-KPI arithmetic drops to a sandboxed formula. (Decision tables are great for
slabs but can't do L4; JSONLogic/json-rules-engine either coerce money wrong or don't output numbers; a pure
formula engine is the wrong *default*. Hence the hybrid.)

---

## 3. The versioned rule object (concrete schema)

```jsonc
{
  "ruleId": "rule_cases_q3",          // stable identity across versions
  "tenantId": "deoleo",
  "version": 7,                        // monotonic; a published version is NEVER mutated
  "status": "published",              // draft | published | archived
  "effectiveFrom": "2026-07-01",      // BUSINESS-time validity (not edit-time)
  "effectiveTo":   "2026-09-30",
  "attachsTo": { "scope": "program_kpi", "program": "GOLD", "kpiCode": "CASES_SOLD" }, // see §6
  "evaluationBasis": "PERIOD_AGGREGATE", // PERIOD_AGGREGATE (today's model) | PER_TRANSACTION (deferred)
  "output": { "awardType": "POINTS", "fieldId": "cf_scheme_q3" }, // the CreditField bucket to credit
  "rounding": { "mode": "half_up", "scale": 0 },   // declared, single, at the end
  "inputs": [                         // the ONLY variables the pipeline may read (by KpiDef.code)
    { "ref": "value",  "kpiCode": "CASES_SOLD", "type": "number", "nullAs": "reject" },
    { "ref": "target", "source": "target:CASES_SOLD", "type": "number", "nullAs": "skipRule" },
    { "ref": "newOutlets", "kpiCode": "NEW_OUTLETS", "type": "number", "nullAs": "zero" }
  ],
  "pipeline": [
    { "type": "gate", "id": "n1", "when": { "op": "gte", "left": {"var":"value"}, "right": {"var":"target"} }, "onFail": "zero" },
    { "type": "slab", "id": "n2", "basis": "pct_of_target", "measure": {"var":"value"},
      "apply": "marginal",            // MARGINAL (tax-bracket) | WHOLE (re-rate everything) — explicit, never defaulted
      "bands": [                       // half-open [from,to); last to=null = ∞; validated gap/overlap-free
        { "from": 0,   "to": 80,  "rate": 0 },
        { "from": 80,  "to": 100, "rate": 2 },
        { "from": 100, "to": null,"rate": 3 }
      ] },
    { "type": "milestone", "id": "n3", "when": { "op": "gte", "left": {"var":"value"}, "right": {"var":"target"} }, "flat": 1000 },
    { "type": "floor", "id": "n4", "min": 0 },
    { "type": "cap",   "id": "n5", "max": 50000 }
  ]
}
```

**Explicit flags that prevent the classic silent-wrongness bugs** (every one called out by the domain research):
- `apply: marginal | whole` on every slab — *the single highest-leverage correctness switch* (same 600 cases
  can pay 1,500 vs 2,400 pts). Never defaulted; the authoring UI shows a side-by-side worked example.
- `basis: absolute | pct_of_target` — does the slab band on raw volume or on achievement %?
- `nullAs: reject | zero | skipRule` **per input** — a blank cell is an *omitted key, not 0* (the codebase
  stores it that way); missing data must not silently become money. Default `reject` (surface for review).
- `evaluationBasis` — today's data is monthly `PERIOD_AGGREGATE`; `PER_TRANSACTION` (bill-to-bill) is a
  deferred axis (no per-invoice store exists yet).
- band boundaries carry explicit inclusivity; `rounding` is single + final; floor→cap order is structural.

### 3a. Visibility (POSM) inputs — `visibility:*` (owner decision 2026-11-25, shared engine, owner-approved)

A rule can read the outlet's **visibility result for the compute month** — to gate a payout on approved
visibility (Bajaj SAMT) or to pay a visibility payout (Bajaj Unnati). Four NUMBER input sources:

| Source | Builder label | Value |
|---|---|---|
| `visibility:approved` | Visibility approved this month (1/0) | 1 if ≥ 1 window of the month is approved, else 0 |
| `visibility:approvedWindows` | Approved visibility windows this month | how many windows of the month are approved |
| `visibility:windows` | Visibility windows in the month | in-scope outlet: the windows of the month it was in scope for (≤ the frequency's 1–4; 1 for AMOUNT_UPLOAD with a record). OUT-of-scope outlet: the MONTH's window count (1 for AMOUNT_UPLOAD) — never 0, so `approvedWindows >= windows` can never pay it; `inScope = 0` tells it apart. The builder + simulator warn (non-blocking, `ruleWarnings`) when a rule compares approvedWindows with windows without reading inScope |
| `visibility:inScope` | Outlet in the visibility programme (1/0) | 1 when visibility applies to the outlet this month, else 0 — tells "not applicable" (e.g. a wholesaler) from "not approved" |

`validateRule` rejects any other `visibility:<key>` and a non-`number` visibility input. Code:
`api/src/points-engine/points-engine-visibility.loader.ts` (loader + the approval rule), `resolveRaw` in
`points-engine.helper.ts` (binding), `PointsComputeService` (wiring + the pending gate).

**"Approved" (fix round 2026-11-25).** PHOTO_APPROVAL: a window counts when the capture's FINAL status is `APPROVED`
and EITHER (a) the outlet is in that window's dated universe (`visibilityWindowUniverseWhere` — the Visibility
report's per-window rule: a closed window = outlets live + KYC-approved during it, an open one = today's in-scope),
OR (b) the outlet passes EVERY rule of `visibilityUniverseBase` TODAY except the dates — not removed / deactivated,
KYC-approved (`isActive`), not PARKED / NOT_INTERESTED, type + programme in scope (`visibilityOutOfScopeReason` = null).
An approved capture is proof of the visit, so ONLY the created / KYC-approval DATES are relaxed (an outlet loaded
late). (b) is a deliberate difference from the report (which drops such captures as "not counted"); every such capture
is reported (`preview.visibility.countedOutsideDatedScope` + the row note). An approved capture failing any other rule
is excluded with its reason (`excluded.notInProgramme` / `excluded.notLive`). Decided:
- **Per-photo review** rolls up server-side (all required photos approved → `APPROVED`), so a half-reviewed capture is not approved.
- **Imported old-app captures** are stored `APPROVED` (the old app kept only approved visits) → they **count**. A closed
  window with no capture that was (partly) on the old app carries the report's marker in the row note
  ("P1: No approved record — part of this window was on the old app" / "Not tracked for imported months"), not a plain 0.
- `SUBMITTED` (waiting for review), `CHANGES_REQUESTED`, `REJECTED` — open **or** closed window — **do not count**.
- **NOT counted, always reported** (`preview.visibility.excluded` + the outlet's row note / `row.visibility.excludedApprovals`):
  an APPROVED capture of an outlet whose type / programme is NOT in the programme (`notInProgramme`); of an outlet
  removed / deactivated / not KYC-approved / parked / not interested today (`notLive`); an APPROVED capture under an
  OLDER frequency's window key (e.g. `-P2` after a move to once a month — its day range is unknown; `olderFrequency`).
- **Every preview figure covers only the run** — the run's program / KPI filter, never deleted outlets (they are not in
  a run): counts, the pending set, counted-late and excluded approvals.
- Read AS OF the compute: an approval landing later changes the next run (the POINTS commit TOCTOU key catches it).

**Pending reviews / open windows — never silent (money gate).** Per outlet the loader counts windows still WAITING FOR
REVIEW and in-scope windows STILL OPEN without an approval (AMOUNT_UPLOAD: a `PENDING` / `UNDER_REVIEW` record = waiting).
Those outlets read "not approved" for those windows NOW. The preview shows `outletsWaitingReview`, `outletsOpenWindow`,
`openWindowsInMonth`, `outletsPending`, the pending outlet codes (`waitingOutletCodes` / `openOutletCodes`, sorted,
capped at 200 each — counts complete) and `pendingKey` = sha256 of the EXACT pending outlet sets. While
`outletsPending > 0` the **credit-upload export, the payout report and direct credit are REFUSED (409)** unless the
request carries `acceptVisibilityPendingKey = pendingKey` (the admin ticks "I accept N outlets will read visibility =
not approved…" on the compute screen, which lists the outlets); the server recomputes and refuses a different outlet
set (re-accept). Enforced in `PointsComputeService.assertVisibilityPendingAccepted` (commit) and the export kinds at
file build. The money files also take `expectedKey` like direct credit — the credit file is checked against
`sourceKey`, the payout report against `payoutKey` (a hash of the OK PAYOUT rows) — a run that changed since review is
refused. Refusals are `ExportRefusedException` (409); a background build that hits one is FAILED with THAT message on
the Downloads page (opt-in — every other failure keeps the generic message). No synchronous pre-check before queueing:
it would run the whole-tenant compute on the API a second time (the reason these kinds always build in the worker) —
the screen blocks the buttons first, and the build refuses with the plain message. Each accepted action writes ONE
`AuditLog` row (`action APPROVE`, `entityType POINTS_ENGINE_VISIBILITY_PENDING_ACCEPTED`; entityId = the batch id for
commit — an idempotent repeat writes no second row and a repeat after a failed write fills it in; = the ExportRequest
id for a file, also in `metadata.exportRequestId`); metadata = counts, capped outlet codes, pendingKey, route, filter,
sourceKey, payoutKey. A failed audit write after the batch / file exists is logged, never a 500. The review report is
not gated (it is the review).

**AMOUNT_UPLOAD** tenants: the month's uploaded `OutletVisibilityRecord`; `APPROVED` → 1 of 1; `PENDING` /
`UNDER_REVIEW` → 0 (pending); no record → 0, windows 1, inScope 0 ("no visibility status uploaded"). Capture mode + master
switch come from `TenantService` (switch read uncached).

**Missing vs zero.** An outlet **outside the visibility scope** reads `inScope = 0`, `approved = 0`,
`approvedWindows = 0` and `windows` = the MONTH's window count (1 for AMOUNT_UPLOAD) — never windows 0 — and its row
says "not in visibility scope (…)" (`row.visibility.scope = NOT_IN_SCOPE`; `NO_RECORD` for AMOUNT_UPLOAD). When the **tenant has
no usable visibility** (switched off — this also hides past approvals, owner-confirmed — or no outlet types in the
programme) the values are **absent** → the input's own `nullAs` applies (`reject` → SKIP), the SKIP reason names why,
and the preview shows an amber "no visibility result" banner.

**Cost / isolation.** Loaded lazily, ONCE per compute, only when a resolved rule declares a `visibility:*` input —
a run whose rules never read visibility (Deoleo; every existing rule) issues **no** visibility query and is
unchanged. PHOTO_APPROVAL = the month's captures (1) + one dated-universe outlet query per window (≤ 4) + the old-app
go-live lookups (2, one cached) — all tenant-scoped, in parallel; AMOUNT_UPLOAD = 1. Keyed by outletCode — no N+1.

**Output.** Each row of such a rule carries `row.visibility` {approvedWindows, approved, windows, inScope, scope,
waitingWindows, openWindows, excludedApprovals, note} and its explanation starts with the note (a formula trace does
not echo its inputs); `preview.visibility` summarises the run. The simulator takes test values (`context.visibility`),
rejects impossible ones (non-negative whole numbers; approved / inScope ∈ {0,1}; windows ≤ 4; approvedWindows ≤
windows; approved = 1 exactly when approvedWindows ≥ 1; inScope 0 ⇒ nothing approved — windows > 0 is allowed, the
real out-of-scope shape) and returns `visibilityUsed`.

**Metro.** `Outlet.metro` is FREE TEXT read through `segment:metro`. Bajaj data uses **`Metro`** / **`Non Metro`**
(RESUME 2026-11-16: Metro 1,657 / Non Metro 4,834). Declare the metro input as an enum with `values: ['Metro','Non Metro']`
and `nullAs: 'reject'` so a blank or other spelling (e.g. "Non-Metro") is SURFACED, not paid at the wrong rate.
Unnati worked example (PAYOUT, formula `set`): inputs `TOTAL` (kpi TOTAL, `zero`), `visApproved`
(`visibility:approved`, `reject`), `metro` (enum as above) →
`if(visApproved == 1 && TOTAL >= 4000, if(metro == 'Metro', 500, 250), 0)`. SAMT gate:
`{ gate, when: visApproved eq 1, onFail: zero }` before the accrual nodes.

### 3b. Quarterly rules — `evaluationBasis: 'QUARTER'` (owner-approved 2026-11-25, shared engine, OPT-IN)

A rule with `evaluationBasis: 'QUARTER'` is computed ONLY in a **quarter run** (`period: 'YYYY-Qn'`, YYYY = FY start
year: Q1 Apr–Jun · Q2 Jul–Sep · Q3 Oct–Dec · Q4 Jan–Mar of the next calendar year; `2026-Q3` = Oct–Dec 2026). A monthly
run (`YYYY-MM`) never resolves a quarterly rule and a quarter run never resolves a monthly one (filtered in
`getActiveForAttachment` + the active-KPI list; publish clashes only within the same kind). Monthly rules evaluate
byte-identically (snapshot `points-engine.monthly-snapshot.spec.ts`, recorded against the pre-change evaluator).
No schema change (`evaluationBasis` is an existing string column). Code: `points-engine.quarter.ts` (FY helpers),
`resolveQuarterRaw` / `bindInputs` in `points-engine.helper.ts`, `PointsComputeService` (quarter load).

- **Inputs.** `RuleInput.month: 1 | 2 | 3` reads that month of the quarter (any `kpiCode` / `achievement:` / `target:` /
  `pct:` source). No `month` = the **quarter total** (sum of the 3 months; `pct:` = Σ ach ÷ Σ tgt × 100), ABSENT if any
  month is blank — never a partial sum. `segment:` as always. `visibility:` is refused on a quarterly rule (monthly data).
- **Missing data names the month.** A `reject` input → SKIP "Missing data: Nov 2026: no TOTAL target (tot_tgt_m2)";
  `skipRule` → "Nov 2026: no TOTAL target".
- **Gate reasons.** `failReason` may use `{m1} {m2} {m3}` (→ "Oct 2026"…) and `{quarter}` (→ "Oct–Dec 2026"). In a
  quarterly rule EVERY failing hard gate is reported (joined by "; "), so every month that broke a condition is named.
- **Rounding** stays single and final (a per-month cap inside the formula is NOT rounded per month).
- **Output.** `output.narration` (quarterly only, ≤ 100 chars) + the quarter → each row's `narration`
  ("Consistency bonus Oct–Dec 2026"; default "Quarterly points …"), carried into the credit-upload file's narration cell
  and the direct-credit batch rows. `preview.quarter` = {key, label, fyLabel, months, monthLabels, creditPeriod}.
- **Credits are month-keyed** (batch code, upload window, TDS FY parse YYYY-MM): a quarter's direct-credit batch is filed
  under the quarter's LAST month (`creditPeriod`); its `sourceKey` hashes `YYYY-Qn`, so it never dedups against / collides
  with that month's monthly run. The credit-upload file's title says "… — upload under Dec 2026".
- **D-1 guard.** Every month of the quarter must be CLOSED in Sales Import (409 names the open month); an export is
  recorded on each month. Independently of Sales Import, a quarter's export / credit is refused while any of its months
  has not ENDED (`preview.quarter.openMonths`, red banner; the picker defaults to the latest fully-ended quarter).
- **Quarter credits count for all three months.** A quarter batch's `sourceKind` is `POINTS_ENGINE_QUARTER:<YYYY-Qn>`;
  `downstreamArtifacts` lists it on EVERY month of the quarter (`downstream.quarterCreditBatches`), so reopening Oct,
  Nov or Dec warns "QUARTERLY credit batch CB-… (Oct–Dec 2026) …" and needs the acknowledgement.
- **Versions never change kind** (audit fix): createDraft / updateDraft / publish refuse a version whose monthly ↔
  quarterly kind differs from the rule's other versions ("Create a new rule for a quarterly bonus"); the builder locks
  the switch on v2+. Switching a draft's period never strips settings — `draftIssues` blocks save instead.
- **Version selection (OWNER DECISION 2026-11-26).** A published quarterly version pays a quarter ONLY if it covers the
  WHOLE quarter: `effectiveFrom ≤` the quarter's first day AND `effectiveTo` open or `≥` its last day. A version starting
  (or ending) mid-quarter does NOT pay that quarter — the row is NO_RULE with the exact reason ("Rule … starts 15 Nov 2026,
  after the quarter began 1 Oct 2026 — back-date its effective-from to 1 Oct 2026 to cover this quarter"); back-dating is
  allowed. Two versions that BOTH cover the whole quarter (same specificity) → ERROR row naming them
  (`getQuarterRuleForAttachment`). An empty quarter run says why (`preview.emptyReason`). Builder: a new quarterly rule /
  a new quarterly version defaults to the current quarter's first day.
- **Prior batches** on commit are named + classified (`priorBatches`: quarterly / monthly engine / upload);
  `likelyDuplicate` = same kind (same quarter) crediting a same credit field — shown in red.
- **Reasons.** A later skip gate keeps every earlier failing month in the reason; a segment filter on a quarterly rule
  may carry its own `failReason` ("Not a wholesaler outlet"), else plain words are generated.

### 3c. Imported-months guard — "points engine first live month" (audit fix 2026-11-26; monthly AND quarterly runs)

`pointsEngine.firstLiveMonth` (YYYY-MM, Gifsy-set on the Points Engine settings page; **null = no guard**, the default
for every tenant). A run covering a month BEFORE it (data imported from the old system) shows a red banner
(`preview.importedMonths` {firstLiveMonth, months, monthLabels, confirmKey}); the credit-upload file, the payout report
and direct credit are REFUSED (409) unless a **GIFSY_ADMIN** sends `confirmImportedMonthsKey = confirmKey` (a hash of
tenant + period + months + rule versions — a changed run must be re-confirmed). The confirmation ticks "I confirm
<months> were imported from the old system and have not been paid on the portal / old system for <rules>" (the tick is
disabled for non-Gifsy-admins, with an explanation). Audit is append-only, two rows on
`POINTS_ENGINE_IMPORTED_MONTHS_CONFIRMED`: `stage: CONFIRMED` ("release pending") written BEFORE the batch / file
(a failed write refuses the action), then `stage: RELEASED` (batch id/code, or export request + row count) or
`NOT_RELEASED` (`REJECT`, with the error) — the log never claims a release that did not happen. The money gate reads the
month UNCACHED. The settings page sends `firstLiveMonth` ONLY when the admin changed it there; omitted → the server keeps
the stored value (a stale page never overwrites it). (Owner has not decided how Oct 2026 BSC cases are handled — this allows a deliberate,
recorded override, never a silent pass.)

**Monthly runs unchanged** — `points-compute.monthly-snapshot.spec.ts` replays, against the pre-quarter service, every
query of a monthly preview + direct credit, the batch period, the createBatch call and the prior-batch count (the only
intentional difference — the active-rule lookup also selects `evaluationBasis` — is asserted separately). Proven
2026-11-26: both monthly snapshot specs + their `.snap` files replayed with `--ci` (no writes) in a scratch worktree of
`b4ef3c24` (the pre-quarter code) — 5/5 snapshots pass — and on this branch.
- **Builder / compute UI.** Rule period Monthly / Quarterly; per-input "Which month of the quarter"; a narration field;
  the simulator takes 3 months per KPI; the compute screen offers a quarter run with a quarter banner.

**Bajaj BSC consistency bonus (worked example).** Wholesalers; per month m (1–3) inputs `tot_ach_m{m}`
(`achievement:TOTAL`, month m, reject), `tot_tgt_m{m}` (`target:TOTAL`, month m, reject), `cases_m{m}`
(`achievement:BSC_CASES`, month m, reject) + `cases_q` (`achievement:BSC_CASES`, quarter total, reject). Pipeline:
segmentFilter outletType ∈ {wholesaler code} (onFail zero, failReason "Not a wholesaler outlet"); per month gate `tot_tgt_m{m} > 0` failAs zero "{m{m}}: TOTAL
target is 0" and gate `tot_ach_m{m} ≥ tot_tgt_m{m}` failAs zero "{m{m}}: TOTAL below target"; gate `cases_q > 0` failAs
zero "No BSC cases in {quarter}"; formula add
`5 * (cases_m1 * min(1, 1.2 * tot_tgt_m1 / tot_ach_m1) + cases_m2 * min(1, 1.2 * tot_tgt_m2 / tot_ach_m2) + cases_m3 * min(1, 1.2 * tot_tgt_m3 / tot_ach_m3))`
(120% cap applied PER MONTH, owner 2026-11-25); rounding half_up scale 0; narration "Consistency bonus".

### 3d. Rule names, Rename, Duplicate, enum conditions, version gaps (owner-approved 2026-11-26, PLATFORM-WIDE)

**Rule name (display-only).** `points_rules.name` — nullable TEXT (migration `20261126140000_points_rule_name`, additive,
`ADD COLUMN IF NOT EXISTS`, `lock_timeout 5s`, no backfill → existing rules show "Unnamed rule" + ruleId). Trimmed,
internal whitespace collapsed, non-blank when provided, ≤120 chars (`normalizeRuleName`). Duplicates allowed (the UI
warns). The name is **never** read by the evaluator and is **not** part of `ruleId`/`version`, `ruleVersionsUsed`,
`sourceKey` / `payoutKey` / `importedConfirmKey` or any credit idempotency key — a named vs unnamed vs renamed rule
computes byte-identical rows (proved in `points-rule-name.spec.ts`). Preview rows carry `ruleName` **only when named**
(unnamed rows unchanged) + `preview.ruleNames` (ruleId → name); the preview and payout reports have a `Rule Name`
column before `Rule ID`.

**One name per logical rule.** Every name write goes through `applyName`: it sets the name on **every version** of
`(clientId, ruleId)` with a raw `UPDATE` (so `updatedAt` — the list's "Updated" = config last changed — is never
bumped) and writes an `AuditLog` row `entityType POINTS_RULE_RENAME` (`entityId` = ruleId; `oldValues.names` = each
version's previous name; `newValues.name`; `metadata.via` = `rename` | `draft_save` | `new_version`). A no-op writes
nothing. Paths: `PATCH /v1/admin/points-rules/:id/name { name: string | null }` (any status incl. PUBLISHED — no new
version; `null` = "Remove name"; GIFSY_ADMIN + CLIENT_ADMIN with `points_rules:write`, tenant-scoped); a draft save
with a CHANGED name; a new version created with a different name (same transaction). A new version otherwise starts
with the rule's current name. The builder sends `name` **only when the author changed it**, so a stale tab cannot
overwrite a rename made elsewhere. UI: required for a NEW rule (soft — Save draft blocked with a clear issue),
optional for existing; Rename / Remove name on the list and detail.

**Rules list / detail.** Title = name (fallback "Unnamed rule" + ruleId; ruleId small for Gifsy admins). OUTPUT FIELD
= the credit field NAME (`<id> (field not found)` / `<name> (inactive)` in red). Columns Program · Sub-programme · KPI ·
Status (blank program / sub-programme = "All (blank)", sorts first in either direction); sub-programme filter = a
dropdown of actual values + "All (blank)". Detail header shows Program · Sub-programme · KPI.

**Duplicate rule.** List + detail → `/admin/points-engine/rules/new?from=<row id>`: a NEW draft (new ruleId on save)
pre-filled from the source (attachment, basis, effective dates, inputs, pipeline with fresh step ids, output,
rounding, name "<name> (copy)"). Original untouched; nothing saved until Save draft.

**Enum (text) conditions.** In a Gate / Milestone condition whose other side is an enum input, the Value control is a
dropdown of that input's allowed values and the ops offered are = / ≠. Nothing is auto-corrected: a stored ordering op,
number or out-of-list value is kept and flagged ("value not in the allowed list") under the condition until the author
fixes it (Input → Value starts empty, "pick a value"). The backend already accepted string literals (exact match);
validation was NOT tightened (that would turn published rules into compute ERROR rows).

**Version hand-over (owner-approved 2026-12-10, PLATFORM-WIDE — replaces the 2026-11-26 VERSION_GAP confirm).**
Before: publishing ARCHIVED every overlapping published version, and archived versions never resolve, so a version
starting later (e.g. v3 from 1 Dec over v2 from 1 Nov) left November with NO rule for any recompute. Now a rule may have
SEVERAL published versions whose windows never overlap; compute resolves by date (monthly = the version in force on the
month's 1st; quarterly = the version covering the whole quarter). `publish()` → pure `planSupersede()`
(`api/src/points-engine/points-engine.service.ts`), applied to each overlapping published version of the same ruleId:

| New version vs prior published version | Result |
|---|---|
| no overlap (e.g. prior already ended before the new start) | prior untouched |
| starts AFTER the prior's start (e.g. new [1 Dec, open) over prior [1 Nov, open)) | prior **closed** to new start − 1 (30 Nov) and **stays published** — it still pays its own window |
| starts ON/BEFORE the prior's start, and covers the prior's end | prior **archived** (fully replaced — re-runs of its months use the new version) |
| has an end date and the prior ran past it (e.g. [1 Dec, 31 Dec] over [1 Nov, open), or [1 Oct, 15 Dec] over [1 Dec, open)) | **refused** (400) — the days after the new end would have no rule; leave "Effective to" blank or set it to the prior's end or later |
| MONTHLY, starts mid-month while closing a prior | **refused** — runs resolve on the 1st, so the prior would still pay that month; start on a 1st |
| QUARTERLY, starts mid-quarter while closing a prior | **refused** — the split quarter would be paid by neither; start on 1 Jan/Apr/Jul/Oct |

Refusals list every reason and write nothing. Two published versions of one ruleId therefore never overlap, and publishing
never opens a gap that was covered before. The legacy `{ confirmGap }` body is accepted and ignored (old tabs). Quarterly:
a closed prior ends the day before a quarter start, so exactly one version covers each quarter (no double pay / skip);
`notCoveringReason` / the empty-quarter reason name a version that ENDED before the quarter as history, not a fix.
Cross-rule clash (another ruleId, same attachment) still uses the (now closed) windows and names `ruleId vN (window)`.
**Archive** of a later version does NOT reopen the earlier one (never silently re-extend an old rule); the builder's
confirm says the archived version's dates will have NO rule ("No rule" in compute, incl. re-runs of paid months) and
that vN stays ending <date>; fix = publish a new version covering those dates.
**Builder:** the "Heads up" box previews the hand-over / refusals before publishing; a "Versions of this rule" panel
lists each version as "v2 · 1 Nov 2026 – 30 Nov 2026" / "v3 · from 1 Dec 2026"; an ended version says "Ended —
superseded by vN from …"; "Edit as new version" is offered only on the LATEST published version and defaults
effective-from to the next month's 1st (next quarter start for quarterly; never before the source's start, never today);
the rules list shows each row's window in words + Active / Scheduled / Ended; Duplicate clears an already-passed end
date. The client payout file's "rules in force" line shows a closed version's whole window.

### 3e. KYC gate — only KYC-approved outlets are paid (owner decision 2026-12-02, PLATFORM-WIDE, always on)

The engine gives points / payouts ONLY to outlets whose owner is payable — the canonical `isPartnerPayable`
(`api/src/kyc/kyc-eligibility.ts`): the partner's CURRENT KYC (latest submission; createdAt → updatedAt → id desc) is
`APPROVED`, and the partner account is active and not deleted. No partner linked = no KYC. `Outlet.isActive` is NOT used.
Scope: the compute engine only (preview → credit-upload export / payout report / direct credit / payout tracker) —
credits upload, manual adjustments and visibility payouts are untouched.

- The outlet universe is unchanged (every outlet is computed and shown). Payability is loaded in ONE tenant-scoped
  `kycSubmission` query (`points-compute-kyc.ts`) and applied AFTER the credit-field reconcile, BEFORE totals / keys.
- Every OK row of a non-payable outlet that would have paid a NON-ZERO award → `SKIP`, `skipKind: 'KYC_NOT_APPROVED'`,
  reason `<why> — not paid for <period>; the rule would have paid <1,23,456 pts | ₹1,23,456.5>` where `<why>` is
  `KYC not approved (<status in plain words>)` / `Outlet owner account inactive` / `… removed` /
  `Outlet owner belongs to another client`; `withheldAmount` carries the amount. points / payoutRupees / explanation are
  cleared; awardType, fieldId, fieldName and the rule identity are KEPT (the row stays in its points / payout report).
  An OK row that paid 0 withholds nothing: it stays OK with its reason prefixed by the KYC reason and is NOT counted.
- ERROR / NO_RULE / rule-SKIP rows of a non-payable outlet are NOT relabelled — their own diagnostic stays visible.
- Totals, `sourceKey`, `payoutKey`, the credit-upload file and direct credit read OK rows only → they exclude it.
- Non-payable outlets are left out of the visibility-PENDING set / `pendingKey` (they can never be paid this run, so
  their pending visibility never forces an acceptance or a 409).
- `preview.kycExcluded` (present only when something was withheld): outlets / rows / codes (capped 50) / byReason /
  withheld points + ₹ — an amber banner near the top of the preview ("N outlets not paid for <period> — KYC not
  approved or owner account inactive … re-running this period later will not pay them"); both report Summary sheets add
  "Outlets Not Paid — KYC Not Approved or Owner Account Inactive" + "Points Not Paid (KYC)" / "Payout Not Paid (₹, KYC)".
- **Held-back outlets are LOST for that period** (owner decision 2026-12-02) — enforced by §3f (strict: one payment per
  period, unfiltered runs only).
- Payout tracker: its own KYC gate also excludes APPROVED outlets whose owner is inactive / removed / belongs to another
  client (same set as the engine; KYC query tenant-scoped), ops note in plain words ("N outlet(s) not payable (KYC /
  owner account) — left off the report: no KYC submitted 2, owner account inactive 1"); an engine KYC row for an outlet
  the tracker let in (KYC changed between the two reads) holds that outlet back, loudly.

### 3f. Pay a period ONCE — STRICT (owner decisions 2026-12-02, PLATFORM-WIDE) — `points-compute-releases.ts`

One payment per period. The engine has three money paths — **in-portal credit** (a CreditBatch) and the
**credit-upload file** (both POINTS), and the **payout report** (PAYOUT, paid outside the engine). Each is a RELEASE.

- **Unfiltered runs only.** A release is allowed only from a run with NO programme / KPI filter (there is no
  sub-programme filter on the compute). A filtered run can be previewed and its review report downloaded; the money
  buttons are disabled with "To pay a period, run it for all programmes and KPIs at once — a period is paid only once."
  The server refuses with a 400 carrying the same text (preview-time routes before queuing, the export kinds when built,
  commit before computing).
- **Locked after the first release.** Once a LIVE release of an award class exists for the period (POINTS: a credit
  file or an in-portal batch; PAYOUT: a payout report), any other release of that class is refused (409) — no
  remainder / top-up / corrected run. The message names the earlier release, its date and who ("Gifsy team" for Gifsy
  staff when a client admin reads it) and what to do. Exempt: the IDENTICAL release (same path + same run key — a
  re-download, an idempotent re-commit). The other class is independent (a payout report never locks the points file).
- **Recorded** (AuditLog `POINTS_ENGINE_RELEASE`, entityId `<clientId>:<run period>`) with the (outlet × field) pairs it
  PAID and those it WITHHELD for KYC; engine batches made before the ledger are read from CreditBatch.
- **Zero-pay releases are neither refused nor recorded.** A file / report that pays nobody (e.g. every payout row held
  back for KYC) is only for reading reasons: nothing is paid, so nothing is locked and nothing is "lost" — if the period
  is later paid for the first time, those outlets are judged then.
- **Void (Gifsy admin, the only way to correct a released file/report).** `POST /v1/admin/points-compute/releases/:id/void`,
  reason 10–500 characters, audited (`POINTS_ENGINE_RELEASE_VOID`), run inside the release lock. REFUSED while any credit
  batch of the credit month (any source; pending, confirmed or partly reversed) still holds one of its paid pairs not
  reversed in full: "This file looks uploaded — batch CB-… contains N of its outlets (…); reverse that batch instead of
  voiding." The void form warns: "Only void if this file/report was NOT used to pay anyone. If it was, voiding allows a
  double payment." A void frees the period AND the release's withheld pairs (void = nothing was released).
- **In-portal batches** are never voided: they stop locking only when reversed IN FULL — every paid pair covered by
  approved reversals NET of any shortfall settled off-platform (`approvedPaise − shortfallPaise`). A PENDING_CONFIRM
  batch keeps the period locked (confirming it pays) — there is no discard for it today.
- **Concurrency.** Check + record + void run under the per-(tenant, credit month) advisory lock `createBatch` takes
  (commit: inside createBatch via `source.guard` / `source.onCreated`; export kinds / void: their own transaction).
- **Record vs file.** A file's release is recorded BEFORE the file is written (holding the lock + a transaction through
  a minutes-long streamed build is not feasible). If the build then FAILS, the kind voids that record automatically
  ("The file build failed — no file was produced"); a re-download of the same run (same key) is always allowed.
- **Page.** The preview response carries `releases` (the period's releases + the exact refusal per path); the panel is
  refreshed (`POST /v1/admin/points-compute/releases/status`, no recompute) after every download, commit and void. The
  payout-report area says: "Downloading the payout report records it as this period's payment. Send it for approval only
  when the data is final; to correct it later a Gifsy admin must void it."

### 3f-bis. Fix round 3 (2026-12-02) — PENDING releases, void hardening

- **PENDING until READY (audit H3).** A file release made by a background build is recorded `pending` with its
  `exportRequestId`; it already locks the period, and becomes LIVE when the Downloads worker marks the file READY (kind
  `onReady` → `POINTS_ENGINE_RELEASE_READY`, entityId = the export request). Read state when not confirmed: request
  READY / EXPIRED → LIVE; FAILED → FAILED (never locks); QUEUED / RUNNING with no heartbeat for 30 min → FAILED; request
  row gone → LIVE (conservative, voidable). The kind also auto-voids its record when writing the file fails, and
  `writeWorkbook` rejects on a destination error.
- **Void (audit M3 / M4).** Also refused when a batch of the credit month OR its neighbours (−1 / +1) pays any of the
  release's outlets on ANY field. A void withdraws the prepared file (READY → expires now; queued / running → FAILED).
- **Refusals inside kinds** (filtered run, tracker refusals) are Downloads-page refusals (plain words, 409); the route
  still answers 400 before queuing.
- **Releases refresh (audit L2)** sends the run's exact paid pairs (KYC "held back" lines kept) and runs again when a
  queued file reaches READY (the page polls the export request).
- Panel / refusal wording: "the <file> prepared on <date> by <who>"; Gifsy staff are "Gifsy team" to client admins.

### 3f-ter. Fix round 4 (2026-12-02) — final money audit

- **Failure only from the worker (MED-2).** run() never voids its own release. Kinds have an optional `onFailed` hook the
  Downloads worker calls ONLY when it actually recorded the request FAILED (build threw, upload failed, refusal,
  attempts exhausted) — never on a stop / requeue (the retried build of the same request sees its own PENDING release as
  identical and completes it) nor on a superseded attempt. `onFailed` voids the PENDING release of THAT request
  (`voidFailedBuildRelease`), so a later sweep of the FAILED row can never turn it LIVE. A PENDING release whose row is
  gone without a void stays LIVE (safe).
- **Stale builds (MED-3).** A lock-held check (commit guard, export kinds, Bajaj file) that reads a PENDING release as
  stale fails its export request (QUEUED / RUNNING → FAILED, so the old worker's late finish cannot mark it READY) and
  voids the release.
- **Void withdraws every file (MED-1).** An identical re-download links its request to the release
  (`POINTS_ENGINE_RELEASE_REDOWNLOAD`); a manual void withdraws its own request, the linked ones and EVERY request of
  that money kind (`points-credit-upload` / `points-payout-report` + `points-payout-tracker`) for the client + period.
- **Payout-report void (MED-4)** scans neighbour-month batches only on the report's own (payout) fields — a points batch
  paying the same outlets does not block it. A credit-upload void still scans any field.
- **Pre-check (L1 / L3).** Cached per API instance by (client, month, payoutKey) for 10 minutes; rebuilt (`fresh`) only
  after a payout download or a void, never after a credit-upload download or a commit. The page ignores a pre-check
  answer for a month that is no longer the previewed one.
- **Wholesale points (L4, no lock change).** The file hash covers Ws Final Points, but the release's paid set is the
  retail ₹ payouts only — wholesale points are credited through the engine's points path. The payment file's About sheet
  and the Compute page say so.
- The daily tracker email route is NOT put behind the heavy-op limiter: a busy instance would answer the scheduler 503
  (0 retries — the day still goes on the next 15-minute tick, but every collision becomes a scheduler failure / alert).

### 3f-quater. Fix round 5 (2026-12-02)

- **Pre-check cache (H1):** caches ONLY the small answer + the pay-once pairs (`TrackerCheckSlim`) — never the
  workbook, the tracker input or the engine previews; expired entries evicted on every read / write; ≤ 10 entries.
- **Linked re-downloads (MED-A):** a linked identical re-download reaching READY also marks the release's own request
  READY. A failed build voids its release only when NONE of the release's files (own + linked) has a READY mark or is
  READY / EXPIRED / still queued / running; the release is found through the link too.
- **No phantom LIVE (MED-B):** the worker also runs the FAILED hook on "params no longer valid" and on the 24 h queue
  give-up (hook kinds are given up one by one so each runs its hook; other kinds keep one bulk update). An unknown kind
  has no definition, so no hook can exist for it (and no payment release can belong to one).
- **Void sweep scope (MED-C):** a manual void never withdraws requests owned by / linked to another non-voided release
  of the period — so the sweep can never fail another PENDING release's build.
- **Stale builds:** voided only when the lock-held check actually failed the request (`count > 0`); a never-started
  (still queued) build gets "The file was still waiting in the queue — request it again."

### 3f-quinquies. Fix round 6 (2026-12-02)

- **A release's state covers ALL its files** — its own request and every linked identical re-download: LIVE if any has a
  READY mark or is READY / EXPIRED (or its row is gone — conservative); PENDING if any is still queued / running and not
  stale; FAILED only when every one failed or is stale. A lock-held check fails stale files only when NONE is ready or
  alive, fails each of them, and voids the release only if it actually failed ALL of them.
- **A build re-checks it still owns its request** (RUNNING with its own claim token) under the release lock before
  recording; withdrawn / failed / reclaimed → refused, nothing recorded.
- Pre-check cache cap 5; re-setting a key moves it to the newest slot.
- Round 7: when a lock-held stale check could not fail every stale file (something changed under it), it re-reads ALL
  the release's files: something ready → the release is LIVE in that transaction; something queued / running →
  PENDING (both still refuse a different file); nothing ready or alive → voided anyway (never phantom-LIVE after a purge).

### 3g. Client-format payout report — Bajaj (owner decision 2026-12-02, TENANT-SCOPED)

- **Switch:** a tenant with a `payoutTracker` ProgramSetting row (any object value — enabled or paused; Bajaj today)
  downloads its OWN workbook as the payout report for a MONTH run; every other tenant (Deoleo: no row) and every quarter
  run keep the standard payout report, unchanged (`payout-tracker.compute-switch.ts`). The preview route adds
  `payoutReportFormat: 'CLIENT_TRACKER'` only for such tenants.
- **File:** `GET /v1/admin/points-compute/payout-report` queues export kind `points-payout-tracker` (Downloads worker),
  which runs `PayoutTrackerDataService.buildInputWithEngine(clientId, <chosen month>, now)` → `generateTrackerPack` — the
  exact builder the daily tracker email uses — and writes those bytes (`XlsxStreamWriter.writeWorkbook`, additive: a
  prebuilt workbook as the whole file). Same sheets / rows / totals as the email for that month (only "Generated at").
  Filename `Bajaj payout report - Nov 2026.xlsx`.
- **Release:** it is the month's PAYOUT release (§3f, strict). Recorded paid pairs = the engine's OK payout rows (> ₹0)
  of the outlets ON the file's retail sheet (the tracker leaves off non-KYC outlets and outlets held back for a data
  check); withheld = the engine's KYC-withheld payout rows. Gates = the standard payout report's: unfiltered, month
  CLOSED (D-1 guard), expectedKey (payoutKey), pending-visibility acceptance, pay-once refusal; the tracker itself refuses
  imported / future months and a switched-off engine. A failed write auto-voids the record.
- **Standard report for these tenants:** the `points-payout-report` kind refuses a client-format tenant's month (it is
  not their payment file); the same layout is offered as **"Download working file (internal)"**
  (`GET …/payout-working-file`, kind `points-payout-working`) — for checking only: never a release, no money gates.
- **Round 3 (owner decisions 2026-12-02):** the payment file is REFUSED while the tracker holds back ANY outlet for a
  data problem or puts one on the Exceptions sheet (D1) — KYC-withheld outlets are not a block. Since `c9967185` an
  Exceptions-sheet outlet blocks only if it could lose money (non-zero engine award or an engine ERROR row); zero
  earners go to the ops notes. The Compute page
  pre-checks it (`POST …/payout-tracker/check`): blockers, data notes (client + internal), the reconciliation
  "Preview ₹X (already excludes ₹Y not payable for KYC) − ₹Z not on the file (…) → file ₹W" (exact: engine payouts are
  whole ₹, so no rounding difference; preview totals count OK rows only, so KYC-withheld ₹ is already outside them on
  the new engine) and whether a different file already paid the month. Release identity = the FILE hash (payoutKey +
  outlet → Total Payout / Final Points per sheet). Refused when the month is not CLOSED (provisional) regardless of the
  Sales Import switch. The payment file's About sheet / summary name the month (no "current figures" / "this month"),
  states the rules actually used (name, version, effective date) and "Sales team (SM/ASM/SO/ISR) shows current
  assignments as of <date>"; the daily email attachment is unchanged (D2). An ops heads-up with the data notes is sent
  ("Payment file <client> <month>: N data note(s)"; the daily tracker's own notes heads-up was removed 2026-12-14 —
  this one is pending a separate owner decision). The working file opens with "Internal working file — not a payment file". Format name comes from
  the server (no client name in the frontend).
- **Closed past month — column meanings** (the tracker was built for the current month):
  - Status / About (payment file): a CLOSED month prints "FINAL — <month> is closed." (never the PROVISIONAL banner;
    since 2026-12-08 the daily tracker email has no Status row or provisional wording at all); "Sales up to"
    = that month's last invoice day.
  - Targets / achievements / Ach % / WOA / ECO, visibility status + WORKING, Last month ₹ (= the month before the chosen
    one), payouts / points / Gifsy Approval, the quarterly bonus (only in a quarter-end month): all read THAT month — no
    meaning change.
  - **Sales chain (SM / ASM / SO / ISR names + HQs) = TODAY's assignments**, not the month's (the tracker has no
    as-of-date chain). For a recent month this matches; after a re-assignment it shows the new owner.
  - **KYC = current status** ("Only outlets whose KYC is currently approved") — same rule as the engine's KYC gate.
  Not changed (shared code; owner to decide if the chain should be as-of month end).

### 3h. Returns exceeded sales — negative RATE points (owner decision 2026-12-21, Bajaj; TENANT-SCOPED + a display-only part for all)

Built on branch `feat/engine-negative-rate-points` (not on staging / prod yet).

**Switch.** `pointsEngine.allowNegativeRatePoints` (in the `pointsEngine` ProgramSetting row; default **false** for every
tenant; strict `true` only). Gifsy-admin toggle on the owner-only Points Engine **Settings** page ("Returns can make
points negative (rate rules)"); the PUT sends it only when changed there (omitted → the stored value is kept,
`getPointsEngineAllowNegativeRatePointsUncached`); stored only when true, so an OFF tenant's row is byte-identical.
The compute reads it from the (cached) effective settings — the deduction itself is gated again, uncached, by the
credits upload's own `creditUploadNegativeDeductions` switch.

**Which rules may go negative (evaluator, `evaluateRule(rule, ctx, { allowNegativeRatePoints })`).** Only when ALL hold:
the switch is ON; the rule pays **POINTS**; no hard gate failed; and the accrued result is below 0 because a **`rate`
measure** or a **`formula` input** read a NEGATIVE value (net returns) and that step took points down. A rule that
mixes a positive milestone and a negative rate part pays the SUM (may be negative). Slabs and milestones add 0 below
their first band / threshold (unchanged). A formula that goes negative WITHOUT a negative input (config maths, e.g.
`cases - 100`) keeps the old silent clamp. Floor / cap still apply (a `floor 0` holds it at 0). **Rounding:** a
negative result is rounded **toward zero** at the rule's scale whatever the rule's mode (−7.5 → −7: never a deduction
larger than the maths). Outcome: `points < 0`, `reason "Deduction — returns exceeded sales"`,
`negativeFromReturns { applied: true, wouldBe }`.

**Held at 0 — every tenant, display only (owner item 5).** When returns pushed a rule below 0 but it stays 0 (switch
OFF, a ₹ PAYOUT rule, a floor, or a failed hard gate whose rate / formula measure was negative) the row says
**"Held at 0 — returns exceeded sales"** (after a gate's own reason: "Below target · Held at 0 — returns exceeded
sales") — never a bare 0. Points stay 0; no key changes (`sourceKey` / `payoutKey` hash amounts, not reasons). The rate
trace now prints a negative delta as "−50" (was "+-50"). Row fields: `returns: 'DEDUCTION' | 'HELD_AT_ZERO'`,
`returnsWouldBe` (consumers use these, never the reason text).

**₹ PAYOUT rules never go negative.** Held at 0. When the switch is ON the row reason also names the amount
"(−₹1,200 not deducted — ₹ payouts can't be negative)" and `heldAtZero.payoutRupeesNotDeducted` sums it (informational;
**open question for the owner** whether ₹ payouts should ever carry a deduction).

**Preview.** `totalPoints` = the POSITIVE credited total (unchanged meaning). Present only when non-empty:
`deductions { rows, outlets, points (magnitude), netPoints }`, `heldAtZero { rows, outlets, pointsNotDeducted,
payoutRupeesNotDeducted }`, `allowNegativeRatePoints: true`. The page shows Credited / Deductions / Net cards, an amber
box ("N deduction rows … NOT deducted by Credit in portal; download the credit file and upload it …"), red negative
cells, a grey held-at-0 line. Reports: preview report rows carry the negative points + reason; its Summary adds
"Points Credited (positive rows)", "Points Deducted (returns exceeded sales)", "Deduction Rows", "Net Points", "Rows Held
at 0" (only when present); the payout report adds held rows + "Payout Not Deducted (₹)".

**Money paths — NO automatic clawback.**
- **Direct credit (commit) never deducts.** Deduction rows are left out of the batch and returned loudly:
  `deductionsNotApplied { rows, outlets, points, message: "N deduction rows not applied — download the credit file and
  upload it to deduct" }`; a run with ONLY deductions → 400 with the same words.
- **Credit-upload file** carries the negative cells with narration "Deduction — returns exceeded sales" (it reaches the
  passbook line on upload) plus a SECOND sheet **About** (the upload reads only sheet 1) — written only when the file
  deducts: what negatives are, credited / deducted / net by cell, rows of one (outlet × field) are netted into one cell,
  nothing is deducted until the file is uploaded and confirmed, and **with the client's deduction switch OFF the upload
  refuses the negative rows ("Amount cannot be negative")**. Traced on real bytes: the engine writer's file parses in
  `parseCreditUpload` as OK deduction rows when `negativeDeductions` is ON and as ERROR rows when OFF
  (`credits-payouts-parser.test.ts` group O); the server's own D1 guard refuses a negative POINTS row while the switch
  is off.
- **Keys / pay-once.** The file's `sourceKey` includes the deduction rows (identical to before when there are none);
  the credit-upload release's paid pairs include its deduction pairs (a file that only deducts is recorded and locks
  the period). In-portal credit's paid pairs stay positive-only.
- **Deductions after an in-portal credit of the SAME run.** Normally the credit file is refused once the period was
  credited in portal (paths exclusive). New: when the period's LIVE / PENDING in-portal batch has THIS run's sourceKey
  and the run has deduction rows, the credit-upload download builds the **deductions-only file** (positive rows left
  out, About says "DEDUCTIONS ONLY — … batch CB-…"), released under key `<sourceKey>#deductions` (`findConflicts`
  exempts that batch; an idempotent re-commit is not locked by that file). Any other run → refused as before.
  `POST …/releases/status` takes optional `pointsDeductions` so the panel shows the file as allowed.
- **Void.** A credit-upload void is refused when a batch of the month (±1) holds one of its DEDUCTION pairs too
  (conservative — an undone deduction still counts).
- **KYC gate.** A deduction row of a non-payable outlet is withheld like a credit (SKIP `KYC_NOT_APPROVED`, reason
  "… — deduction not applied for <period>; the rule computed −N pts (returns exceeded sales)"); summed apart as
  `kycExcluded.withheldDeductionPoints` / report column "Deductions Not Applied (KYC)" — never in "Points Not Paid".
  (**Owner to confirm** — a non-payable outlet is neither paid nor charged for the period.)
- **Payout tracker** shows the same signed points (see PAYOUT-TRACKER.md §10a).

**Dual money audit fix round (2026-12-21) — supersedes the text above where they differ.**
- **I2 — only real sales / returns measures count.** A "returns measure" = a NUMBER input reading the ACHIEVEMENT
  (`kpiCode` or `achievement:<kpi>`) of a KPI that has an ENABLED Sales-Import definition with measure AMOUNT or
  QUANTITY (`SalesKpiDefinition`; PRODUCT_COUNT, targets, `pct:`, segments, visibility and uploaded KPIs never count).
  The compute reads those codes only when some stored achievement of the run is negative (no extra query otherwise);
  the simulator reads them too. A tenant without Sales Import (Deoleo) therefore never sees a deduction or the "Held at
  0 — returns exceeded sales" reason. On a gated rule the reason is shown only when the accrual steps, had the gate
  passed, would have ended below 0 BECAUSE of returns (a formula guarded with `max(x, 0)` or a milestone that outweighs
  the returns → plain gate reason).
- **I1 — deduct only the returns-driven part.** `returnsNeg` = Σ the negative deltas of rate / formula steps that read a
  negative returns measure; the deduction = `max(points, returnsNeg)` (never more negative than returns caused; an
  unrelated negative part still clamps to 0). A single formula that mixes a returns measure and other terms counts its
  whole negative delta (cannot be split).
- **N5** — a result between −1 and 0 that rounds to 0 is 0 with the "Held at 0" reason (no would-be amount).
- **#10** — `returnsWouldBe` (the grey "would be −50") is set only for tenants with the setting ON; OFF tenants see the
  reason only.
- **I3 — the upload switch is a precondition.** The settings PUT refuses turning the setting ON while the client's
  `creditUploadNegativeDeductions` is OFF ("Turn on this client's credit-upload deductions first — negative points can
  only ever be applied by uploading the credit file."); GET returns `creditUploadNegativeDeductions`; the page explains.
  If the upload switch is turned off later, the preview carries `deductionsNotExportable: true` (red warning): the
  deduction rows stay visible but are left out of the credit file, its `sourceKey` and its release (paid pairs), the file
  carries the credits only and its About sheet lists each deduction as "Not exportable — upload switch is OFF"; commit's
  `deductionsNotApplied.message` says the switch is OFF.
- **N1 — switches read uncached on every money path.** When the cached settings say ON, previewCompute (used by the
  preview, commit and the export build alike) re-reads `allowNegativeRatePoints` AND the upload switch UNCACHED, so all
  three agree and a switch turned OFF takes effect at once. Cached OFF → no extra query (OFF tenants byte-identical);
  turning ON takes effect after the settings cache (≤ 5 min).
- **I4 — deductions-only file only after a CONFIRMED batch.** While the same-run in-portal batch is PENDING_CONFIRM the
  credit file stays refused ("confirm it in Credits & Payouts"). The credits upload's REPEAT_DEDUCTION check now also
  sees deduction rows in OTHER batches of the period still AWAITING confirmation (`priorDeductions` → `pending: true`,
  "Also deducted in batch …, still awaiting confirmation — confirming both would deduct twice"; tick required). Shared
  credits code, but only batches carrying a negative POINTS row can match (tenants without deductions see nothing new).
- **N3** — `kycExcluded.rows / outlets / codes / byReason` count credits only; withheld deductions are
  `withheldDeductionRows` + `withheldDeductionPoints` (the page shows them on their own line).
- **Credit-file netting (surfaces #1).** The About sheet is written whenever ANY deduction row went into the file
  (counted before netting) and lists every netted cell (outlet · field · credit · deduction · net); a netted negative
  cell's narration is "Net of credit +X and deduction −Y (returns)".
- Page copy: "Points to credit" (was "Credited points"); settings help text says a gate / floor keeps 0 but a passing
  gate can still go negative on returns.

**Re-audit fix round (2026-12-21) — supersedes the text above where they differ.**
- **Formula attribution (#1).** Inside one formula only the part the negative returns inputs caused counts: the formula is
  re-evaluated with each of them set to 0; returns share = `min(0, actual − with-returns-at-0)`, never more than the
  step's own drop (a re-evaluation that fails attributes nothing). `NETSALES * 0.01 - 50` at NETSALES −1000 → −10 (not
  −60); `max(NETSALES, 0) * 0.01 - 50` → no returns part (old silent clamp).
- **Deductions-only follow-up after ANY earlier points release (#2; replaces "same-run confirmed batch").** When the full
  credit file is locked by an earlier LIVE / PENDING points release of the period — a credit-upload file (e.g. built while
  the upload switch was OFF) or a CONFIRMED in-portal batch — the credit file is the deductions-only file: every credit
  row left out, only the deduction pairs NO earlier release deducted (credit-upload releases now record `deducted`
  pairs; pair-level pay-once for deductions), key `<sourceKey>#deductions`. Nothing left → refused "Nothing left to
  deduct for <period> — every deduction row of this run was already released by <file>…". A batch still awaiting
  confirmation keeps the normal refusal. A deductions-only file is locked only by a release that already deducted one of
  its pairs; it never locks an in-portal credit and does lock a later full file. About: "DEDUCTIONS ONLY — this period's
  credits were already released by <releases>. This file carries only the N deductions … — no credits."
  Commit wording: "N deduction rows not applied — once this batch is confirmed, download the credit file (it then holds
  only the deductions) and upload it to deduct"; a deductions-only run: "In-portal credit never deducts — download the
  credit file and upload it in Credits & Payouts → Upload to deduct them."
- **Reports (#4):** "Outlets Not Paid — KYC …" excludes outlets whose only withheld rows are deductions; new column
  "Outlets With Deductions Not Applied (KYC)" next to "Deductions Not Applied (KYC)".
- **Decimal scale (#5) — checked, no change needed:** `validateRule` refuses `rounding.scale ≠ 0` for POINTS and PAYOUT
  rules ("A POINTS-award rule must use rounding.scale 0 — points are a whole count"), and the compute re-validates every
  published rule on load (an invalid one becomes an ERROR row), so a non-integer credit / deduction can never reach the
  credit file; negatives are additionally rounded toward zero at scale 0.

**Audit of `4ae46fa1` (2026-12-21) — supersedes the follow-up rules above where they differ.**
- **Deductions-only only when the credits did not change.** The follow-up is built only when (a) EVERY credit pair of the
  run is in a locking release with the SAME amount (releases now record `paidAmounts`; batches use their rows; a file
  without recorded amounts counts as unknown → refused), and (b) no deduction pair of the run was credited by a live
  release unless the run credits that same pair with the same amount (netted). Otherwise the normal loud refusal: "<period>'s
  credits changed since <release> (C not credited before; D was credited by … and now has only a deduction). A
  deductions-only file is not possible … void that file (or reverse that batch in full) first; then run the period again."
- **Own release is not "done".** The run's own `<sourceKey>#deductions` release is skipped when working out what is left,
  so an identical re-download / a worker retry rebuilds the same file (linked, no second release).
- **Deductions-only releases never lock credits** (in-portal or a full credit file) and are never named as holding the
  credits. A full credit file built after one (e.g. after the earlier credit file was voided) leaves out the deductions it
  released, under its own key `<sourceKey>#excl:<hash of the excluded pairs>`. Voiding a deductions-only file is refused
  only when a batch DEDUCTS one of its exact pairs (a batch crediting the same outlets is not that file).
  `POST …/releases/status` also takes `pointsCredits` (pair → credit amount) so the panel applies the same check.
- **Returns share unknown:** when re-evaluating a formula with its returns inputs at 0 fails (e.g. ÷0), the row is held at
  0 with "Held at 0 — returns share couldn't be worked out" (never a silent 0).

**Round-4 audit (2026-12-22) — ONE planner replaces the follow-up / exclusion helpers above.** `planCreditFile`
(`points-compute-releases.ts`) decides what the credit-upload file of run S is, for the file build AND the releases panel:
1. **This run's own live file is reproduced exactly** (identical re-download / worker retry): an own `S` release → the run
   as is; an own `S#excl:<h>` → the same full file without the pairs it left out; an own `S#deductions` → the same
   deductions-only file — but only while the credits it followed are still released (earlier file voided / batch reversed
   in full → the full file WITHOUT the deductions it released, `S#excl:`).
2. Otherwise, against the OTHER live releases: deductions are released once per pair AND amount (credit-upload releases
   record `deductedAmounts`; a changed / unrecorded amount → loud refusal "<period>'s deductions changed since an earlier
   credit-upload file (B deducted 20 …, now 30) …"); no credit lock → the run (or `S#excl:` when some deductions were
   released before); a pending batch or a run without deductions → the standard pay-once refusal; credits changed →
   refusal; nothing left → refusal; else `S#deductions`.
A deductions-only file's void is refused when ANY negative row on one of its outlets sits in a batch (any field).
`releases/status` takes `pointsDeductionAmounts` too; both amount maps are capped at 200,000 entries. "Held at 0 — returns
share couldn't be worked out" is shown only to tenants with the setting ON (others keep the plain clamp).
**State-machine spec** `exports/kinds/batch2/points-credit-release-matrix.spec.ts` walks the REAL kind / void / commit
helpers over an in-memory store — full file with and without deductions → re-download → worker retry → changed run →
void → re-run; switch OFF file → deductions-only → re-download / retry → nothing left / changed deduction → void → `#excl`
→ re-download / retry; in-portal pending / confirmed / reversed-in-full; void of a deductions-only file — asserting after
every step: no pair credited twice, none deducted twice, no live release's credits undelivered, every refusal loud.

Code: `points-engine.helper.ts` (evaluator), `points-compute.service.ts` (`returnsReason` / `returnsFields`, totals,
commit), `points-compute-kyc.ts`, `points-compute-releases.ts` (`deductionsOnlyPreview`, `creditedInPortalBySameRun`,
`DEDUCTIONS_ONLY_SUFFIX`), `points-compute-export.helper.ts` (About sheet, summary columns),
`exports/kinds/batch2/points-compute.kinds.ts`, settings controller / DTO / `tenant-settings.service.ts`.

---

## 4. Evaluation pipeline (fixed, documented order)

1. **Input binding & null policy** — resolve every `inputs` ref against the context; apply `nullAs` *before any
   arithmetic*. (`reject` → row skipped-with-reason; `skipRule` → rule contributes 0; `zero` → treat as 0.)
2. **Gates & segment filters** — short-circuit to `onFail` if any fails (record which).
3. **Accrual nodes** (`rate`, `slab`, `milestone`, `formula`) in listed order, accumulating points + trace.
4. **Floor then cap** (always last, always that order — cap-before-floor can land below the floor).
5. **Rounding** — single declared rounding at the very end, on integer points. Never mid-pipeline. Then the clamp to ≥ 0
   — except a returns-driven negative rate / formula result on a tenant that opted in (§3h: rounded toward zero).
6. **Emit** `{ points, trace[], ruleVersionRef }`.

A flat ordered list (vs a nested tree) is diffable in a UI, maps 1:1 to trace steps, and makes
floor/cap/rounding order a structural guarantee.

**Row reasons (owner-approved 2026-11-25, platform-wide, OPT-IN).** A `gate` may carry `failReason` (≤ 200 chars)
and `failAs: 'zero' | 'skip'`. Absent → today's behaviour exactly (pinned by a snapshot test of an existing rule).
On failure: `failAs: 'skip'` → the row is SKIPPED (flagged for review) with `failReason`; `failAs: 'zero'`, or
`onFail: 'zero'` with a `failReason`, → the rule pays 0 and the OK outcome carries `reason = failReason`
(`skipNode` / `passthrough` are unchanged and carry no reason — so `validateRule` REFUSES a `failReason` on such a soft
gate without `failAs`, and the builder disables the field there: a reason is never silently dropped). With `failAs`
set the builder offers only the hard outcomes and shows the effective one; `failAs` is never dropped on change; an
over-long reason is kept and flagged (never truncated). A rule zeroed by a missing `nullAs: 'skipRule'` input now says
why too: `reason = "No <KPI> target"` / "No <KPI> achievement" / "No visibility result" … (was an empty explanation)
— **owner-approved 2026-11-25 for ALL rules (platform-wide, display only)**. KPI-scope skips carry a structured
`row.skipKind = 'KPI_SCOPE'`; consumers use it, never the reason text (a failReason may say anything). The reason is on `EvalOutcome.reason` → `row.reason` on OK rows, shown in the preview row, the simulator
and the reports' "Reason / Explanation" column as "<reason> — <explanation>" (rows with only one of the two are
unchanged; the credit-upload file is untouched). Bajaj uses: gate `target > 0` failReason "Target is 0"; gate
`NON_ADHO ≥ 400` failReason "NON ADHO below ₹400"; ADHO target input `nullAs: skipRule` → "No ADHO target".

---

## 5. L4 safe formula evaluator (no `eval`)

The `formula` node is the ONLY place arbitrary arithmetic runs. **Never** `eval`/`new Function`/`vm`/any
"not-a-sandbox" library. Mechanism (directly modeled on the existing, proven
`enrollment-form.helper.ts::evaluateFormula` — a hand-written regex tokenizer, no eval, null-on-error,
server-authoritative recompute):

1. **Parse** the expression to an AST (hand-rolled Pratt parser, ~200 lines we own — or use only the *parse*
   step of a lib, never its `.evaluate()`).
2. **Whitelist-validate the AST at publish time**: allowed = number/string literals, variable refs (must be a
   declared `inputs` ref / known `KpiDef.code`), `+ - * / %`, unary minus, comparisons, `&& || !`, and a fixed
   function whitelist `min,max,abs,round,floor,ceil,clamp,if`. **Reject** member access, indexing, assignment,
   unknown identifiers, unknown functions. Bound AST depth (≤20) and node count (≤200); no recursion.
3. **Compile once per rule version, evaluate many** (cache by `(ruleId, version)`) — the performance crux at
   10k×KPI×months.
4. **Numeric safety:** integer/decimal domain (points are whole ints; money is BigInt-paise); explicit
   divide-by-zero handling; **no** JSONLogic-style coercion (`null→0`, `"5"→5`). Nulls handled only by §4.1.
5. **Deterministic:** no `now()`, `random()`, locale, or I/O. Same inputs + version ⇒ same output forever.

Reuse the existing `VISIBLE_WHEN_OPS` / `evaluateClause` predicate helpers for gate conditions.

---

## 6. Integration map (grounded in real code)

```
INPUTS (per-tenant, verbatim, no-compute — reuse the getPace join)
  KpiDef               schema.prisma:2835   (clientId,code) unique            ← the "parameters"
  OutletSalesRecord    schema.prisma:2806   kpiValues Json  @@unique(clientId,outletCode,month)  ← raw achievement
  OutletTarget         schema.prisma:2874   targetValues Json (same keying, past-month locked)    ← targets
  Outlet.programName/programCategory                                          ← segmentation facet (join by outletCode)
        │  join on (clientId, outletCode, month) per KPI code — MIRROR TargetsService.getPace (targets.service.ts:899)
        │  blank cell = OMITTED key ≠ 0; divide-by-zero on target → skip/reject
        ▼
NEW ENGINE  (build this — thin orchestration + pure evaluator)
  points-engine.helper.ts   pure evaluator (sibling of enrollment-form.helper.ts)
  PointsRule config store    (§ attachment below)
  → emits UploadRowDto[]  { awardType:'POINTS', amount: wholePoints, fieldId, outletId: outletCode, status, skipReason? }
        ▼
OUTPUT RAIL (REUSE AS-IS — do not rebuild)
  CreditsService.createBatch   credits.service.ts:884   → CreditBatch (PENDING_CONFIRM)   ← PREVIEW lands here
  CreditsService.confirmBatch  credits.service.ts:933   → money commit (atomic, guarded)
     → WalletService.creditEarn → applyBalanceDelta (wallet.service.ts:167)
        → Wallet.redeemablePoints += pts  +  WalletTransaction  +  PointsLedger (one lot/row, traceable)
```

**Reuse (don't rebuild):** the whole output rail (inherits idempotent double-confirm guard, atomic ledger
write, TDS freeze, invoice-at-confirm, notifications); the `getPace` input join; `KpiDef`/`OutletSalesRecord`/
`OutletTarget` as sources (no input-schema change); `CreditField` as the output bucket; the
`evaluateFormula` evaluator mechanism.
**Build new:** the `PointsRule` config store, the pure evaluator, and a thin compute service
(load inputs → evaluate → **preview** `UploadRowDto[]` → on confirm call `createBatch`).

---

## 7. Attachment, tenancy, RBAC

- **Attachment:** rules live in a **dedicated `PointsRule` table** (Wave 0 — chosen over a `program_settings`
  JSON blob because rules are immutable-versioned + queried by attachment; the earlier `program_settings` idea
  is superseded). `program_settings.pointsEngine` now holds ONLY the two feature flags (`enabled`,
  `directCreditEnabled`). Natural key **`(program × input-KpiCode)`**, denormalized onto the row for indexed
  lookup (resolve each outlet's `programName`/`programCategory` from `Outlet`, select the effective published
  rule via `getActiveForAttachment`).
- **Tenancy:** all reads/writes `clientId`-scoped via `platformWide()`/`tenantScope()`; un-assumed GIFSY_ADMIN
  platform-wide, everyone else (incl. assumed staff) pinned to their tenant.
- **RBAC:** author rules = **GIFSY_ADMIN** + a finance-reserved permission (follow `tenancy:write_finance`);
  run/preview = `credits:upload`; **commit = `credits:confirm_payout`** (the existing money-commit gate).
  GIFSY_STAFF reach these only when assumed into a granted tenant with the permission.

---

## 8. Money-path requirements (inherited + one NEW)

Inherited from the credits rail (must not be bypassed): two-phase batch→confirm; idempotent double-confirm
guard (`updateMany WHERE status='PENDING_CONFIRM'`, atomic 180s tx, deliberately un-chunked); one
`PointsLedger` lot per credit; server-side safety caps + IST upload window on **both** create and confirm;
skip-with-reason (never silent drop); whole-points invariant (no ×100); fire-and-forget notifications.

**⚠️ NEW requirement — RESOLVED (§12 #4):** the rail dedupes *double-confirm of one batch*, but nothing stops
**two compute runs for the same `(clientId, period, ruleset)`** from both crediting → **double credit**. This
only applies to the **direct-credit route (GIFSY-toggled)**; the export route is read-only (crediting is the
existing, already-guarded manual upload). The direct-credit route MUST carry a **compute-run idempotency key**
(unique on `clientId + period + fieldId + ruleVersion`). Also, per §12 #8, when the engine is ON for a tenant,
a manual points upload to an engine-managed period is warned/guarded to prevent double-sourcing.

**Versioning / snapshot / explainability (the money-trust core):** a published rule version is append-only;
"editing" makes `version+1` with a new `effectiveFrom`. On commit, **freeze into every result row**: the
resolved `ruleVersionId` + a content hash of the rule JSON + the input snapshot + the conversion-rate snapshot
+ the per-node **trace** (`{nodeId, type, inputsSeen, bandMatched/gateResult, delta, pointsAfter}`). Editing a
rule then *cannot* restate paid history. "Why N points?" = render the trace
("Gate passed (120 ≥ 100) → slab band 100%+ @3 +300 → milestone +1000 → **1,300 pts**").

---

## 9. Dead scaffolding — AVOID-LIST (confirmed)

The old World-A compute engine is **fully removed/unwired** — build clean, do not reference:
no `lib/incentive` / `schemes/calculate` / tier / partner-class files exist; every `PartnerClassConfig` /
`TierConfig` / `pointsMultiplier` hit is a "DROPPED in S2" comment or a test asserting absence; the
`partnerClass` string in `kyc.service.ts` is a display label, not a compute input. (De-scaffold codified in
`migrations-manual/S2_descaffold_worldA.sql`.)

---

## 10. Worked archetypes (regression fixtures — stress-test the schema across L1–L4)

- **A — Flat per-case (L1):** 2 pts/case, no target. 137 cases → **274 pts**. (trivial linear path)
- **B — %-of-target slab, marginal (L2):** target 500; `<80% →2, 80–100% →3, >100% →4` pts/case, marginal
  (rates chosen so the worked total is self-consistent). 600 cases (120%) → band edges in cases 0–400 / 400–500 /
  500–600 → `400×2 + 100×3 + 100×4 = 1,500 pts`. *Cliff (whole) mode → 600×4 = 2,400* — the 900-pt swing is the
  single best test of the `apply` flag. (Implemented + asserted in `points-engine.helper.spec.ts`.)
- **C — Gated milestone + cap (L3):** litres target 4,000; gate 80%; 1 pt/L once gated; +1,000 at ≥100%; cap
  5,000; floor 500. 3,000 L (75%) → **0**; 3,400 L (85%) → **3,400**; 4,800 L (120%) → `4,800+1,000=5,800`
  → **capped 5,000**. (tests order gate→compute→milestone→floor→cap)
- **D — Two-KPI bundled bonus + compliance multiplier (L4):** base 1 pt/case, qualify only if
  `new_outlets ≥ 3 AND visibility ≥ 90`, then `cases × (visibility/100) + 2000`, else base only.
  (400, 4, 95%) → **2,380**; (400, 2, 95%) → **400**; (400, 4, 88%) → **400**. (full L4 surface)

---

## 11. Delivery plan & scope — DECISIONS LOCKED (2026-10-02)

**Single build, full L1–L4** (owner chose the complete engine over a phased L1–L3-first split). Internally
phased, delivered in ~1–2 owner-gated cutovers.

Scope locked:
- **Full L1–L4** engine: `rate`/`slab`/`gate`/`segmentFilter`/`milestone`/`floor`/`cap` **+ the `formula`
  node** (whitelisted-AST evaluator, no `eval`) **and its formula authoring UI**, from the start.
- **Two output routes:** (a) **compute → preview → EXPORT** (read-only; in the existing credits-upload file
  format) for the offline client-approval flow → re-uploaded via the existing credits rail; **(b) optional
  in-portal "compute → preview → confirm → credit" shortcut**, whose availability is a **GIFSY-admin toggle**
  per tenant. Route (b) is a real money path → gets the **compute-run idempotency guard** (unique on
  clientId+period+fieldId+ruleVersion) + the **dual money+identity audit**.
- **Authoring = GIFSY_ADMIN + CLIENT_ADMIN self-serve.** Because clients author money logic, ship **strong
  structural validation** (slab gap/overlap, boundary inclusivity, explicit per-input null policy, formula
  ref-validation at save) + a **mandatory preview** before a rule is usable. The **direct-credit route stays
  GIFSY-gated** — clients may author + compute + export, but direct wallet crediting only if Gifsy enabled it.
- **Slabs:** no default — the author must pick **marginal vs whole-amount**, with a side-by-side worked total
  shown on sample numbers before save.
- **Clawback:** **reuse the EXISTING credits maker-checker reversal** (`credits.service.ts:1208–1282`,
  REVERSED status, bank-file exclusion) + wallet `REVERSE`/`DEBIT_ADJUSTMENT` ledger — do NOT build a new
  path. A recompute that lowers a period's total surfaces the delta and routes it through that existing
  reversal. (Per-invoice returns need a transaction store we don't have → deferred with per-transaction mode.)
- **Opt-in = per tenant (whole client on/off)** via a `pointsEngineEnabled` flag in `program_settings`. When
  ON for a tenant, manual points uploads for engine-managed periods are warned/guarded to prevent
  double-sourcing.

**Estimate:** ~**10–14 focused build sessions, ~3–5 weeks elapsed** (incl. your UAT + cutovers) — dominated by
the L4 formula engine + its authoring UI, the client-self-serve validation/preview guardrails, and the
direct-credit money path (idempotency + dual audit). Internal phase order: (1) rule model + pure evaluator
(incl. formula) + fixtures A–D; (2) compute + preview + EXPORT (read-only route); (3) direct-credit route
(GIFSY-toggled) + idempotency + reversal wiring + dual audit; (4) authoring UI (both roles) + validation;
(5) runtime + staging e2e + cutover(s).

Each phase: orchestrated build → full gates → **dual adversarial audit (money + identity)** → runtime verify →
staging e2e → owner-gated cutover.

---

## 12. Decisions — LOCKED (owner sign-off 2026-10-02)

| # | Decision | Chosen |
|---|---|---|
| 1 | Scope / sequencing | **Full L1–L4 in one build** (not phased) |
| 2 | Attachment | **Per (program × input-KPI), tenant-wide**; output lands in a credit-field (L4 rules read several input KPIs, still write one bucket) |
| 3 | Evaluation basis | **PERIOD_AGGREGATE (monthly)**; per-transaction deferred |
| 4 | Engine boundary | **Compute + export ALWAYS**, PLUS optional **in-portal direct credit, GIFSY-admin-toggle-gated** (direct path ⇒ idempotency guard + dual audit) |
| 5 | Authoring | **GIFSY_ADMIN + CLIENT_ADMIN self-serve** (strong validation + mandatory preview; direct-credit stays GIFSY-gated) |
| 6 | Slab marginal/whole | **No default — force the choice + show both totals** |
| 7 | Clawback | **Reuse the existing credits maker-checker reversal** (not a new path); recompute-delta → existing reversal |
| 8 | Opt-in granularity | **Per tenant (whole client on/off)**; block manual double-sourcing when engine-on |

---

## 13. Execution plan & orchestration (approved 2026-10-02; Wave 0 STARTED)

**Model:** I orchestrate; agents write code; I integrate + run full gates + run independent adversarial
audits + own the result. Peak ~3–4 concurrent agents; each wave modest. Money path = dual (money+identity)
audit. UI/UX gets a design-first lane + a dedicated UI/UX audit. **Owner comes in ONCE — Wave 5 UAT — after my
full end-to-end audit + runtime verification + staging e2e (it reaches the owner bug-free, as a confirmation).**

| Wave | Activity | Agents | Duration | Depends | Owner? |
|---|---|---|---|---|---|
| **0 Core** ✅ DONE (2026-10-02, `2e0702f`+`6deae79`) | `PointsRule` schema+migration+CRUD; pure evaluator (node pipeline + whitelisted-AST formula, no `eval`) + fixtures A–D. Audit found + fixed HIGH-1 (NaN/∞ emit guard + scale bound), HIGH-2 (cross-ruleId attachment overlap block + deterministic resolution), MED-3/4/5. Added derived `pct:<kpi>` for relative target-gates. Gate: build 0 · points-engine jest 85. Dormant/additive (per-tenant flag off). | 2 build + 1 correctness audit | ~done | — | no |
| **1 Compute+export** ✅ DONE (2026-10-02, `345874f`+`1310029`) | compute service (joins inputs like `getPace` → pure evaluator → preview rows + skip-reason; batched, memoized, tenant-scoped, read-only) + `mapPreviewToUploadRows`; credits-upload-format export (`buildCreditUploadXlsx`) + human review report (`buildPreviewReportXlsx`); `POST /preview`·`GET /export`·`GET /preview-report`. Independent audit confirmed join/scope/dedupe/read-only sound; found + fixed 6: CRITICAL POINTS-into-PAYOUT-field ×100 + HIGH silent-drop (→ live `outletTypeAwards` reconciliation; demote unsafe rows to ERROR), HIGH fractional-points round-trip (→ POINTS requires scale 0 + whole-int export filter), MED export-while-disabled (→ 403), MED KPI-typo silent-0 (→ publish reconciles against `KpiDef`). Finding #6 (unbounded preview load) → Wave 3 UI pagination (export must return all rows; no crash at 2.2k scale). Gate: build 0 · points-engine jest 105. Dormant/additive. | 2 build + 1 audit | ~done | W0 | no |
| **2 Direct-credit money path** ✅ DONE (2026-10-02, `18e3aa5`) | GIFSY-toggled compute→PENDING batch→(operator confirm)→credit, REUSING the existing credits rail (caps, confirm, maker-checker reversal/clawback). `CreditBatch.sourceKind/sourceKey` (+`@@unique`) = provenance + deterministic idempotency key; `createBatch(source)` is idempotent AND enforces ONE active programmatic batch per (clientId,period) under the existing advisory lock; double-gated (`enabled` + GIFSY-set `directCreditEnabled`, read UNCACHED/fail-closed); dedicated owner-only `/v1/admin/points-engine/settings`. DUAL audit (money+identity): ×100-safe, no cross-tenant leak, caps enforced, read-until-confirm; fixed MONEY-1 double-credit (one-active-per-period guard), MONEY-3 TOCTOU (`expectedKey`), MONEY-4 overflow, MONEY-5 header, IDENTITY-1 self-enable (fenced `pointsEngine` from the generic PUT), IDENTITY-2 kill-switch (uncached gate). Conservative limits → W5 UAT: re-credit after full reversal uses export fallback; `idempotentHit` best-effort under concurrency. Gate: build 0 · DI graph compiles · points-engine+credits jest 215. Dormant/additive. | 2 build + 2 audit (dual) | ~done | W1 | no |
| **3 UI/UX (masterpiece)** ✅ DONE (2026-10-02/03, `81ce866` design → `ed688b3` scaffold → `37a078b` /simulate → `a0ca899` screens) | 3a design §14 → 3b build: Settings (GIFSY toggles) + Rules list + the rule BUILDER (typed cards for all 8 node types, slab band-grid, predicate builder, lifecycle) + embedded LIVE SIMULATOR (posts the draft to the pure `/simulate`) + the compute→preview→export/commit stepper. Pure `POST /simulate` added so the simulator reuses the one evaluator. Independent UI/UX+correctness audit (14 findings) all addressed: HIGH edit-save-400 (updateRule strips ruleId), enum-measure seed, pre-submit `draftIssues` validation (blocks backend-invalid, warns footguns — never stricter than backend), read-only operand lockdown, preview returns `directCreditEnabled` (gate the button pre-click), export disabled+honest when engine off, Export/Credit blocked on stale selection, keyboard rows + Add-step Escape/aria. Residual minor polish (W4): nested-predicate round-trip, 2 a11y labels, number-field blank→0. Gate: platform tsc 0 · full vitest 2590 · backend points-engine jest 113 · nest build 0. ⚠️ RUNTIME browser screenshot verification DEFERRED to W4 (shared dev stack; done properly in the Playwright pass). Dormant (gifsyAdminOnly nav; flags off). | 1 design + 2 FE build + 1 UI/UX audit | ~done | W1–W2 | no |
| **4 Verify & harden** ✅ DONE (2026-10-03, `629b201` polish + `9eaedd9` specs/seed/fix) | 3 Playwright specs (clientAdmin compute→preview→commit idempotent money path; simulate; GIFSY-only settings gate) + deoleo seed fixtures; RAN GREEN 5/5 against the REAL stack (cloud gifsy_dev via a spare-port 5434 proxy — owner approved the dev-DB reset; Kwality's separate session untouched). **Runtime verification caught a CRITICAL bug the unit gates couldn't:** the global ValidationPipe (`transform + enableImplicitConversion`) coerced every ARRAY-typed DTO prop (`inputs`/`pipeline`) element to `[]` → validateRule 400'd EVERY real HTTP call (create/update/publish/simulate + the whole authoring UI). Fixed by typing the free-form config props `unknown` + @Allow() (validateRule = the shape authority). Closed W3 residual UX (#12 labels, #14 number-field; #10 can't-occur-yet). Gate: points-engine jest 113 · tsc build 0 · 5/5 e2e. ⚠️ pre-existing harness staleness: partner/partnerApproved logins land on /partner/select (unrelated — separate harness fix). | 3 build/audit | ~done | W3 | no |
| **5 Final audit + UAT + cutover** | my final end-to-end adversarial+runtime audit → owner UAT on staging → prod cutover | fresh e2e audit + me | my audit ~1 session + owner UAT + cutover | W4 | **✅ UAT + cutover go** |

**Agents total:** ~18–22 deployments across the project (sequential/reused), peak ~3–4 concurrent.
**Time:** ~10–14 build sessions; ~3–5 weeks elapsed (incl. owner UAT + cutover). Likely 1–2 cutovers (W0–W2
may ship dormant/off behind the per-tenant flag, then the UI).
**Owner dependencies:** mid-build ~none (I resolve intermediate forks with documented recommendations, interrupt
only for a genuine product-judgment fork). Unavoidable owner-gated points: staging deploy if the Actions
billing block bites (re-public decision), the Wave 5 UAT, the prod cutover approval.
**UI/UX bar:** design-first; progressive disclosure (simple rate = 2 fields, slabs = a grid, formula = a
power-user panel); a LIVE simulator (type inputs → see points + band breakdown, marginal vs whole side-by-side);
every state (loading/empty/error/async-race) + inline validation; light+dark parity, responsive, a11y; a
dedicated UI/UX audit lane + runtime screenshot review + iterate before it reaches the owner.

---

## 14. Wave 3 — UI/UX design (the masterpiece) — authored 2026-10-02

Grounded in the real FE architecture (thin Next 16, `'use client'`, `api` client + `ApiResponse` envelope,
`var(--brand-primary)`, light-mode cards `bg-white rounded-xl border-gray-200`, lucide, hand-rolled tables
like targets/schemes, native `confirm()` for destructive actions). NO new libs (no react-hook-form/zod/SWR).
Primary analog for the compute flow = `admin/credits-payouts/upload/page.tsx` (stepper + OK/SKIP/ERROR
summary cards + two-call confirm + done card). Backend is COMPLETE (Waves 0–2); the UI only calls:
`/api/admin/points-rules*` (CRUD/publish/archive), `/api/admin/points-compute/{preview,export,preview-report,commit}`,
`/api/admin/points-engine/settings` (GET/PUT, GIFSY-only PUT).

### 14.1 Routes (under `platform/src/app/admin/points-engine/`)
- `layout.tsx` — `RequireAuth allowedRoles={['GIFSY_ADMIN','CLIENT_ADMIN']}` (authoring is self-serve per §12 #5).
- `rules/page.tsx` — rule LIST (status/program/kpi filters; New Rule; row → builder).
- `rules/[id]/page.tsx` — the RULE BUILDER (progressive disclosure) + the embedded LIVE SIMULATOR.
- `rules/new/page.tsx` — builder in create mode (or reuse `[id]` with id='new').
- `compute/page.tsx` — the COMPUTE → PREVIEW → EXPORT / COMMIT screen (the credits-upload analog).
- `settings/page.tsx` — the per-tenant flags; the on/off toggles are GIFSY-only (CLIENT_ADMIN sees read-only).
- Nav: add a "Points Engine" group to `ALL_NAV_ITEMS` in `admin/layout.tsx`, gated so the whole group is
  hidden unless the tenant's `pointsEngine.enabled` feature flag is on (via `useTenantFeatures`), matching how
  other dormant features hide. Direct-credit affordances additionally gated on `directCreditEnabled`.

### 14.2 Rule builder — progressive disclosure (the core of the masterpiece)
A rule = Attachment + Inputs + an ordered Pipeline + Output + Rounding + Effective window. The builder never
shows raw JSON; it renders typed cards. Disclosure levels (match the node the author adds):
- **Attachment card:** program (select, "any" allowed) × programCategory (optional) × KPI (select from the
  tenant's `KpiDef` list — NEVER free text, so the publish-time KPI reconciliation can't trip). Effective from/to.
- **Inputs card:** auto-seeds a `value` input bound to the attachment KPI; author adds more inputs (achievement
  `kpiCode`, `target:<kpi>`, `pct:<kpi>`, a `segment:<field>` enum, or a `visibility:*` number — §3a) with a per-input null policy
  (reject/zero/skipRule) shown as plain-English radios ("missing → skip row / treat as 0 / this rule pays 0").
- **Pipeline builder:** an ordered, reorderable list of node cards; "Add step" menu groups them by level:
  - L1 **Rate** — 2 fields: measure (input picker) × rate. (The simple 90% case = just this.)
  - L2 **Slab** — a BAND GRID (from / to / rate / flat rows; last to=∞), basis = absolute | % of target,
    apply = marginal (tax-bracket) | whole (cliff). Inline gap/overlap validation. A mini marginal-vs-whole
    hint per band.
  - L3 **Gate / Segment filter / Milestone / Floor / Cap** — predicate builder (field op value, with all/any/not
    groups) for gate+milestone; allow-list for segment; min/max for floor/cap; onFail as plain-English.
  - L4 **Formula** — a power-user panel: an `expr` textarea over the bound input vars + output (add/multiply/set),
    with a live "valid / error" indicator (calls the same validator shape; never `eval`) and a var reference chip row.
  - Output card: the credit-field bucket (select from `/api/admin/credits/fields?active=true`; show its
    POINTS/PAYOUT classification — warn if PAYOUT, since Wave-1 demotes those) + rounding (POINTS forces scale 0).
- **Lifecycle:** Draft → Save (PATCH) → Publish (POST /publish; shows the supersede/overlap conflict inline) →
  a published rule is read-only with "Edit = new version". Archive with confirm. Version history list.
  (2026-12-10: publishing a later version CLOSES the earlier one and keeps it published — see §3d "Version hand-over".)

### 14.3 Live simulator (embedded in the builder)
A side panel: the author types achievement / target / segment values → we POST nothing; instead we reuse the
PURE evaluator client-side is NOT available (it's backend). Options: (a) a lightweight `/preview`-style
"simulate one row" — add `POST /api/admin/points-compute/simulate` (pure, no DB: body = the draft rule config +
a sample context → EvalOutcome with the full trace) so the simulator shows points + each node's delta +
marginal-vs-whole band breakdown live. **Decision: add a `simulate` route** (pure `evaluateRule` over the
posted draft; no persistence) — it keeps the evaluator the single source of truth and avoids shipping a second
JS evaluator to the browser. Simulator shows: final points (big), the TraceStep ladder (node → detail → delta →
running total), and for a slab, a marginal-vs-whole side-by-side.

### 14.4 Compute → preview → export / commit (credits-upload analog)
Stepper: **Select** (period month-picker + optional program/KPI) → **Preview** (`POST /preview`) → **Act**.
- Preview shows 4 summary cards (OK / Skip / Error / No-rule) + total points + `engineDisabled` banner + rule
  versions used, then OK/ERROR/SKIP/NO_RULE row lists (outlet, KPI, achievement/target, points, explanation).
- Act (operator chooses — §12 #6, show BOTH): **Export** (`GET /export` → xlsx via `downloadBlob`) + **Download
  review report** (`GET /preview-report`), and — only when `directCreditEnabled` — **Credit in portal**
  (`POST /commit` with the preview's `sourceKey` as `expectedKey`) → shows the created PENDING batch + a
  "Review & confirm in Credits & Payouts" link (confirm stays in the existing credits screen = the money gate).
  Surface `priorPointsEngineBatchesThisPeriod` as an amber "already an engine batch for this period" warning.

### 14.5 Settings screen
Shows `enabled` + `directCreditEnabled`. GIFSY_ADMIN: two toggles (PUT /settings). CLIENT_ADMIN: read-only with
"managed by Gifsy" note. Explain each flag in one line.

### 14.6 Build decomposition (3b) + states
- I scaffold: FE types (`platform/src/lib/points-engine/types.ts`, mirroring the backend contract), the api
  wiring, the route group + layout guard + nav entry, and the SETTINGS page (smallest, establishes patterns).
- Then orchestrate (parallel, against the scaffold + this design): (A) rules list + builder + node cards, (B) the
  simulator + the `simulate` backend route, (C) the compute/preview/commit screen.
- Every page: loading (Spinner), empty (EmptyState), error (red banner + retry), async-race guards, inline
  validation, `var(--brand-primary)` accents, a `__tests__/*.test.tsx` (vitest). Then a dedicated UI/UX audit +
  runtime screenshot review (preview_start) before it reaches the owner.
- Open micro-decision resolved: use HAND-ROLLED tables/cards (match targets/schemes, the adjacent features).

---

## 15. Final end-to-end audit — 2026-10-03 (before owner UAT)

4 independent adversarial lanes over the WHOLE feature (money·identity·correctness·UI/UX). **Core re-verified
sound**: NaN/∞/overflow fail-closed, formula AST safety, POINTS⇒scale-0, slab math, NO cross-tenant hole, NO
self-enable path, money gate uncached/fail-closed, tenant-scoped idempotency key, direct-path classification
(no ×100), FE↔BE contract (the Wave-4 DTO fix holds), simulator race handling, versioning/read-only lockdown.

**Money decision (owner, Option A — platform-consistent + warn):** the engine can credit a period two ways
(export→manual-upload or in-portal direct-commit) and the credits rail has never cross-deduped batches, so
the same run could be credited via both; separately my Wave-2 "one engine batch per period" guard over-blocked
legit corrections / a 2nd program / reverse-then-recredit (a reversal never flips `CreditBatch.status`). Chosen:
keep the per-run sourceKey idempotency (no accidental same-run double-submit); DROP the coarse period guard;
WARN when a period already has any credit batch (`priorBatchesThisPeriod`); the maker-checker confirm is the
money gate — exactly how manual uploads already behave. (Commit `47e90fc`.)

**Fixed (backend `47e90fc` + FE `2e3da3c`):** Option-A guard relaxation + broadened warning; settings PUT
rejects an ASSUMED session (TDS-parity); export engine-disabled gate reads UNCACHED; preview returns
`sourceKey` → commit `expectedKey` TOCTOU guard. UI: Publish blocked while dirty + refresh-after; Inputs
validated pre-submit (segment-input bug, duplicate ref, enum-needs-values, formula undeclared var); gate/
segmentFilter onFail restricted to the withhold option (over-credit footgun) + "checked first"/"applied at
end" ordering labels; edit-as-new-version date default; effectiveTo≥from; Field a11y; archive copy/banner;
tab counts; settings toggles-during-save; rate-0 warning. Gate: backend jest 216 · build 0 · platform tsc 0 ·
vitest 2606 (points-engine 30).

**Residual NOTES (no code change — inherent/low, documented for UAT):** export-file re-upload re-derives award
type from the LIVE CreditField at upload (inherent to the manual rail — a field reclassified in the offline
window could mis-credit; direct path is immune); un-assumed owner has platform-wide rule-WRITE reach
(consistent with `platformWide()`); maker-checker needs RBAC enforced (same as the existing credits rail; prod
deoleo has it on); compute's outlet universe is the Outlet table vs `getPace`'s sales/target union (benign);
gate/segmentFilter position + `onFail` soft modes are inert by design (position-aware gating = future
enhancement); wildcard tenant-default + per-program override is blocked at publish (product gap — decide if
wanted); mid-month `effectiveFrom` doesn't apply that month.

**Runtime verification:** the Wave-4 e2e (5/5) already exercised publish→preview→commit→idempotent against the
real stack; the Option-A + preview-sourceKey changes keep that path's behavior identical and are covered by the
216 backend + 2606 FE unit tests, so the authoritative final e2e re-run is the **owner's Wave-5 staging UAT**
(avoids a 2nd cloud-dev reset). ▶ Wave 5: push `develop`→staging (owner; Actions-billing/privacy trap) → owner
UAT → prod cutover (additive migrations, dormant until per-tenant flags on).
