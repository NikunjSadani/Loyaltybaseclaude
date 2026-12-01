# Scratch cards — release notes (things to do at release, beyond a normal deploy)

## 1. Edge worker forwards the real client IP (⚠️ PLATFORM-WIDE, owner-approved 2026-11-30)

**What changed.** `cloudflare-worker/worker.js` (the `gifsy-proxy` worker in front of every `*.gifsy.in` host —
all tenants, prod and staging, frontends and `api.*` hosts) now, on every forwarded request:

- deletes any client-sent `x-edge-client-ip` and `x-edge-secret` (a client can never smuggle either through);
- when its `EDGE_SECRET` secret is bound: sets `x-edge-secret` (unchanged behaviour) **and** sets
  `x-edge-client-ip` to the value of `cf-connecting-ip` (new);
- when `EDGE_SECRET` is not bound: sets neither (fail closed — the API keeps per-IP limits off);
- everything else (routing, `x-forwarded-host/proto`, stripping `cf-*`, Location rewrite) is unchanged.

The API (`api/src/scratch/public/scratch-public-limits.ts` → `trustedClientIp`) uses `x-edge-client-ip` for the
scratch public page's per-IP limits ONLY when `x-edge-secret` equals the API's own `EDGE_SECRET`. The headers pass
through the Next frontend unchanged (`platform/src/proxy.ts` copies all request headers and does not strip
`x-edge-*`; the `/api/*` rewrite proxies all request headers), so no frontend change is needed.

### Secrets — ONE value, shared

- **Worker:** `EDGE_SECRET` is **already bound** as a worker secret (A-DOMAIN S1, 256-bit) — nothing new to set.
  One worker serves prod AND staging, so there is ONE value for both environments. Only if it is ever rotated:
  `npx wrangler secret put EDGE_SECRET` (from `cloudflare-worker/`), and then the same value everywhere below.
- **Frontends:** already get the same value from the GitHub Actions secret `EDGE_SECRET` (`deploy-staging.yml` /
  `deploy.yml`, frontend `--set-env-vars`).
- **API (NEW):** `gifsy-api-staging` and `gifsy-api` need `EDGE_SECRET` = **that same value**. The API deploy steps
  use `--set-env-vars`, which REPLACES the whole env on every CI deploy, so a manual `gcloud run services update`
  would be wiped by the next deploy. Add it in the workflows instead: append `,EDGE_SECRET=${{ secrets.EDGE_SECRET }}`
  to the API `--set-env-vars` in `.github/workflows/deploy-staging.yml` (gifsy-api-staging) and
  `.github/workflows/deploy.yml` (gifsy-api) — the frontend lines already do exactly this.
  (Not yet done on this branch — workflow edit needs the owner's OK.)

### Deploy order

1. API with `EDGE_SECRET` (staging via develop; prod via the cutover). Safe alone: the worker already stamps
   `x-edge-secret`; with no `x-edge-client-ip` yet, per-IP limits just stay off.
2. Worker (manual, owner's go): `npx wrangler deploy` from `cloudflare-worker/`. Safe alone too: an API without
   `EDGE_SECRET` ignores the new header.

### Verify

1. API boot log (staging, then prod): the warning
   `[scratch-public] EDGE_SECRET is not set on the API — per-client-IP limits … are INACTIVE` is **gone**.
   (This proves the env is set, NOT that it matches the worker — step 2 proves the match.)
2. Staging runtime: from one machine, open a made-up link 21 times —
   `for i in $(seq 1 21); do curl -s -o /dev/null -w "%{http_code}\n" https://uat-<tenant>.gifsy.in/api/public/scratch/not-a-real-token-$i; done`
   → the first 20 answer the normal "link does not work" status, the 21st answers **429** (WRONG_TOKEN_PER_IP =
   20 per 10 min). Then open a real link from a DIFFERENT network (phone on mobile data) → still works (the bucket
   is per IP, not shared). Limits are per API instance, so with several instances the 429 can arrive a bit later.
   If no 429 ever arrives → the API and worker values differ (or the worker isn't deployed).
3. Existing behaviour unchanged: tenant sites load, login works, `api.*` hosts answer.

### Rollback

- Worker: `npx wrangler rollback` (or redeploy the previous `worker.js`) — the API then sees no client IP and per-IP
  limits go back to off (the API logs ONE warning per process: correct x-edge-secret but no x-edge-client-ip);
  per-link limits stay. A mismatched EDGE_SECRET between worker and API also logs one warning per process.
- API: remove `EDGE_SECRET` from the API `--set-env-vars` and redeploy — per-IP limits off, boot warning returns.
  (Do NOT remove/rotate the worker secret or the GitHub secret to roll back — the frontends use it for tenant
  host trust.)

### Tests

- `cd platform && npx vitest run src/__tests__/cloudflare-worker.test.ts` — routing/header suite plus client-IP
  forwarding (spoofs stripped, real IP forwarded, missing/empty secret → neither header); in the platform gate.
  (The former `cloudflare-worker/worker.test.mjs` was ported here and deleted.)
- `cd api && npx jest src/scratch/public` — includes `scratch-public-limits.spec.ts`: edge-secret mismatch and
  missing client-IP each log ONE warning per process (no secret value printed); EDGE_SECRET unset keeps the boot warning.
