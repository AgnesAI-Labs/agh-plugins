# Authoring Playwright tests from MCP
**Plan** → **Explore** (`browser_navigate`+`browser_snapshot`) → **Locators** (role+name > `getByLabel`/`getByPlaceholder` > `getByTestId` > `getByText` > CSS; never hashed classes/MCP refs `e3`) → **Write** (1 flow/test, outcome assertions, no `waitForTimeout`) → **Heal** (repro in MCP, re-snapshot).
```ts
import { test, expect } from '@playwright/test'
test('signs in', async ({ page }) => {
  await page.goto('/login')
  await page.getByRole('textbox', { name: 'Email' }).fill('user@example.com')
  await page.getByRole('textbox', { name: 'Password' }).fill('password123')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible()
})
```
Avoid MCP refs, random/timestamps, live 3rd-party calls (stub via `page.route`, see [request-mocking.md](request-mocking.md)).
