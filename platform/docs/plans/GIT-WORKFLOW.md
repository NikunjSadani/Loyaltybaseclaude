# Git & Deploy Workflow

> Adopted 2026-06-15. Branches map to environments via the GitHub Actions in `.github/workflows/`.

## Branches
| Branch | Purpose | On push, triggers | Deploys to |
|---|---|---|---|
| **`develop`** | **All ongoing work** (the orchestrator commits here) | `deploy-staging.yml` only (its `test` job runs tsc + the API/platform suites and gates the deploy). `ci.yml` runs on **PRs** only since 2026-12-05 (it duplicated the same run on every develop push) | **Staging** Cloud Run (`gifsy-*-staging`) |
| **`main`** | **Releases only** — promote here when prod-ready | nothing on push — `deploy.yml` is **manual** (Actions → Run workflow): unit tests **+ the pre-release real-Postgres DB tests** (`pre-release-db-tests.yml`, required) → approval job → deploy | **Production** Cloud Run (`gifsy-api`/`gifsy-frontend`) |

Feature branches off `develop` are optional; for a solo build, committing straight to `develop` is fine.

> **Post-Phase S** (`BACKEND-SPLIT-PLAN.md`): the deploy targets stay `gifsy-api` + `gifsy-frontend`. The backend is
> built **in place in the `api/` dir** (its World-A domain deleted, the real domain rebuilt from the platform's
> `lib/`), so the **CI build/test matrix dir names stay `[api, platform]`** — `api/` *is* the backend now, `platform/`
> thins to the frontend. No workflow build-path changes needed (the build is already hard-wired to `./api`); S7 only
> drops the dead `prisma generate --schema=../api/prisma/...` fallback once the canonical schema lands there (S2).

## Day-to-day flow
1. Work + commit on **`develop`** (executors/auditors/gate as usual). Push `develop`.
2. `deploy-staging.yml` runs `tsc` + tests (its `test` job) and deploys to **staging** only when that gate passes. (`ci.yml` runs on pull requests only.)
3. Validate on staging.
4. **Release:** merge `develop` → `main` (PR or fast-forward). A push to `main` deploys NOTHING; prod ships only when
   someone runs Actions → "Deploy — Production (main)": unit tests + the required pre-release real-Postgres DB tests →
   approval job → deploy to **prod** (`skip_db_tests` / `skip_tests` exist for emergencies only).
5. **Rollback:** revert the commit on the branch, or roll back the Cloud Run revision.

## How the pipeline gates and migrates (current)

- **Staging is gated on the test job.** `deploy-staging.yml`'s deploy jobs have `needs: test` (api jest + platform
  vitest + tsc). A RED suite does not fail loudly as a deploy — it **silently skips** the deploy, so a push can look
  done while staging still serves the old SHA. Run `bash scripts/gates.sh` before pushing (the pre-push hook does it on
  code pushes) and verify the serving image afterwards (`RESUME.md` §7).
- **Migrations run in the pipeline, before the new revision serves.** Both deploy workflows build the API image, then
  deploy and execute a Cloud Run Job running `npx prisma migrate deploy` from that same image inside the VPC
  (`gifsy-migrate-staging` with `DATABASE_URL_STAGING`; `gifsy-migrate` with `DATABASE_URL` for prod), using
  `--execute-now --wait` — a failed migration fails the deploy and the new code never serves. Migrations are folders
  under `api/prisma/migrations/` (idempotent SQL; never edit one already applied). → [`MIGRATIONS.md`](MIGRATIONS.md)
- **Prod = manual dispatch only.** `deploy.yml` is `workflow_dispatch`-only (the owner runs Actions → "Deploy —
  Production (main)" on `main`). Its unit-test job and the **required** pre-release real-Postgres DB tests
  (`pre-release-db-tests.yml`, a throw-away Postgres 15 on the runner) run in parallel; both must pass before the
  approval job (a no-op on the current plan) → secrets preflight → build → `gifsy-migrate` → worker jobs → API →
  frontend → health check. `skip_db_tests` / `skip_tests` are emergency-only inputs. Never "Re-run" an old run — it
  redeploys that run's commit. Full procedure (backup first, owner go): `RESUME.md` §6.
- `ci.yml` runs the same tests on pull requests; `doc-consistency.yml` runs the docs staleness scan on PRs and
  `develop` pushes.

## Rules of thumb
- Default branch for the agent's commits = **`develop`**. Never push `main` except a deliberate, owner-approved release.
- Never set `DEMO_MODE=true` in staging/prod env.
- Never run a migration or DB write against staging/prod by hand without the owner (backup + shown SQL + wait);
  staging and prod share the private-IP instance `gifsy-db` — guard `current_database()` first.
