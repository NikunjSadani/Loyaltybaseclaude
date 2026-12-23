# Notification outbox — runbook

_Added 2026-12-23 after the Bajaj CB-2026-11-001 incident: a 1,300-outlet credit-batch confirm sent its
"points credited" WhatsApp one outlet at a time inside the request → Cloudflare 524 after 125 s._

## What it is

- A credit-batch confirm writes one `notification_outbox` row per outlet owner **inside the confirm transaction**.
  The request sends nothing per outlet.
  - `POINTS_CREDITED`: bell + push + the tenant's WhatsApp/SMS.
  - `POINTS_DEDUCTED`: bell + push only.
- **Driver:** only `POST /v1/push/drain`, called by Cloud Scheduler `push-drain-prod` / `push-drain-staging` every
  minute (30 s attempt deadline). It needs `PUSH_WORKER_ENABLED=true` and `PUSH_DRAIN_SECRET` on the API.
  - There is no in-process timer, because the API runs with `--cpu-throttling`.
- **Per pass:**
  - stops claiming new rows after 12 s;
  - sends at most 5 at a time and at most 150 rows (≈ 150 messages a minute);
  - takes tenants round-robin;
  - stops claiming after 5 MSG91/transport failures in a row (circuit breaker).
- **Statuses:**
  - `SENT`;
  - `SKIPPED` (no phone / channel off; the reason is stored);
  - `FAILED` with `failureKind`:
    - `DEFINITE` — certainly not sent; the screen's **Resend failed** re-queues these;
    - `AMBIGUOUS` — may have been sent; never resent;
    - `PARTIAL` — one channel went out; never resent.
- **Automatic retries:** only for certain non-sends (connection refused / DNS, MSG91 429 / 5xx, settings unreadable,
  SMS row not written). Backoff is 1 → 5 → 15 min, then `FAILED DEFINITE`. **Timeouts are never retried.**
- **Progress:** `GET /v1/admin/credits/batches/:id/notifications`. The full list is at `…/notifications/items`
  (paged); resend is `POST …/notifications/resend`.
- **Retention:** settled rows are purged after 90 days by `NotificationDeliveryRetentionWorker`
  (`NOTIFICATIONS_RETENTION_ENABLED=true`). SENT/SKIPPED rows drop the full phone and owner name when they settle.

## Alarms

- The **Daily Ops Digest** shows "Outlet messages stuck: N … still waiting more than 15 minutes" (Gifsy-wide) when any
  row is QUEUED/PROCESSING over 15 minutes old.
- On screen (upload done / Payout Status): "No progress for over 3 minutes".

## When messages are stuck

1. **Is the scheduler running?**
   ```
   gcloud scheduler jobs describe push-drain-prod --project=gifsy-platform --location=asia-south1
   ```
   It should be `ENABLED`, with recent successful attempts.
2. **Is the API drain gate on?** `PUSH_WORKER_ENABLED=true` in the deployed revision's env (`deploy.yml`).
3. **Is MSG91 failing?** Search the API logs for `[outbox] circuit breaker open` and for `MSG91 WhatsApp template … failed`.
   Rows stay QUEUED while the breaker trips, and go out once MSG91 recovers.
4. **Read-only check** (with the `current_database()` guard per the DB rules):
   ```sql
   SELECT "clientId", status, count(*), min("createdAt")
   FROM notification_outbox
   WHERE status IN ('QUEUED','PROCESSING')
   GROUP BY 1, 2;
   ```

## Rollback safety (read before rolling the API back past this change)

- A build **without** the outbox drain leaves queued rows untouched. They are not lost, but **nothing sends them**
  while that build serves.
- The digest's "Outlet messages stuck" line will show them.
- Rolling forward again resumes sending automatically. Rows queued before the rollback send at that point, with the
  balance re-read at send time.
- If a rollback must stay in place, decide with the owner whether to accept the gap or send those messages by hand.
  Never re-enqueue the rows by hand: the guarded claim and the unique (source, kind, recipient) key prevent duplicates
  only through the drain.
- **The migration is additive:** a new enum and a new table. Rolling the code back does not need a schema rollback.
