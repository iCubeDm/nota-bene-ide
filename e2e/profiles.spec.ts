import { expect, test } from '@playwright/test';

// Issue 776: profiles from an agent's page (`/a/<id>/`, where a window lives), not only from the server's home. Tagged
// @ask: its fixture has one other test, which does not look at the project list, so a second profile here changes nothing
// for the rest.
test('an agent page creates a profile; its chip and the Profile menu show with two @ask', async ({ page }) => {
  await page.goto('');
  await page.locator('#settingsBtn').click();
  await page.locator('#allSettings').click();
  await page.getByRole('button', { name: '+ New profile' }).click();
  await page.getByRole('dialog').getByRole('textbox', { name: 'Name' }).fill('Work');
  await page.getByRole('dialog').getByRole('button', { name: 'Create' }).click();
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(page.getByText('Work', { exact: true }).first()).toBeVisible();
  // the window's own profile in the header, then a Profile menu on its row in the project list
  await expect(page.locator('[data-chip]')).toHaveText(/Personal$/);
  await page.locator('#proj').click();
  await page.getByRole('button', { name: /^Profile of / }).first().click();
  await expect(page.getByRole('menuitemradio', { name: /Work$/ })).toBeVisible();
  await expect(page.getByRole('menuitemradio', { name: /Personal$/ })).toHaveAttribute('aria-checked', 'true');
});
