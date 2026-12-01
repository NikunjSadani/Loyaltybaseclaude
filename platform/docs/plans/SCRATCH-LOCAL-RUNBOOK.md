# Scratch cards — LOCAL runbook (worktree `scratch-cards`, branch `feat/scratch-cards`)

Local end-to-end verification environment for the scratch-card module. Everything here is **local-only**:
database `gifsy_scratch_dev` on `localhost:55432`, API on **4100**, frontend on **3100** (4000/3000 are the owner's
main checkout — never use them from this worktree).

Worktree root below = `C:\Users\nikun\Loyaltybaseclaude\.claude\worktrees\scratch-cards` (`$W`).

## 1. Environment files (gitignored — never commit, never copy from another checkout)

| File | Keys | Notes |
|---|---|---|
| `api/.env` | `DATABASE_URL` (pre-existing) · `NODE_ENV=development` · `PORT=4100` · `JWT_SECRET` · `JWT_EXPIRES_IN=60m` · `INTERNAL_PROXY_SECRET` · `CORS_ORIGINS` · `FIXED_OTP=123456` · `POINTS_CONVERSION_RATE=1` | Secrets freshly generated (random 64-hex) for this worktree. Nest `ConfigModule` loads `api/.env` only. |
| `api/.env.local` | `WRE_PG_ADMIN_URL` | Not read by the API; used by DB admin tooling only. |
| `platform/.env.local` | `NEXT_PUBLIC_API_URL=http://localhost:4100` · `NEXT_PUBLIC_APP_URL=http://localhost:3100` · `JWT_SECRET` · `INTERNAL_PROXY_SECRET` | `JWT_SECRET` and `INTERNAL_PROXY_SECRET` **must equal** `api/.env` (the Next edge proxy verifies the API's access token; the refresh call is device-bound with the shared secret). If you rotate one, rotate both. |

API env — required vs optional (from `main.ts`, `app.module.ts`, `auth.module.ts`, `jwt.strategy`, `prisma.service`, `storage.service`):
- **Required to boot/work:** `DATABASE_URL` (Prisma pg pool), `JWT_SECRET` (JwtModule + JwtStrategy; empty = every login breaks).
- **Set for this env:** `PORT` (default 4000 — must be 4100 here), `NODE_ENV=development` (enables the FIXED_OTP gate and
  pretty logs), `FIXED_OTP`, `CORS_ORIGINS` (default `http://localhost:3000`), `INTERNAL_PROXY_SECRET` (missing → loud
  startup warning + device binding off), `POINTS_CONVERSION_RATE` (boot check; default `1`).
- **Optional, deliberately UNSET:** all `MSG91_*`, `WHATSAPP_*`, `VAPID_*`, `GCS_BUCKET`/`GCP_PROJECT_ID`/GCP credentials,
  `HUBBLE_*`, every `*_SECRET` for scheduler/drain endpoints (those endpoints fail closed), `RBAC_ENFORCEMENT` (off).

`FIXED_OTP` gate (`api/src/common/fixed-otp.ts`, unchanged): honoured because `NODE_ENV !== 'production'`; it is
still hard-refused for any `DATABASE_URL` pointing at `gifsy_prod`. With FIXED_OTP honoured the throttler is also
skipped (same gate), so repeated logins don't 429.

## 2. Seed / reset the test data

Script: `api/scripts/seed-scratch-local.ts` — idempotent (re-run = refresh), aborts unless
`current_database() = 'gifsy_scratch_dev'`. It uses the same code path as the admin "Employee Hierarchy" save
(`employee_hierarchy` snapshot + `persistHierarchy()` with the standard XSR…NSM codes), then stamps `SalesUser.zone`
(reference only — the scratch zone is the ZNM above each rep, so the two zones are `SCR-ZNM-N` and `SCR-ZNM-S`).
It does **not** create campaigns, cards or outlets — create those through the app.

```bash
bash -c 'cd /c/Users/nikun/Loyaltybaseclaude/.claude/worktrees/scratch-cards/api && set -a && . ./.env && set +a && npx ts-node --compiler-options "{\"module\":\"CommonJS\"}" scripts/seed-scratch-local.ts'
```

Re-running restores users/flags/branding/hierarchy to the seeded state; it does **not** delete campaigns, cards,
outlets, redemptions etc. created during testing. For a full wipe, drop + recreate `gifsy_scratch_dev`, run
`npx prisma migrate deploy` (env from `api/.env`), then the seed. (`api/scripts/` is excluded in
`api/tsconfig.build.json` so the script never enters `nest build`.)

## 3. Start the API (port 4100)

```bash
bash -c 'cd /c/Users/nikun/Loyaltybaseclaude/.claude/worktrees/scratch-cards/api && npx nest build && set -a && . ./.env && set +a && node dist/main.js'
# or watch mode:  ... && set -a && . ./.env && set +a && npx nest start --watch
```
Check: `curl http://localhost:4100/health` → 200; `curl http://localhost:4100/v1/scratch/landing` → 401 without a token.

⚠️ Trap: if `api/dist` is missing but `api/tsconfig.build.tsbuildinfo` exists, `nest build` (deleteOutDir +
incremental) exits 0 and emits NOTHING. Delete `api/tsconfig.build.tsbuildinfo` and rebuild.

## 4. Start the frontend (port 3100)

```bash
bash -c 'cd /c/Users/nikun/Loyaltybaseclaude/.claude/worktrees/scratch-cards/platform && npx next dev -p 3100'
```

## 5. Which host to open (tenant resolution)

The frontend resolves the tenant from the **Host** (`platform/src/lib/platform/tenant-resolution.ts`). Plain
`localhost` → `deoleo` (DEFAULT_DEV_SLUG), and the login page's dev "Organization" field only overrides **verify**,
not **send-OTP** (send-OTP refuses a phone with no account under the host's tenant). So use a tenant host:

| Who | Open | How it resolves |
|---|---|---|
| scratchdemo users | **http://scratchdemo.localhost:3100** | seeded `client_domains` row `scratchdemo.localhost → scratchdemo` (the DB domain map is checked before the "≤2 labels = bare domain" rule) |
| loyaltydemo users | **http://loyaltydemo.localhost:3100** | seeded `client_domains` row `loyaltydemo.localhost → loyaltydemo` |
| GIFSY_ADMIN | **http://gifsy.app.localhost:3100** | subdomain heuristic → slug `gifsy` → the proxy's no-tenant operator context (same as `app.gifsy.in` on prod). Then assume `scratchdemo` from the operator console before opening scratch setup (un-assumed GIFSY gets 400 "assume a brand first"). |

`*.localhost` resolves to 127.0.0.1 natively in Chrome/Edge — no hosts-file edit needed. Leave the dev
"Organization" field blank on these hosts. The routing map is cached by the frontend (stale-while-revalidate); after
re-seeding domains, restart `next dev` if a host doesn't resolve.

## 6. Seeded logins (OTP = `123456` for all)

| Tenant | Role | Name | Phone | Employee code · zone |
|---|---|---|---|---|
| gifsy (operator) | GIFSY_ADMIN | Local Gifsy Admin | 9000000001 | — |
| scratchdemo | CLIENT_ADMIN (HO) | Scratch HO Admin | 9000000010 | — |
| scratchdemo | MIS_USER | Scratch MIS Viewer | 9000000011 | — |
| scratchdemo | NSM (SALES_HO) | Nikhil NSM | 9000000020 | SCR-NSM (no zone) |
| scratchdemo | ZNM (SALES_STATE_HEAD) | NORTH ZNM | 9000000021 | SCR-ZNM-N · NORTH |
| scratchdemo | RSM (SALES_STATE_HEAD) | NORTH RSM | 9000000022 | SCR-RSM-N · NORTH |
| scratchdemo | ASM | NORTH ASM | 9000000023 | SCR-ASM-N · NORTH |
| scratchdemo | SO | NORTH SO | 9000000024 | SCR-SO-N · NORTH |
| scratchdemo | XSR (SALES_ISR) | NORTH XSR 1 | 9000000025 | SCR-XSR1-N · NORTH |
| scratchdemo | XSR (SALES_ISR) | NORTH XSR 2 | 9000000026 | SCR-XSR2-N · NORTH |
| scratchdemo | ZNM | SOUTH ZNM | 9000000031 | SCR-ZNM-S · SOUTH |
| scratchdemo | RSM | SOUTH RSM | 9000000032 | SCR-RSM-S · SOUTH |
| scratchdemo | ASM | SOUTH ASM | 9000000033 | SCR-ASM-S · SOUTH |
| scratchdemo | SO | SOUTH SO | 9000000034 | SCR-SO-S · SOUTH |
| scratchdemo | XSR | SOUTH XSR 1 | 9000000035 | SCR-XSR1-S · SOUTH |
| scratchdemo | XSR | SOUTH XSR 2 | 9000000036 | SCR-XSR2-S · SOUTH |
| loyaltydemo | CLIENT_ADMIN | Loyalty HO Admin | 9000000050 | — |
| loyaltydemo | XSR (SALES_ISR) | Loyalty XSR | 9000000051 | LOY-XSR |

Tenant flags: `scratchdemo` = `{scratchCards: true, scratchOnly: true}`, branding "Scratch Demo" / `#7c3aed`.
`loyaltydemo` = plain loyalty (`kycApprovalFlow`, `walletModule`, `salesTeamApp`; scratch flags false) — the control
tenant proving non-scratch tenants are unaffected (its `/v1/scratch/landing` returns `{scratchCards:false}`).

## 7. Known local limits

- **Messages come out NOT_CONFIGURED.** No MSG91 / WhatsApp / VAPID keys are set on purpose: login OTPs are the
  FIXED_OTP bypass (Msg91Service logs a `[FIXED_OTP]` warning, nothing is sent), and scratch link / redemption
  messages must surface a loud NOT_CONFIGURED status — that loudness is itself a test item.
- **No GCS.** No GCP credentials/bucket config: anything that uploads to or streams from object storage (branding
  logo upload, stored documents/media) will fail locally. Upload paths that parse a file in memory are unaffected.
- No scheduler jobs / drain endpoints run (their secrets are unset → they fail closed).
- Never point this env at staging/prod data; the seed guard and the FIXED_OTP prod-DB refusal are the backstops.
