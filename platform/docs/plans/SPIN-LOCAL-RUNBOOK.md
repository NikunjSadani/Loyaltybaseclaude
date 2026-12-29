# Spin the Wheel — LOCAL runbook (worktree `spin-wheel`, branch `feat/spin-wheel`)

Local test environment for the wheel module. Everything here is **local only**:

| Part | Value |
|---|---|
| Database | `gifsy_spin_dev` on `localhost:55432` (the laptop's test-only Postgres) |
| API | port **4200** |
| Frontend | port **3200** |
| Edge stand-in | port **3210**, this laptop only: **open this one in the browser** |
| File storage stand-in | port **4290**, this laptop only |

Ports 4000/3000 belong to the owner's main checkout and 4100/3100 to the scratch-cards worktree. Never use them here.
`<W>` below = `C:/Users/nikun/Loyaltybaseclaude/.claude/worktrees/spin-wheel`.

## 1. Settings files (gitignored: never commit, print or copy them)

| File | Keys |
|---|---|
| `api/.env` | `DATABASE_URL`, `NODE_ENV=development`, `PORT=4200`, `JWT_SECRET`, `JWT_EXPIRES_IN=60m`, `INTERNAL_PROXY_SECRET`, `CORS_ORIGINS`, `FIXED_OTP=123456`, `POINTS_CONVERSION_RATE=1`, `EDGE_SECRET`, `GCS_BUCKET=LOCAL-ONLY-spin-files`, `STORAGE_EMULATOR_HOST=http://127.0.0.1:4290`, `GOOGLE_APPLICATION_CREDENTIALS` (a file that does not exist, on purpose) |
| `platform/.env.local` | `NEXT_PUBLIC_API_URL=http://localhost:4200`, `NEXT_PUBLIC_APP_URL=http://localhost:3200`, `JWT_SECRET`, `INTERNAL_PROXY_SECRET`, `GCS_BUCKET=LOCAL_DISABLED` |

- `JWT_SECRET` and `INTERNAL_PROXY_SECRET` must be the same in both files. Change both together.
- `EDGE_SECRET` is in the API file only (see §6).
- Keep the three storage values in `api/.env`. `STORAGE_EMULATOR_HOST` sends every file call to the local stand-in. The bucket
  name is not a valid Google one, and the missing login file keeps this laptop's own Google login out of the API. Without
  `GCS_BUCKET` the code falls back to the real shared bucket's name.
- Message, push, Google and scheduler keys are left out on purpose.

## 2. Start order

Start each in its own terminal, in this order, and leave it running.

1. File storage stand-in (4290):

   ```bash
   node <W>/api/scripts/spin-storage-local.mjs
   ```

2. API (4200). Check: `http://localhost:4200/health` answers 200.

   ```bash
   bash -c 'cd <W>/api && npx nest build && node --env-file=.env dist/main.js'
   ```

   If `api/dist` is missing after a build that reported success, delete `api/tsconfig.build.tsbuildinfo` and build again.

3. Frontend (3200):

   ```bash
   bash -c 'cd <W>/platform && npx next dev -p 3200'
   ```

4. Edge stand-in (3210):

   ```bash
   node <W>/api/scripts/spin-edge-local.mjs
   ```

5. Open a host from §4, on port **3210**.

Stop them with Ctrl+C, in any order. Restart the API after any change to `api/.env`, and the edge stand-in if `EDGE_SECRET`
changes.

## 3. What the two stand-ins do

- **Edge stand-in:** does the job of our Cloudflare worker. It removes any `x-edge-*` and `cf-*` headers the browser sent, adds
  the real secret and the visitor's IP, and keeps the host, cookies, uploads, redirects and live reload working. It accepts
  only `*.localhost`, `localhost` and `127.0.0.1`.
- **File storage stand-in:** keeps files in `api/spin-local-files.tmp` (ignored by git). It covers save, read, metadata, copy and
  delete. Anything else answers 501 and is logged. While it is stopped, saving a file fails; nothing goes to Google. To clear
  the files, stop it and delete that folder.

## 4. Hosts

The client comes from the host name. Plain `localhost` opens `deoleo`, which is not in this database, so always use these.
Chrome and Edge resolve `*.localhost` by themselves. Leave the login page's "Organization" field blank.
The port does not matter for choosing the client. Port 3200 also opens the site, but without a trusted visitor IP (§6).

| Open | Client | Switches | Outlets use |
|---|---|---|---|
| http://spinloyalty.localhost:3210 | Loyalty client with the wheel | `spinWheel` + loyalty modules | Partner portal, or the campaign link |
| http://spinscratch.localhost:3210 | Scratch-only client with the wheel | `scratchCards`, `scratchOnly`, `spinWheel` | Campaign link only |
| http://spinonly.localhost:3210 | Wheel-only client | `spinWheel`, `spinOnly` | Campaign link only |
| http://spincontrol.localhost:3210 | Control client, wheel off | Loyalty modules only | No wheel anywhere |
| http://gifsy.app.localhost:3210 | Gifsy console | — | — |

Campaign link: `http://<client>.localhost:3210/spin/<campaign code>`. The Gifsy admin must pick ("assume") a client before
wheel setup. The frontend caches the host list, so restart it if a host is not recognised after seeding.

## 5. Logins (OTP `123456` for all)

Gifsy admin: **9000000001**, on the Gifsy console host. Every other phone is `9000000` + client digit + two digits.

| Login | Last two | spinloyalty (1) | spinscratch (2) | spinonly (3) | spincontrol (4) |
|---|---|---|---|---|---|
| Client admin | 01 | 9000000101 | 9000000201 | 9000000301 | 9000000401 |
| MIS | 02 | 9000000102 | 9000000202 | 9000000302 | 9000000402 |
| NSM | 10 | 9000000110 | 9000000210 | 9000000310 | 9000000410 |
| North ZNM, RSM, ASM, SO | 21–24 | …121–124 | …221–224 | …321–324 | …421–424 |
| North XSR 1, XSR 2 | 25, 26 | …125, 126 | …225, 226 | …325, 326 | …425, 426 |
| South ZNM, RSM, ASM, SO | 31–34 | …131–134 | …231–234 | …331–334 | …431–434 |
| South XSR 1, XSR 2 | 35, 36 | …135, 136 | …235, 236 | …335, 336 | …435, 436 |
| Zonal admin North, South | 40, 41 | …140, 141 | …240, 241 | …340, 341 | none |

Employee codes (for the "Employee code" column of a wheel list) are `<prefix>-<position>-<N or S>`, with prefix `LOY`, `SCR`,
`WHL` or `CTL`: for example `LOY-XSR1-N`, `WHL-ZNM-S`. The top position is `<prefix>-NSM`.

### Outlets and partner logins

| Outlet ID | Partner login | Outlet phone | Sales rep | Tests |
|---|---|---|---|---|
| `LOY-O1` | 9000000151 | 9000000151 | `LOY-XSR1-N` | One login, one outlet |
| `LOY-O2` | 9000000152 | 9000000152 | `LOY-XSR2-N` | One login, two outlets, in two zones |
| `LOY-O3` | 9000000152 | 9000000152 | `LOY-XSR1-S` | (same partner as `LOY-O2`) |
| `LOY-O4` | 9000000153 | 9000000153 | nobody | Linked but not assigned |
| `LOY-O5` | none | 9000000154 | `LOY-XSR1-N` | Registered outlet without an owner or login |
| `CTL-O1` | 9000000451 | 9000000451 | `CTL-XSR1-N` | Client without the wheel |

The scratch-only and wheel-only clients have no outlets: upload a list with mobiles that are not used above. No campaign, gift
or outlet list is seeded. Create them through the app.

## 6. Visitor IP

Switching a campaign on, and every step before sign-in on the campaign link, need a visitor IP stamped by our Cloudflare
worker. Locally the edge stand-in stamps it, so use port **3210**. On port 3200 the browser is refused:

- setup lists "The visitor's IP address cannot be trusted on this site yet…" as a gap;
- the link page answers `VISITOR_IP_MISSING`.

Every browser on this laptop has the same IP, `127.0.0.1`, so all visitors share one set of per-network limits. To act as
several networks (for example in Playwright), go to port 3200 and send your own `x-edge-secret` and `x-edge-client-ip`, reading
the secret from `api/.env` and never writing it in a test. Port 3210 replaces both headers.

## 7. Seed and reset

Seed, or put the seeded logins, switches, team and outlets back (campaigns and other test data stay):

```bash
<W>/api/node_modules/.bin/ts-node --compiler-options '{"module":"CommonJS"}' <W>/api/scripts/seed-spin-local.ts
```

It reads `api/.env` itself and refuses any database other than `gifsy_spin_dev` on `localhost:55432`.

Full reset: stop the API, empty the database, then run the seed again. **This deletes everything in the database named in
`api/.env`, so check that it is `gifsy_spin_dev` first.** Not run yet.

```bash
bash -c 'cd <W>/api && npx prisma migrate reset --force'
```

After new migrations: `bash -c 'cd <W>/api && npx prisma migrate deploy'`.

## 8. Limits

- **File storage is a stand-in** (§3). Lists of files, joined files and resumable uploads are not covered, so
  Sales Import and Help video uploads do not work here.
- **No signed links.** They need a Google login. Only the KYC review Excel export uses them, and its document links come out
  blank. No wheel screen uses them.
- **The stand-ins were tested on their own,** not yet with the full app running.
- **No messages.** OTPs are the fixed one; WhatsApp and SMS are not configured.
- **No approved KYC** is seeded, so the "PAN already approved" shortcut cannot be tested here.
- **Zonal admins** were written straight to the database. Creating one through the Employee Hierarchy page for a client
  without scratch cards needs the separate change P10 in `SPIN-WHEEL-MODULE-PLAN.md`.
- **Parallel-spin tests** (`npm run test:db`) create and delete their own databases and need `WRE_PG_ADMIN_URL`, which is not
  set in this worktree.
- Never point this environment at staging or production.

## 9. When something looks broken

- **A rebuilt API still runs old code:** delete `api/tsconfig.build.tsbuildinfo` before building over an existing `dist`.
- **A page that exists answers 404 on the dev server:** stop it, delete `platform/.next/dev`, start it again. Seen on the two
  pages with two changing parts in the address; `next build` always listed both.
- **The Gifsy site stays on "Loading…":** the dev server refuses its live-reload connection for that two-part host name.
  Production is not affected.
- **Many database tests fail at once with `EADDRINUSE`:** the laptop ran out of network ports. Wait and run them again.

## Race tests (real local Postgres `gifsy_spin_dev` only)

Run from `api/`, one at a time; the tests refuse any other database.

- Spins, choices, claims, pause and close: `npx jest --config ./test/jest-e2e.json spin-play-concurrency --maxWorkers=1 --forceExit` (about 2 minutes)
- Checking, delivery, uploads: `npx jest --config ./test/jest-e2e.json spin-delivery --maxWorkers=1 --forceExit` (about 4 to 6 minutes)

The normal test run does not type-check or run these two files. Run both after changing a constructor of a wheel service.
