# 01 · How we test (read before any task)

You write good production code; this doc is about writing good **tests**, because that's where
new engineers here struggle most. Tests are not an afterthought — in TDD they come first and
**drive** the design.

## The TDD loop (do this every task)

1. **RED** — write the smallest test that expresses the next bit of behavior. Run it. Watch it
   fail *for the right reason* (assertion fails, not "function undefined" forever).
2. **GREEN** — write the least code to make it pass. Ugly is fine here.
3. **REFACTOR** — clean up names/duplication with the test as your safety net. Re-run.
4. Commit. Repeat.

If you didn't see the test fail first, you don't know the test works.

## What makes a good test here

- **Test behavior (the contract), not implementation.** Assert on *what the function returns or
  does*, not on which private steps it took. A good test survives a refactor.
- **AAA shape** — Arrange (inputs/state), Act (call the thing), Assert (one clear expectation).
- **One behavior per test.** Many small `it()`s beat one big one. The name states the behavior:
  `it('credits points to the wallet for each POINTS row', …)`.
- **Cover the edges**: empty input, zero/negative amounts, the error path, the boundary
  (e.g. "row with `awardType: PAYOUT` is NOT credited as points").
- **Deterministic.** No real network, no real clock dependence (inject dates if needed), no
  reliance on test order.

### Good vs bad

```ts
// ❌ Bad: tests implementation detail, brittle, no edge cases
it('works', () => { expect(spy).toHaveBeenCalled(); });

// ✅ Good: states behavior, asserts the contract, names the case
it('returns PENDING_GIFSY after a first approval', () => {
  expect(nextStatusAfterFirstApprove('PENDING_SO_APPROVAL')).toBe('PENDING_GIFSY');
});
it('leaves an unknown status unchanged', () => {
  expect(nextStatusAfterFirstApprove('DRAFT')).toBe('DRAFT');
});
```

## Where tests live (post backend split)

All business logic and all database access live in the **NestJS backend `api/`**; the Next.js frontend `platform/` is
a thin UI over the API and has **no Prisma**. So almost every logic test is a backend test.

| Suite | Runner | Location | Runs |
|---|---|---|---|
| api unit / service | **jest** | `api/src/**/*.spec.ts` (next to the code) | every push (gates + CI) |
| platform UI / helpers | **vitest** (+ React Testing Library) | `platform/src/**/*.test.ts(x)`, `__tests__/` | every push (gates + CI) |
| api real-Postgres | jest (`test/jest-e2e.json`) | `api/test/*.e2e-spec.ts` | before every prod release (`npm run test:db`) |
| end-to-end | Playwright | `platform/e2e/` | by hand, local or staging ([`../../e2e/README.md`](../../e2e/README.md)) |

## The test styles (and when to use each)

1. **Pure-function unit tests** *(preferred — use whenever you can)*. Keep decision logic in pure functions with no
   DB / Nest DI / browser and test inputs → outputs. Backend examples: `api/src/common/kyc-sla-stage.ts` +
   `kyc-sla-stage.spec.ts`, the `*.helper.ts` + `*.helper.spec.ts` pairs. Frontend example: `platform/src/lib/pace.ts` +
   `pace.test.ts`. **Fast, reliable, no mocking.**
   → **Design rule:** when a task touches a service or controller, push the decision into a pure helper and test
   *that*; keep the service a thin caller.
2. **Service tests with mocked dependencies.** When logic can't be separated, build the service with Nest's
   `Test.createTestingModule` and provide fakes for its dependencies — including Prisma:
   ```ts
   const module = await Test.createTestingModule({
     providers: [
       KycService,
       { provide: PrismaService, useValue: mockPrisma },      // jest.fn() per model method used
       { provide: NotificationsService, useValue: mockNotifications },
     ],
   }).compile();
   ```
   (See `api/src/kyc/kyc.service.spec.ts`.) Powerful but brittle — prefer style 1.
3. **Source-read wiring tests** *(frontend "is it wired correctly" checks)*, e.g.
   [`src/app/admin/__tests__/admin-pages-wiring.test.ts`](../../src/app/admin/__tests__/admin-pages-wiring.test.ts):
   read a file's source and assert it calls the right endpoint. Use to lock in wiring — not instead of logic tests.
4. **Real-Postgres tests** (`api/test/*.e2e-spec.ts`) — only for what mocks cannot prove: locking, concurrency and
   transactions on money and auth paths (wallet reversal, refresh race, OTP claim, sales apply, scratch cards). Run
   `cd api && npm run test:db` (one suite: `npm run test:db -- scratch-draw`). Without `WRE_PG_ADMIN_URL` it uses
   PGlite and SKIPS every concurrency case (printed) — not concurrency evidence; with `WRE_PG_ADMIN_URL` pointing at a
   throw-away **local** Postgres it runs for real. Your `DATABASE_URL` is ignored. CI runs them as a required job of
   every prod deploy (`pre-release-db-tests.yml`).

Unit tests never touch a real database — and never point any test at staging/prod (`gifsy-db`).

## Rules that keep suites green on CI (enforced — `RESUME.md` §8 "Tests")

- Anything that appears after a request or an `await`: `findBy…` / `await waitFor` — never a synchronous `getBy…`.
- Never pass a timeout **below** the suite defaults (RTL 15 s, vitest 30 s, jest 30 s); no wall-clock budgets — use fake
  timers, and always restore them.
- Dates relative to `new Date()` — never hardcode a future date.
- Logic-only platform tests (no render / DOM / localStorage) start with `// @vitest-environment node` as the first line.
- No new `describe.skip` / `it.skip`.

## Running tests

```bash
bash scripts/gates.sh                      # from the repo root: the FULL gates before every push (see below)

cd api
npx jest path/to/file.spec.ts              # one api spec
npx jest -t "credits points"               # api tests whose name matches
npm run test:db                            # real-Postgres suites (pre-release)

cd platform
npx vitest run path/to/file.test.ts        # one platform file
npx vitest run -t "credits points"         # platform tests whose name matches
npm run test:watch                         # re-run on change while you work
```

**Gates:** `bash scripts/gates.sh` runs api jest · api `nest build` · platform vitest · platform `tsc --noEmit` with
each command's real exit code (jest/vitest capped at 3 workers, `GATES_WORKERS`). Read the script's exit code /
`GATES:` line — **never a piped exit code** (`npx nest build | tail` always reports 0). The pre-push hook runs it on
code pushes. Detail: [`00-onboarding.md`](00-onboarding.md) §6.

## Per-task testing checklist

- [ ] At least one test fails before the change and passes after.
- [ ] The happy path **and** one edge/error case are covered.
- [ ] Tests assert behavior, not internals; names describe the case.
- [ ] No real network / shared DB / wall clock; deterministic.
- [ ] Money or auth locking changed → the relevant `api/test` real-Postgres suite updated and run.
- [ ] `bash scripts/gates.sh` green (its own exit code) — then verify the flow at runtime with a real login.
