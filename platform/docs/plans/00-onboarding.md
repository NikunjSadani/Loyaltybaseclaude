# 00 · Onboarding (read before any task)

> For a developer joining cold. Describes the setup **as it is now** (backend split done; NestJS API + thin Next.js
> frontend). Current release state, open work and traps are NOT repeated here — they live in
> [`RESUME.md`](RESUME.md), which wins over this file on anything time-sensitive. Rewritten 2026-12-07.

## 1 · What the product is

Loyaltybase is a **multi-tenant trade-loyalty platform** for FMCG brands. The operator is **Gifsy**; each brand is a
**tenant** (slug = `clientId`) running loyalty / incentive programs for its retailers and wholesalers (partners /
outlets) and its sales hierarchy. Live tenants: **Deoleo** (`deoleo`, since July 2026) and **Bajaj Consumer Care**
(`bajaj`, November 2026); others (e.g. Pladis) are in UAT.

Portals (one app, role-routed): **Gifsy console** (operator, cross-tenant) · **client admin** · **sales** · **partner**
(plus vendor, scheme and visibility screens).

Learn the vocabulary before coding — read, in order:
1. [`../spec/00-foundation.md`](../spec/00-foundation.md) — Tenant, Partner vs Outlet, sales hierarchy, KYC, Scheme,
   Target, Wallet, Points, Payout, Credit, UTR, Visibility.
2. [`../spec/01-capabilities.md`](../spec/01-capabilities.md) — the core value model.
3. [`../spec/02-workflows.md`](../spec/02-workflows.md) — skim the flow your task touches.

If a task seems to contradict the spec or `RESUME.md`, **stop and ask** — don't guess.

## 2 · Architecture

```
browser ──► Cloudflare worker (gifsy-proxy, *.gifsy.in → origin; tenant from the host)
              ├─► gifsy-frontend  (platform/, Next.js)   /api/*  ──proxy──►  /v1/*
              └─────────────────────────────────────────────────────────►  gifsy-api (api/, NestJS)
                                                                              └─► Prisma 7 → Cloud SQL Postgres 15
```

- **Backend `api/` — NestJS 11 + Prisma 7 (`@prisma/adapter-pg`).** Owns the database and **ALL business logic**.
  Versioned routes under `/v1`, global auth / permission / tenant guards (`TenantGuard`). The one Prisma schema is
  `api/prisma/schema.prisma`. Integrations are backend services: GCS storage, MSG91 (SMS / WhatsApp / OTP / SMTP,
  `api/src/notifications/`), Hubble (vouchers), web push. Heavy work runs as Cloud Run **jobs** (Sales Import,
  Downloads/exports) and periodic work is triggered by **Cloud Scheduler** (CPU is throttled when idle — no in-process
  timers).
- **Frontend `platform/` — Next.js 16 + React 19.** Thin: UI, input, API calls, display. **No business logic and no
  database access** (the frontend has no Prisma). `next.config.ts` rewrites same-origin `/api/*` → backend `/v1/*`
  (backend origin from `NEXT_PUBLIC_API_URL`, default `http://localhost:4000`). Edge auth/routing lives in
  `platform/src/proxy.ts`.
- ⚠️ **This is NOT the Next.js you know.** [`../../AGENTS.md`](../../AGENTS.md): APIs, conventions and file structure
  differ from your training data / memory. Read the relevant guide in `platform/node_modules/next/dist/docs/` before
  writing route or page code, and heed deprecation notices.
- **Multi-tenancy:** shared database, row-level scoping by `clientId` on every tenant table, enforced in the backend.
  Tenant hosts: prod `<slug>.gifsy.in`, staging `uat-<slug>.gifsy.in` (zero-touch for new tenants). A Gifsy operator
  can "assume" a tenant and is then scoped to it.

Deeper: [`../spec/04-architecture.md`](../spec/04-architecture.md), [`INFRA-ARCHITECTURE.md`](INFRA-ARCHITECTURE.md),
[`BACKEND-SPLIT-PLAN.md`](BACKEND-SPLIT-PLAN.md) (history of the split).

