import { expect, test } from '@playwright/test';
import { chooseSystem, node, roster, signIn } from './helpers';

/**
 * The orchestrator network may only say what the API measured.
 *
 * Each assertion compares the page with the server's own roster, read through
 * the same proxy, so the journey holds on any isolated database: an empty one,
 * one with copied telemetry, or one where Sentinel finally reports.
 */

test.beforeEach(async ({ page }) => {
  await signIn(page);
});

for (const system of ['sentinel', 'autonomous']) {
  test(`${system}: draws exactly the registered agents`, async ({ page }) => {
    const agents = await roster(page, system);
    await page.goto('/ai');
    await chooseSystem(page, system);
    await expect(page.getByText(`${agents.length} registered agents`)).toBeVisible();
    for (const a of agents) await expect(node(page, a.label), a.name).toHaveCount(1);
  });
}

test('a system that reported nothing is drawn unmeasured, never idle', async ({ page }) => {
  const agents = await roster(page, 'sentinel');
  const runs = await (await page.request.get('/api/proxy/agents/runs?system=sentinel&hours=24&limit=1')).json();
  await page.goto('/ai');
  await chooseSystem(page, 'sentinel');
  await expect(page.getByText(`${agents.length} registered agents`)).toBeVisible();

  const silent = agents.every((a) => a.transitions24h === 0) && runs.length === 0;
  const banner = page.getByText('No telemetry from any agent in this system for 24 h.');
  if (silent) {
    await expect(banner).toBeVisible();
    for (const a of agents.filter((x) => x.state === 'idle')) {
      await expect(node(page, a.label)).toHaveAttribute('aria-label', /Unknown/);
    }
  } else {
    await expect(banner).toHaveCount(0);
  }
});

test('the inspector opens on the agent that was clicked and shows its wiring', async ({ page }) => {
  const agents = await roster(page, 'autonomous');
  test.skip(agents.length === 0, 'blocked: environment (no autonomous roster)');
  await page.goto('/ai');
  await chooseSystem(page, 'autonomous');
  const target = agents[0];
  await node(page, target.label).click();
  const inspector = page.locator('aside').filter({ hasText: `autonomous/${target.name}` });
  await expect(inspector).toBeVisible();
  await expect(inspector.getByText(target.label, { exact: true })).toBeVisible();
  await expect(inspector.getByText(/^Execution history/i)).toBeVisible();
  await expect(inspector.getByText('Cadence', { exact: true })).toBeVisible();
});

test('no fabricated progress: the network shows no percentage anywhere', async ({ page }) => {
  await page.goto('/ai');
  const network = page.locator('section').filter({ has: page.getByRole('img', { name: 'Agent network' }) });
  await expect(network).toBeVisible();
  await expect(network.getByRole('img', { name: 'Agent network' })).not.toContainText('%');
});

test('the layer-A trigger chain is drawn, including wiring between two non-agent nodes', async ({ page }) => {
  const agents = await roster(page, 'sentinel');
  test.skip(agents.length === 0, 'blocked: environment (no sentinel roster)');
  await page.goto('/ai');
  await chooseSystem(page, 'sentinel');
  for (const id of ['market-watch->si-synthesis', 'reason-route->si-synthesis', 'si-synthesis->orchestrator']) {
    await expect(page.locator(`[data-edge="${id}"]`), id).toHaveCount(1);
  }
  // Layer-A agents hand verdicts to the synthesis service, not to the orchestrator directly.
  await expect(page.locator('[data-edge="market-intelligence->si-synthesis"]')).toHaveCount(1);
  await expect(page.locator('[data-edge="market-intelligence->orchestrator"]')).toHaveCount(0);
});
