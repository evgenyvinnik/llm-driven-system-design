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

test.describe('model-distribution Smoke Tests', () => {

  test('01 login loads correctly', async ({ page }) => {
    await page.goto('/login');
    await page.waitForTimeout(500);

    // Verify page content loads
    await expect(page.locator('form')).toBeVisible({ timeout: 10000 });

    // Verify no React error boundary
    await expect(page.locator('text=Something went wrong')).not.toBeVisible();
    await expect(page.locator('text=Error boundary')).not.toBeVisible();
  });

  test('02 dashboard loads correctly', async ({ page }) => {
    await login(page);
    await page.goto('/dashboard');
    await page.waitForTimeout(2500);

    // Verify page content loads
    await expect(page.locator('[data-testid=\'dashboard\']')).toBeVisible({ timeout: 10000 });

    // Verify no React error boundary
    await expect(page.locator('text=Something went wrong')).not.toBeVisible();
    await expect(page.locator('text=Error boundary')).not.toBeVisible();
  });

  test('03 distribution in progress loads correctly', async ({ page }) => {
    await login(page);
    await page.goto('/distributions/v4');
    await page.waitForTimeout(2500);

    // Verify page content loads
    await expect(page.locator('[data-testid=\'distribution\']')).toBeVisible({ timeout: 10000 });

    // Verify no React error boundary
    await expect(page.locator('text=Something went wrong')).not.toBeVisible();
    await expect(page.locator('text=Error boundary')).not.toBeVisible();
  });

  test('04 distribution chaos loads correctly', async ({ page }) => {
    await login(page);
    await page.goto('/distributions/v2');
    await page.waitForTimeout(2500);

    // Verify page content loads
    await expect(page.locator('[data-testid=\'distribution\']')).toBeVisible({ timeout: 10000 });

    // Verify no React error boundary
    await expect(page.locator('text=Something went wrong')).not.toBeVisible();
    await expect(page.locator('text=Error boundary')).not.toBeVisible();
  });

  test('05 forged manifest loads correctly', async ({ page }) => {
    await login(page);
    await page.goto('/distributions/v2.1-hotfix');
    await page.waitForTimeout(2500);

    // Verify page content loads
    await expect(page.locator('[data-testid=\'distribution\']')).toBeVisible({ timeout: 10000 });

    // Verify no React error boundary
    await expect(page.locator('text=Something went wrong')).not.toBeVisible();
    await expect(page.locator('text=Error boundary')).not.toBeVisible();
  });

  test('06 releases loads correctly', async ({ page }) => {
    await login(page);
    await page.goto('/releases');
    await page.waitForTimeout(1500);

    // Verify page content loads
    await expect(page.locator('table[aria-label=\'Releases\']')).toBeVisible({ timeout: 10000 });

    // Verify no React error boundary
    await expect(page.locator('text=Something went wrong')).not.toBeVisible();
    await expect(page.locator('text=Error boundary')).not.toBeVisible();
  });

  test('07 release manifest loads correctly', async ({ page }) => {
    await login(page);
    await page.goto('/releases/v2');
    await page.waitForTimeout(1500);

    // Verify page content loads
    await expect(page.locator('[aria-label=\'Signature check\']')).toBeVisible({ timeout: 10000 });

    // Verify no React error boundary
    await expect(page.locator('text=Something went wrong')).not.toBeVisible();
    await expect(page.locator('text=Error boundary')).not.toBeVisible();
  });

  test('08 rollout halted loads correctly', async ({ page }) => {
    await login(page);
    await page.goto('/rollouts/v3');
    await page.waitForTimeout(2000);

    // Verify page content loads
    await expect(page.locator('[data-halted=\'true\']')).toBeVisible({ timeout: 10000 });

    // Verify no React error boundary
    await expect(page.locator('text=Something went wrong')).not.toBeVisible();
    await expect(page.locator('text=Error boundary')).not.toBeVisible();
  });

  test('09 rollout completed loads correctly', async ({ page }) => {
    await login(page);
    await page.goto('/rollouts/v2');
    await page.waitForTimeout(2000);

    // Verify page content loads
    await expect(page.locator('[aria-label=\'Rollout waves\']')).toBeVisible({ timeout: 10000 });

    // Verify no React error boundary
    await expect(page.locator('text=Something went wrong')).not.toBeVisible();
    await expect(page.locator('text=Error boundary')).not.toBeVisible();
  });

  test('10 rollouts loads correctly', async ({ page }) => {
    await login(page);
    await page.goto('/rollouts');
    await page.waitForTimeout(1500);

    // Verify page content loads
    await expect(page.locator('table[aria-label=\'Rollouts\']')).toBeVisible({ timeout: 10000 });

    // Verify no React error boundary
    await expect(page.locator('text=Something went wrong')).not.toBeVisible();
    await expect(page.locator('text=Error boundary')).not.toBeVisible();
  });

  test('11 experiments loads correctly', async ({ page }) => {
    await login(page);
    await page.goto('/experiments');
    await page.waitForTimeout(2000);

    // Verify page content loads
    await expect(page.locator('[data-testid=\'experiments\']')).toBeVisible({ timeout: 10000 });

    // Verify no React error boundary
    await expect(page.locator('text=Something went wrong')).not.toBeVisible();
    await expect(page.locator('text=Error boundary')).not.toBeVisible();
  });

  test('12 estimator loads correctly', async ({ page }) => {
    await login(page);
    await page.goto('/estimator');
    await page.waitForTimeout(2000);

    // Verify page content loads
    await expect(page.locator('[data-testid=\'estimator\']')).toBeVisible({ timeout: 10000 });

    // Verify no React error boundary
    await expect(page.locator('text=Something went wrong')).not.toBeVisible();
    await expect(page.locator('text=Error boundary')).not.toBeVisible();
  });

  test('13 hosts loads correctly', async ({ page }) => {
    await login(page);
    await page.goto('/hosts');
    await page.waitForTimeout(2500);

    // Verify page content loads
    await expect(page.locator('table[aria-label=\'Hosts\']')).toBeVisible({ timeout: 10000 });

    // Verify no React error boundary
    await expect(page.locator('text=Something went wrong')).not.toBeVisible();
    await expect(page.locator('text=Error boundary')).not.toBeVisible();
  });

  test('14 chaos loads correctly', async ({ page }) => {
    await login(page);
    await page.goto('/chaos');
    await page.waitForTimeout(2000);

    // Verify page content loads
    await expect(page.locator('table[aria-label=\'Host chaos\']')).toBeVisible({ timeout: 10000 });

    // Verify no React error boundary
    await expect(page.locator('text=Something went wrong')).not.toBeVisible();
    await expect(page.locator('text=Error boundary')).not.toBeVisible();
  });

  test('15 distributions loads correctly', async ({ page }) => {
    await login(page);
    await page.goto('/distributions');
    await page.waitForTimeout(1500);

    // Verify page content loads
    await expect(page.locator('table[aria-label=\'Distributions\']')).toBeVisible({ timeout: 10000 });

    // Verify no React error boundary
    await expect(page.locator('text=Something went wrong')).not.toBeVisible();
    await expect(page.locator('text=Error boundary')).not.toBeVisible();
  });

  test('16 viewer cannot act loads correctly', async ({ page }) => {
    await login(page, 'bob', 'password123');
    await page.goto('/rollouts/v3');
    await page.waitForTimeout(2000);

    // Verify page content loads
    await expect(page.locator('[data-halted=\'true\']')).toBeVisible({ timeout: 10000 });

    // Verify no React error boundary
    await expect(page.locator('text=Something went wrong')).not.toBeVisible();
    await expect(page.locator('text=Error boundary')).not.toBeVisible();
  });

});
