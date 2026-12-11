import { expect, type Page } from '@playwright/test';

export interface RosterAgent {
  name: string;
  label: string;
  state: string;
  transitions24h: number;
}

/** Sign in the way the console's login form does: POST /api/auth/login sets the session cookie. */
export async function signIn(page: Page) {
  const email = process.env.E2E_OPERATOR_EMAIL;
  const password = process.env.E2E_OPERATOR_PASSWORD;
  if (!email || !password) throw new Error('Set E2E_OPERATOR_EMAIL and E2E_OPERATOR_PASSWORD (a throwaway operator on the isolated DB).');
  await page.goto('/login');
  const res = await page.request.post('/api/auth/login', { data: { email, password } });
  expect(res.status(), 'operator login').toBe(200);
}

/** The server's roster, through the same proxy the page uses. This is the source of truth the canvas must match. */
export async function roster(page: Page, system: string): Promise<RosterAgent[]> {
  const res = await page.request.get(`/api/proxy/agents/states?system=${system}`);
  expect(res.ok(), `roster for ${system}`).toBe(true);
  return res.json();
}

export async function chooseSystem(page: Page, value: string) {
  await page.locator('select').filter({ has: page.locator(`option[value="${value}"]`) }).selectOption(value);
}

/** Node `aria-label`s are "<label>: <status line>". */
export function node(page: Page, label: string) {
  return page.locator(`[data-node][aria-label^="${label.replace(/"/g, '\\"')}:"]`);
}