## 3 · Repo map

```
api/                     NestJS backend (deployed as gifsy-api + the worker jobs)
  src/<module>/          one folder per domain module (auth, kyc, wallet, credits, payouts, sales-import, …)
  src/common/            cross-cutting guards, middleware, helpers
  prisma/schema.prisma   THE data model (source of truth for every field)
  prisma/migrations/     baseline + migrations applied by `prisma migrate deploy` (staging/prod)
  prisma/seed.ts         local/staging seed (`npx prisma db seed`)
  test/*.e2e-spec.ts     real-Postgres suites (pre-release only, `npm run test:db`)
  scripts/               db-tests runner + one-off / read-only ops scripts
platform/                Next.js frontend (deployed as gifsy-frontend)
  src/app/<portal>/      pages: gifsy/ admin/ sales/ partner/ vendor/ schemes/ visibility/ scratch/ …
  src/components/        shared UI      src/lib/   frontend helpers (API client, tenant resolution, UI logic)
  src/proxy.ts           edge proxy (auth cookie → backend Bearer, route gating, public paths)
  e2e/                   Playwright go-live harness (real login per role; local + staging)
  docs/spec/             the design spec (domain reference)
  docs/plans/            plans, designs, runbooks — you are here; index: ../DOCS-INDEX.md
  scripts/               incl. check-doc-consistency.mjs (docs staleness gate)
scripts/                 gates.sh (canonical gate runner) · setup-hooks.sh (enables the pre-push hook)
.githooks/               pre-push → runs the full gates on code pushes
.github/workflows/       ci (PRs) · deploy-staging (develop) · deploy (prod, manual) · pre-release-db-tests · doc-consistency
cloudflare-worker/       the gifsy-proxy edge worker (host → frontend/staging origin)
terraform/               GCP infra (has drifted from live in places — plan first, never blind-apply)
CLAUDE.md                always-on working agreements, gates, guardrails
```

## 4 · Local setup

**Node:** CI uses **Node 24** (`actions/setup-node`, all workflows). No `engines` pin in the repo — match CI.

```bash
# backend
cd api
npm ci
cp .env.example .env        # then fill the values (see below)
npx prisma generate         # generate the Prisma client — re-run after ANY schema change
npm run start:dev           # nest start --watch; the frontend expects it on :4000 (PORT)

# frontend (second terminal)
cd platform
npm ci
npm run dev                 # next dev → http://localhost:3000, proxies /api/* to http://localhost:4000/v1/*
```

**Env files (names only — never commit or paste values):**
- `api/.env` from `api/.env.example`: `DATABASE_URL`, `JWT_SECRET`, `JWT_EXPIRES_IN`, `PORT`, `NODE_ENV`,
  `CORS_ORIGINS`, `MSG91_*` (auth key, sender, OTP/SMS templates, SMTP host/port/user/pass), `REPORTS_FROM_EMAIL`,
  `REPORTS_RECIPIENT_DOMAINS`, `FIXED_OTP`, `VAPID_*`, `PUSH_WORKER_ENABLED`, `KYC_CLEANUP_SECRET`,
  `REPORTS_RUN_SECRET`, `GCS_BUCKET`, `GCP_PROJECT_ID`, `SALES_IMPORT_RUNNER`. Real values come from the team /
  Secret Manager. Windows-created secrets can carry a trailing `\r` or BOM — strip them.
- `platform/`: there is **no `.env.example`**. It reads `NEXT_PUBLIC_API_URL` (defaults to `http://localhost:4000`),
  `NEXT_PUBLIC_APP_URL`, `NEXT_PUBLIC_APP_NAME`. Which file the team keeps these in (and whether any other variable
  is needed locally) — **check with the team**.

