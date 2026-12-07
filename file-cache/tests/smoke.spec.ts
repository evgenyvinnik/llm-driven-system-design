import { test, expect, Page } from '@playwright/test';

/**
 * Login helper function
 */
async function login(page: Page, username = 'admin', password = 'password123') {
  await page.goto('/login');
  await page.locator("input[name='username']").first().fill(username);
  await page.locator("input[name='password']").first().fill(password);
  await page.locator("button[type='submit']").first().click();
  // Wait until the app leaves the login page, i.e. the sign-in request completed
  await page.waitForURL((url) => url.pathname !== '/login', { timeout: 15000 });
}

test.describe('file-cache Smoke Tests', () => {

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
    await page.goto('/');
    await page.waitForTimeout(2500);

    // Verify page content loads
    await expect(page.locator('section[aria-label=\'Fleet totals\']')).toBeVisible({ timeout: 10000 });

    // Verify no React error boundary
    await expect(page.locator('text=Something went wrong')).not.toBeVisible();
    await expect(page.locator('text=Error boundary')).not.toBeVisible();
  });

  test('03 objects loads correctly', async ({ page }) => {
    await login(page);
    await page.goto('/objects');
    await page.waitForTimeout(2500);

    // Verify page content loads
    await expect(page.locator('table[aria-label=\'Cache entries\']')).toBeVisible({ timeout: 10000 });

    // Verify no React error boundary
    await expect(page.locator('text=Something went wrong')).not.toBeVisible();
    await expect(page.locator('text=Error boundary')).not.toBeVisible();
  });

  test('04 reads loads correctly', async ({ page }) => {
    await login(page);
    await page.goto('/reads');
    await page.waitForTimeout(2500);

    // Verify page content loads
    await expect(page.locator('table[aria-label=\'Recent reads\']')).toBeVisible({ timeout: 10000 });

    // Verify no React error boundary
    await expect(page.locator('text=Something went wrong')).not.toBeVisible();
    await expect(page.locator('text=Error boundary')).not.toBeVisible();
  });

  test('05 policies loads correctly', async ({ page }) => {
    await login(page);
    await page.goto('/policies');
    await page.waitForTimeout(1500);

    // Verify page content loads
    await expect(page.locator('table[aria-label=\'Policy comparison\']')).toBeVisible({ timeout: 10000 });

    // Verify no React error boundary
    await expect(page.locator('text=Something went wrong')).not.toBeVisible();
    await expect(page.locator('text=Error boundary')).not.toBeVisible();
  });

  test('06 chaos loads correctly', async ({ page }) => {
    await login(page);
    await page.goto('/chaos');
    await page.waitForTimeout(2000);

    // Verify page content loads
    await expect(page.locator('section[aria-label=\'Chaos switches\']')).toBeVisible({ timeout: 10000 });

    // Verify no React error boundary
    await expect(page.locator('text=Something went wrong')).not.toBeVisible();
    await expect(page.locator('text=Error boundary')).not.toBeVisible();
  });

  test('07 namespaces loads correctly', async ({ page }) => {
    await login(page);
    await page.goto('/namespaces');
    await page.waitForTimeout(2000);

    // Verify page content loads
    await expect(page.locator('section[aria-label=\'Namespaces\']')).toBeVisible({ timeout: 10000 });

    // Verify no React error boundary
    await expect(page.locator('text=Something went wrong')).not.toBeVisible();
    await expect(page.locator('text=Error boundary')).not.toBeVisible();
  });

  test('08 alice objects loads correctly', async ({ page }) => {
    await login(page, 'alice', 'password123');
    await page.goto('/objects');
    await page.waitForTimeout(2500);

    // Verify page content loads
    await expect(page.locator('table[aria-label=\'Cache entries\']')).toBeVisible({ timeout: 10000 });

    // Verify no React error boundary
    await expect(page.locator('text=Something went wrong')).not.toBeVisible();
    await expect(page.locator('text=Error boundary')).not.toBeVisible();
  });

  test('09 bob reads loads correctly', async ({ page }) => {
    await login(page, 'bob', 'password123');
    await page.goto('/reads');
    await page.waitForTimeout(2500);

    // Verify page content loads
    await expect(page.locator('table[aria-label=\'Recent reads\']')).toBeVisible({ timeout: 10000 });

    // Verify no React error boundary
    await expect(page.locator('text=Something went wrong')).not.toBeVisible();
    await expect(page.locator('text=Error boundary')).not.toBeVisible();
  });

  test('10 alice namespaces loads correctly', async ({ page }) => {
    await login(page, 'alice', 'password123');
    await page.goto('/namespaces');
    await page.waitForTimeout(1500);

    // Verify page content loads
    await expect(page.locator('section[aria-label=\'Namespaces\']')).toBeVisible({ timeout: 10000 });

    // Verify no React error boundary
    await expect(page.locator('text=Something went wrong')).not.toBeVisible();
    await expect(page.locator('text=Error boundary')).not.toBeVisible();
  });

});
