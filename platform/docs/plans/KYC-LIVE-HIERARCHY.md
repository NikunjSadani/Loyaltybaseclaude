# KYC approval follows the LIVE hierarchy

Owner decision 2026-12-22, ⚠️ PLATFORM-WIDE (explicitly approved). Branch `fix/vacant-logins`.
Code: `api/src/kyc/kyc-live-approver.ts` (resolver), `KycService.assertLiveApprover` (guard), `liveApprovalView`
(read side), `api/src/kyc/kyc-pending.helper.ts` (waiting panel).

## The rule

A field-stage KYC (`PENDING_SO_APPROVAL` / `PENDING_ASM_APPROVAL` / `PENDING_RSM_APPROVAL`) is approved or rejected
by the person the reporting chain points to **at the moment of action**. The stored status only records which stage
the KYC has reached. The level shown, and the level recorded when someone acts, is the live approver's level.

- **Live** = the position is not deleted, is active, and its login can act: the login is ACTIVE, has a real phone
  (not blank, not `__vacant__:`), and the name is not a vacant name (`isVacantLogin`). Anything else is skipped upward.
- **Single-stage (Deoleo):** the first live manager above the submitter.
- **Multi-level (Bajaj `multiLevelApproval`):**
  - Nobody has approved yet this round → as single-stage.
  - After a field approval → the first live manager **in the submitter's chain** whose level is **above the level that
    already approved this round**.
    - The approved level is the history row's `fromStatus` (since this change it is the acting level; on older rows it
      is the routed level).
    - The submitter is never the approver.
    - Nobody outside the rep's chain is ever the approver: an approver who later moved to another branch does not pull
      the KYC along.
    - An approved stage is never asked for again.
  - A round ends at any history row into a non-field status (rejection, re-upload bounce, Gifsy step).
- **Nobody else may act** (no widening). Admins keep their existing paths: Gifsy can reject at any stage, and the PATCH
  status edit is unchanged.
- **When someone acts:**
  - The write is guarded: `updateMany({ id, status: <status as read> })`. A lost race returns 409 "This KYC was just
    acted on — reload", with no second history row and no second declaration document.
  - The history row records the acting level in `fromStatus`, plus `metadata.routedStatus` when it differs from the
    stored level.
  - The multi-level climb happens only when the action is at the SO stage.

## Removed rep (K1 snapshot) — unchanged behaviour (audit A3)

A KYC whose submitter was **removed** after filing follows `submitterManagerChain`, the managers the rep had when the
KYC was filed:

- Single-stage → the first live manager in that snapshot.
- Multi-level → the first live manager in the snapshot above the approved level.

Live links are not used for these KYCs, so a manager who moved to another branch after the filing takes nothing along.

## Read side

- **KYC list rows, tab counts and admin level filter:** rows show the live level. Counts are re-bucketed by live level.
  A level filter matches the live level. The list response also carries:
  - `canAct` on each row — true when the caller is the live approver;
  - `canActCount` — how many KYCs the caller can act on;
  - `noActiveApprover` — the count of KYCs with nobody live above the rep;
  - `?noActiveApprover=true` returns exactly those KYCs.
- **KYC detail:** the live `status`, `canAct`, and `awaitingApprover` (or `noActiveApprover` + `awaitingMessage`).
  The tenant is the submitter's, so a platform-wide Gifsy view also resolves it.
- **Waiting-for-approval panel:** shows the live person and level.
- **Sales outlets list and team-member chips:** show the live level.
- **Sales screens:** the Approve/Reject buttons, the "Approval Pending" queue, and the dashboard/task counts are all
  driven by `canAct`, never by role-versus-status. This covers an NSM / SALES_HO who is the live approver.
- **No live approver:** one text everywhere — "No active manager above this rep. Fix it in Hierarchy: add a phone/name
  to their manager's position, or change who the rep reports to." It appears on:
  - the admin KYC list (banner with the server's full count, row tag, "No active manager" filter) and the admin KYC
    detail, both with a link to the Employee hierarchy page;
  - the sales KYC detail;
  - the waiting panel;
  - the Daily Ops Digest.
- **Still showing the STORED level** (display only; correct after the next action):
  - the outlet-master export "Profile Status";
  - the gov-registration export status note;
  - the points-compute / payout-tracker "KYC not approved (awaiting X approval)" reason.

  These were left alone to avoid churn in an export parity suite and in money-path reasons. The partner profile now
  shows "Awaiting manager approval" for every field stage.

## Cost

The list runs one extra scan of the field-stage KYCs in scope, and only when the scope has any and the read is not a
non-field status tab. The resolver then makes:

- one hierarchy read (cached per request);
- for multi-level tenants only, and only for KYCs past the first stage: one history query (minimal columns) and one
  level lookup for those reps' chains;
- one approver-name lookup.

At Bajaj scale (hundreds of in-flight field KYCs, about 5 history rows each, chains of at most 6) that is a few
thousand small rows per list call.

## Not done: notifying a NEW live approver

No notification is sent when the live approver changes because of a hierarchy edit.

Cleanest place to add it later: at the end of every hierarchy write. These are `AdminCoreService.saveHierarchyConfig`
(after the persist commit) and the single-employee edit, resign and deactivate paths. Each would:

1. Resolve the live approvals of the tenant's in-flight field-stage KYCs (`resolveLiveApprovals`, one call per tenant).
2. Compare each with a stored `lastNotifiedApproverSalesUserId` (a new nullable column on `kyc_submissions`).
3. Notify only when it changed, then store it — this gives a one-time notify per change, with no spam.

Do not do this from the read path (list/detail): reads must stay side-effect-free.