**Database.** Local dev uses the isolated Cloud SQL instance `gifsy-db-dev` (database `gifsy_dev`) through the Cloud SQL
Auth Proxy on `127.0.0.1:5433` — procedure in [`DEV-DB.md`](DEV-DB.md). Access to the instance and its password —
**check with the team**. A disposable local Postgres works for throw-away testing; whether the team supports a fully
local DB for day-to-day dev — **check with the team**.
- `gifsy_dev` is **db-push managed**: apply schema changes with `npx prisma db push` (or surgical diff-SQL guarded by
  `current_database() = 'gifsy_dev'`), then `npx prisma generate`. Seed with `npx prisma db seed`.
- **Never `prisma migrate dev`** — it sees no migration history and resets the database.
- Staging / prod schema changes ship as a new folder in `api/prisma/migrations/` (idempotent SQL, plain
  `SET lock_timeout = '5s';` … `RESET lock_timeout;` — `SET LOCAL` is ignored), applied by `prisma migrate deploy` in an
  in-VPC Cloud Run job during deploy. Never edit a migration already applied anywhere. → [`MIGRATIONS.md`](MIGRATIONS.md)

**Logging in locally:** OTP login with `FIXED_OTP=123456`; `localhost` resolves to the `deoleo` tenant. Seeded phones:
[`ENVIRONMENTS.md`](ENVIRONMENTS.md) "Dev login quick-ref".

**Worktrees:** several worktrees share `node_modules` through junctions — `prisma generate` in one replaces the client
for all, and deleting a worktree can delete the shared packages. Read the worktree traps in `RESUME.md` §8 first.

## 5 · Environments, branches, deploys

| Env | Branch | Database | Hosts | Deploy |
|---|---|---|---|---|
| **Local** | any | `gifsy_dev` on `gifsy-db-dev` (isolated instance) | `localhost:3000` / `:4000` | — |
| **Staging** | **`develop`** | `gifsy_staging` on shared `gifsy-db` | `uat-<slug>.gifsy.in` | **automatic** on push to `develop` (`deploy-staging.yml`) — only if its `test` job is green |
| **Production** | **`main`** | `gifsy_prod` on shared `gifsy-db` | `<slug>.gifsy.in` | **manual only** — owner runs Actions → "Deploy — Production (main)" |

- **Work on `develop`** (feature branches off it are optional). `main` is releases only; a push to `main` deploys
  nothing.
- **Staging auto-deploy:** tests (`needs: test` — a RED suite **silently skips** the deploy) → secrets preflight →
  build → `gifsy-migrate-staging` → worker jobs → API → frontend. Staging uses `FIXED_OTP=123456` (which also disables
  rate limiting there).
- **Prod deploy** (`deploy.yml`, `workflow_dispatch` only): unit tests + the required pre-release real-Postgres DB tests
  → secrets preflight → build → `gifsy-migrate` → worker jobs → API → frontend → health check. Preceded by a Cloud SQL
  backup and a fast-forward of `main` to a staging-verified `develop` SHA. Full procedure: `RESUME.md` §6. Never
  "Re-run" an old prod run — it redeploys that run's old commit.
- **"Pushed" ≠ "deployed":** verify the serving image SHA (`RESUME.md` §7), never the branch HEAD.
- Staging and prod share one private-IP Cloud SQL instance — any one-off DB operation must guard
  `current_database()` first. Deploys are batched (GitHub Actions minutes are metered).

More: [`ENVIRONMENTS.md`](ENVIRONMENTS.md), [`GIT-WORKFLOW.md`](GIT-WORKFLOW.md),
[`runbooks/PROD-CUTOVER-RECORD.md`](runbooks/PROD-CUTOVER-RECORD.md).

## 6 · Gates and tests

**Before every push: `bash scripts/gates.sh`** (from the repo root). It runs the four gates with their REAL exit codes:

| Gate | Command (run by the script) |
|---|---|
| api unit tests | `cd api && npx jest --no-coverage --maxWorkers=3` |
| api build | `cd api && npx nest build` (+ asserts `dist/main.js` was emitted) |
| platform tests | `cd platform && npx vitest run` (max 3 forks) |
| platform types | `cd platform && npx tsc --noEmit` |

