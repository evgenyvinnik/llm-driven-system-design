import { test, expect, Page } from '@playwright/test';

/**
 * Login helper function
 */
async function login(page: Page, username = 'alice', password = 'password123') {
  await page.goto('/login');
  await page.locator("input[name='username']").first().fill(username);
  await page.locator("input[name='password']").first().fill(password);
  await page.locator("button[type='submit']").first().click();
  // Wait until the app leaves the login page, i.e. the sign-in request completed
  await page.waitForURL((url) => url.pathname !== '/login', { timeout: 15000 });
}

test.describe('online-chess Smoke Tests', () => {

  test('01 login loads correctly', async ({ page }) => {
    await page.goto('/login');
    await page.waitForTimeout(500);

    // Verify page content loads
    await expect(page.locator('form')).toBeVisible({ timeout: 10000 });

    // Verify no React error boundary
    await expect(page.locator('text=Something went wrong')).not.toBeVisible();
    await expect(page.locator('text=Error boundary')).not.toBeVisible();
  });

  test('02 lobby seek widening loads correctly', async ({ page }) => {
    await login(page, 'carol', 'password123');
    await page.goto('/lobby');
    await page.waitForTimeout(1500);

    // Verify page content loads
    await expect(page.locator('[data-testid=\'seek-range\']')).toBeVisible({ timeout: 10000 });

    // Verify no React error boundary
    await expect(page.locator('text=Something went wrong')).not.toBeVisible();
    await expect(page.locator('text=Error boundary')).not.toBeVisible();
  });

  test('03 spectator delay loads correctly', async ({ page }) => {
    await login(page, 'carol', 'password123');
    await page.goto('/watch/g_demo_exhibition');
    await page.waitForTimeout(3000);

    // Verify page content loads
    await expect(page.locator('[data-testid=\'delay-badge\']')).toBeVisible({ timeout: 10000 });

    // Verify no React error boundary
    await expect(page.locator('text=Something went wrong')).not.toBeVisible();
    await expect(page.locator('text=Error boundary')).not.toBeVisible();
  });

  test('04 game live alice loads correctly', async ({ page }) => {
    await login(page);
    await page.goto('/play/g_demo_live');
    await page.waitForTimeout(2500);

    // Verify page content loads
    await expect(page.locator('svg[aria-label=\'Chess board\']')).toBeVisible({ timeout: 10000 });

    // Verify no React error boundary
    await expect(page.locator('text=Something went wrong')).not.toBeVisible();
    await expect(page.locator('text=Error boundary')).not.toBeVisible();
  });

  test('05 archive loads correctly', async ({ page }) => {
    await login(page);
    await page.goto('/archive');
    await page.waitForTimeout(1000);

    // Verify page content loads
    await expect(page.locator('table[aria-label=\'Finished games\']')).toBeVisible({ timeout: 10000 });

    // Verify no React error boundary
    await expect(page.locator('text=Something went wrong')).not.toBeVisible();
    await expect(page.locator('text=Error boundary')).not.toBeVisible();
  });

  test('06 replay checkmate loads correctly', async ({ page }) => {
    await login(page);
    await page.goto('/archive/g_seed_mate?ply=7');
    await page.waitForTimeout(1000);

    // Verify page content loads
    await expect(page.locator('[aria-label=\'Replay controls\']')).toBeVisible({ timeout: 10000 });

    // Verify no React error boundary
    await expect(page.locator('text=Something went wrong')).not.toBeVisible();
    await expect(page.locator('text=Error boundary')).not.toBeVisible();
  });

  test('07 replay flag insufficient loads correctly', async ({ page }) => {
    await login(page);
    await page.goto('/archive/g_seed_flag_draw');
    await page.waitForTimeout(1000);

    // Verify page content loads
    await expect(page.locator('[aria-label=\'Replay controls\']')).toBeVisible({ timeout: 10000 });

    // Verify no React error boundary
    await expect(page.locator('text=Something went wrong')).not.toBeVisible();
    await expect(page.locator('text=Error boundary')).not.toBeVisible();
  });

  test('08 replay stalemate loads correctly', async ({ page }) => {
    await login(page);
    await page.goto('/archive/g_seed_stalemate');
    await page.waitForTimeout(1000);

    // Verify page content loads
    await expect(page.locator('[aria-label=\'Replay controls\']')).toBeVisible({ timeout: 10000 });

    // Verify no React error boundary
    await expect(page.locator('text=Something went wrong')).not.toBeVisible();
    await expect(page.locator('text=Error boundary')).not.toBeVisible();
  });

  test('09 profile ratings loads correctly', async ({ page }) => {
    await login(page);
    await page.goto('/profile/alice');
    await page.waitForTimeout(1000);

    // Verify page content loads
    await expect(page.locator('svg[aria-label=\'Rating history\']')).toBeVisible({ timeout: 10000 });

    // Verify no React error boundary
    await expect(page.locator('text=Something went wrong')).not.toBeVisible();
    await expect(page.locator('text=Error boundary')).not.toBeVisible();
  });

  test('10 game live bob loads correctly', async ({ page }) => {
    await login(page, 'bob', 'password123');
    await page.goto('/play/g_demo_live');
    await page.waitForTimeout(2500);

    // Verify page content loads
    await expect(page.locator('svg[aria-label=\'Chess board\']')).toBeVisible({ timeout: 10000 });

    // Verify no React error boundary
    await expect(page.locator('text=Something went wrong')).not.toBeVisible();
    await expect(page.locator('text=Error boundary')).not.toBeVisible();
  });

  test('11 admin after failover loads correctly', async ({ page }) => {
    await login(page, 'admin', 'password123');
    await page.goto('/admin');
    await page.waitForTimeout(1500);

    // Verify page content loads
    await expect(page.locator('table[aria-label=\'Failovers\']')).toBeVisible({ timeout: 10000 });

    // Verify no React error boundary
    await expect(page.locator('text=Something went wrong')).not.toBeVisible();
    await expect(page.locator('text=Error boundary')).not.toBeVisible();
  });

});
