import { test, expect, type APIRequestContext } from '@playwright/test';
import { cookieToken, requestAs } from '../helpers/write';
import { expectNoFabricatedData } from '../helpers/assert';

/**
 * Partner redemption orders read (Stream S3p, Wave 3).
 *
 * Tests: GET /api/rewards/orders renders the partner's own order list.
 *
 * Data-agnostic: in a fresh dev seed there are no orders yet; after
 * redemption-write.e2e.ts runs there is ≥ 1. Both states must pass:
 *   - empty DB  → "No orders yet" empty state, no crash
 *   - ≥ 1 order  → at least one order card renders with a non-empty reward name
 *
 * Endpoint: GET /api/rewards/orders → { success, data: { orders: ApiOrder[] } }
 * FE page:  /partner/rewards/orders
 */

test.describe('@partner orders (read)', () => {
  test('page mounts and renders the heading', async ({ page }) => {
    await page.goto('/partner/rewards/orders');
    await expect(page).toHaveURL(/\/partner\/rewards\/orders/);
    await expect(page.getByRole('heading', { name: /my orders/i })).toBeVisible();
  });

  test('renders own orders from the real API (data-agnostic: empty or populated)', async ({ page }) => {
    await page.goto('/partner/rewards/orders');

    // Wait for the loading spinner to disappear — the page is done when either
    // the empty state or an order card is visible.
    const emptyState = page.getByText('No orders yet');
    const firstOrderCard = page.locator('[class*="rounded-xl"]').filter({ hasText: /pts/i }).first();

    // Either the empty state or at least one order card must be visible.
    await expect(emptyState.or(firstOrderCard)).toBeVisible({ timeout: 10_000 });
  });

  test('order list matches what the API returns (scoped to this partner)', async ({ page }) => {
    await page.goto('/partner/rewards/orders');

    const token = await cookieToken(page);
    const r = await page.request.get('/api/rewards/orders', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(r.ok()).toBe(true);
    const j = await r.json();
    expect(j.success, 'GET /api/rewards/orders must succeed').toBe(true);

    const orders = (j.data?.orders ?? []) as Array<{ id: string; reward: { name: string } }>;

    if (orders.length === 0) {
      // No orders yet — verify the empty state (not a crash or error message).
      await expect(page.getByText('No orders yet')).toBeVisible();
    } else {
      // At least the first order's reward name appears on the page.
      const firstName = orders[0].reward?.name;
      expect(firstName, 'first order must have a reward name').toBeTruthy();
      await expect(page.getByText(firstName, { exact: false }).first()).toBeVisible({ timeout: 8_000 });
    }
  });

  /**
   * Two partners of the SAME tenant each place an order, so there is always something to leak. The test fails (never
   * skips) when either order can't be created or when a list comes back empty.
   * Breaks if RewardsService.listOrders loses `where.partnerId = activePartnerId`, or getOrder / trackOrder lose their
   * `order.partnerId !== activePartnerId` refusal.
   *
   * Writes: one PENDING order per partner (no points move before the OTP is confirmed). A partner's next redeem
   * cancels its previous PENDING order, so these don't pile up. Each redeem sends one OTP to a seeded phone.
   */
  test('API returns only this partner\'s orders (no cross-partner leak)', async () => {
    const me = await requestAs('partner'); // CP001 / seed-cp-1
    const other = await requestAs('partnerApproved'); // CP004 / seed-cp-4
    try {
      const placeOrder = async (who: APIRequestContext, name: string): Promise<string> => {
        const r = await who.post('/api/rewards/redeem', { data: { rewardId: 'seed-rk-1' } });
        expect(r.status(), `${name} must be able to place an order: ${await r.text()}`).toBe(201);
        const id = (await r.json()).data?.orderId as string | undefined;
        expect(id, `${name}: the redeem reply must carry an order id`).toBeTruthy();
        return id!;
      };
      const mine = await placeOrder(me, 'CP001');
      const theirs = await placeOrder(other, 'CP004');

      const listOrders = async (who: APIRequestContext) => {
        const r = await who.get('/api/rewards/orders?limit=100');
        expect(r.status()).toBe(200);
        return ((await r.json()).data?.orders ?? []) as Array<{ id: string; partner?: { id: string } }>;
      };
      for (const [who, partnerId, own, foreign] of [
        [me, 'seed-cp-1', mine, theirs],
        [other, 'seed-cp-4', theirs, mine],
      ] as const) {
        const orders = await listOrders(who);
        const ids = orders.map((o) => o.id);
        expect(ids, `${partnerId} must see its own new order`).toContain(own);
        expect(ids, `${partnerId} must not see the other partner's order`).not.toContain(foreign);
        expect([...new Set(orders.map((o) => o.partner?.id))], 'every listed order names this partner').toEqual([partnerId]);
        // Nor by id.
        expect((await who.get(`/api/rewards/orders/${foreign}`)).status()).toBe(403);
        expect((await who.get(`/api/rewards/orders/${foreign}/track`)).status()).toBe(403);
      }
    } finally {
      await me.dispose();
      await other.dispose();
    }
  });

  test('renders no fabricated demo values (#40)', async ({ page }) => {
    await page.goto('/partner/rewards/orders');
    await expectNoFabricatedData(page);
  });
});