- jest and vitest are capped at **3 workers** (`GATES_WORKERS`, 1–8) so the machine stays usable; a full run takes
  ~40–50 min. `bash scripts/gates.sh --fast` = compile gates only (build + tsc).
- Read **the script's** exit code / final `GATES: ✅/❌` line. ⚠️ **Never trust a piped exit code** —
  `npx nest build | tail` reports `tail`'s exit (always 0), which once masked a real red build.
- **Pre-push hook:** run `bash scripts/setup-hooks.sh` once per clone. `.githooks/pre-push` then runs the full gates
  whenever a push changes `api/**` or `platform/src/**` `.ts/.tsx/.prisma` files and blocks a red push (docs/config-only
  pushes skip it; `GATES_SKIP=1` is for emergencies only).
- Gates do **not** boot the Nest DI container — the staging deploy health check is the boot test. A new npm import
  missing from `package.json` passes gates and crashes at boot (prefer `node:` built-ins).
- **Real-Postgres DB tests (`api/test/*.e2e-spec.ts`)** — the only real-DB proofs of locking on money + auth paths
  (wallet reversal, refresh race, OTP claim, sales apply, scratch cards). Not in the per-push gates; they are a
  **required job of every prod release** (`pre-release-db-tests.yml`, throw-away Postgres 15 on the runner). Locally:
  `cd api && npm run test:db` (one suite: `npm run test:db -- scratch-draw`). Without `WRE_PG_ADMIN_URL` it uses PGlite
  and **skips every concurrency case** (it says so) — that is not concurrency evidence. With `WRE_PG_ADMIN_URL` pointing
  at a throw-away **local** server it runs for real (non-local hosts are refused). Your `DATABASE_URL` is ignored.
- **Docs gate:** `node platform/scripts/check-doc-consistency.mjs` (also the `doc-consistency.yml` workflow) fails on
  un-annotated references to retired concepts in `platform/docs/`.
- **Runtime verification is the real definition of done:** exercise the changed flow end-to-end with a real login per
  role (staging: Bajaj tenant by default, `FIXED_OTP` logins in `RESUME.md` §9), including an unhappy path. Test-writing
  rules (async queries, timeouts, no hardcoded future dates): `RESUME.md` §8 "Tests".

## 7 · Working rules that matter on day one

The full, binding list is in the root [`CLAUDE.md`](../../../CLAUDE.md) — read it; it is not duplicated here. The ones
newcomers trip on:

- **Platform-wide vs tenant-scoped.** Classify every change. Anything touching shared code / schema / default
  behaviour reaches every tenant, including the live Deoleo program, and needs the owner's **explicit approval before
  you build it**. Prefer the tenant-scoped path (per-tenant config / flag) whenever one exists. A hook enforces this on
  push and prod dispatch.
- **No prod (or staging) DB writes** without the owner: show the exact SQL / commands, confirm a backup exists, wait for
  a yes. Never merge to `main` or deploy prod yourself.
- **No silent pass-throughs:** every skip / refusal / fallback is shown to the user in plain words, not only logged.
- **A fix is done** only when every consumer, alternate entry path (bulk upload vs in-app) and scale case is traced.
- **Docs move with code:** update docs in the same PR, and `RESUME.md` at every release. Never commit secrets.

## 8 · Where to read next

1. [`RESUME.md`](RESUME.md) — current state, what's next, deploy/verify procedure, **known traps (§8)**. Read first.
2. [`GO-LIVE-ISSUE-LIST.md`](GO-LIVE-ISSUE-LIST.md) — the master issue tracker.
3. [`../DOCS-INDEX.md`](../DOCS-INDEX.md) — every doc, plus the release log.
4. [`../spec/`](../spec/) — the design spec (`03-data-model`, `04-architecture`, `05-api-surface`,
   `06-configurability`, `07-nfr-compliance`).
5. The feature's own design doc in `docs/plans/` before touching that area (listed in `DOCS-INDEX.md`).
