import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { COMPONENTS, PROCESSES, ROSTER_DISPLAY, componentForAgent, connectionById, gateIsOn } from '@tradew/ai-core';

/**
 * Pins the component registry to the code. Each test reads the SOURCE, not a
 * list someone maintains, so a new loop, agent or perceptor that is not
 * registered fails here instead of running unseen in the console.
 */
const ROOT = resolve(__dirname, '../../../..');

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (entry === 'node_modules' || entry === 'dist') continue;
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.ts$/.test(entry) && !/\.(spec|test)\.ts$/.test(entry)) out.push(full);
  }
  return out;
}
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');

describe('component registry ↔ code', () => {
  it('has unique ids and only known processes', () => {
    const ids = COMPONENTS.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    const processes = new Set(PROCESSES.map((p) => p.id));
    for (const c of COMPONENTS) expect(processes.has(c.process), c.id).toBe(true);
  });

  it('every component names a source file that exists', () => {
    const missing = COMPONENTS.filter((c) => !existsSync(join(ROOT, c.source))).map((c) => `${c.id} → ${c.source}`);
    expect(missing).toEqual([]);
  });

  it('every lease-guarded job in services/api is registered', () => {
    const jobs = new Set<string>();
    for (const file of walk(join(ROOT, 'services/api/src'))) {
      const src = readFileSync(file, 'utf8');
      // `const X_JOB = 'name'` and direct `register('name')` calls.
      for (const m of src.matchAll(/const [A-Z_]*JOB[A-Z_]* = '([a-z0-9-]+)'/g)) jobs.add(m[1]);
      for (const m of src.matchAll(/leader\.register\('([a-z0-9-]+)'\)/g)) jobs.add(m[1]);
    }
    const registered = new Set(COMPONENTS.map((c) => c.telemetry.leaseJob).filter(Boolean));
    expect([...jobs].filter((j) => !registered.has(j)).sort()).toEqual([]);
  });

  it('the sentinel-py lease job is registered', () => {
    const src = read('services/sentinel-py/app/watch/poller.py');
    const job = /SWEEP_JOB_NAME\s*=\s*"([a-z0-9-]+)"/.exec(src)?.[1] ?? /JobLease\("([a-z0-9-]+)"\)/.exec(src)?.[1];
    expect(job).toBeTruthy();
    expect(COMPONENTS.some((c) => c.telemetry.leaseJob === job)).toBe(true);
  });

  it('every agent name Sentinel emits telemetry under is registered', () => {
    const names = new Set<string>();
    for (const file of walk(join(ROOT, 'services/sentinel/src'))) {
      const src = readFileSync(file, 'utf8');
      for (const m of src.matchAll(/trackAgent\(\s*'([a-z-]+)'/g)) names.add(m[1]);
      for (const m of src.matchAll(/emitAgentActivity\(\s*'([a-z-]+)'/g)) names.add(m[1]);
    }
    const union = /export type AgentId =([\s\S]*?);/.exec(read('services/sentinel/src/sentinel-intelligence/types.ts'))?.[1] ?? '';
    for (const m of union.matchAll(/'([a-z-]+)'/g)) names.add(m[1]);
    expect(names.size).toBeGreaterThan(10);
    expect([...names].filter((n) => !componentForAgent('sentinel', n)).sort()).toEqual([]);
  });

  it('every agent name the autonomous brain emits is registered', () => {
    const names = new Set<string>();
    for (const file of [...walk(join(ROOT, 'services/api/src/autonomous')), join(ROOT, 'services/api/src/paper-execution/execution-ownership.ts')]) {
      for (const m of readFileSync(file, 'utf8').matchAll(/_AGENT = '([a-z-]+)'/g)) names.add(m[1]);
    }
    expect(names.size).toBe(3);
    expect([...names].filter((n) => !componentForAgent('autonomous', n))).toEqual([]);
  });

  it('every cognition perceptor id is registered', () => {
    const ids = new Set<string>();
    for (const file of walk(join(ROOT, 'services/api/src/cognition'))) {
      for (const m of readFileSync(file, 'utf8').matchAll(/id: '([a-z]+\.[a-z.-]+)'/g)) ids.add(m[1]);
    }
    expect(ids.size).toBe(17);
    const registered = new Set(COMPONENTS.map((c) => c.telemetry.perceptorId).filter(Boolean));
    expect([...ids].filter((i) => !registered.has(i)).sort()).toEqual([]);
  });

  it('every emitHeartbeat id in the code is a registered component', () => {
    const ids = new Set<string>();
    for (const dir of ['services/api/src', 'services/sentinel/src', 'services/tradew-ai/src']) {
      for (const file of walk(join(ROOT, dir))) {
        for (const m of readFileSync(file, 'utf8').matchAll(/emitHeartbeat\(\s*'([a-z0-9.-]+)'/g)) ids.add(m[1]);
      }
    }
    expect(ids.size).toBeGreaterThan(5);
    const known = new Set(COMPONENTS.map((c) => c.id));
    expect([...ids].filter((i) => !known.has(i)).sort()).toEqual([]);
  });

  it('every connection id recorded in code is a registered connection', () => {
    const ids = new Set<string>();
    for (const dir of ['services/api/src', 'services/sentinel/src', 'services/tradew-ai/src']) {
      for (const file of walk(join(ROOT, dir))) {
        for (const m of readFileSync(file, 'utf8').matchAll(/(?:withEdge|recordEdge)\(\s*'([^']+)'/g)) ids.add(m[1]);
      }
    }
    const py = read('services/sentinel-py/app/market/feed.py');
    for (const m of py.matchAll(/_EDGE = "([^"]+)"/g)) ids.add(m[1]);
    expect(ids.size).toBeGreaterThan(6);
    expect([...ids].filter((i) => !connectionById(i)).sort()).toEqual([]);
  });

  it('the admin agent roster keeps the labels the network screen has always shown', () => {
    const agents = COMPONENTS.filter((c) => c.telemetry.system && c.telemetry.agent).map((c) => `${c.telemetry.system}|${c.telemetry.agent}`);
    expect(agents.filter((k) => !ROSTER_DISPLAY[k])).toEqual([]);
    expect(Object.keys(ROSTER_DISPLAY).filter((k) => !agents.includes(k))).toEqual([]);
  });

  it('every component answers the five operator questions', () => {
    for (const c of COMPONENTS) {
      expect(c.responsibilities.length, c.id).toBeGreaterThan(0);
      expect(typeof c.analysesMarket, c.id).toBe('boolean');
      expect(Array.isArray(c.marketData), c.id).toBe(true);
      // findings and decisionPath may be null, but must be stated.
      expect(c.findings === null || typeof c.findings === 'string', c.id).toBe(true);
      expect(c.decisionPath === null || typeof c.decisionPath === 'string', c.id).toBe(true);
    }
  });

  it('a multi-value switch is read by value, not as a boolean', () => {
    const ceo = { env: 'TRADER_CEO_MODE', defaultOn: true, offValues: ['off'] };
    const activeOnly = { env: 'TRADER_CEO_MODE', defaultOn: false, onValues: ['active'] };
    expect(gateIsOn(ceo, {})).toBe(true);
    expect(gateIsOn(ceo, { TRADER_CEO_MODE: 'shadow' })).toBe(true);
    expect(gateIsOn(ceo, { TRADER_CEO_MODE: 'OFF' })).toBe(false);
    expect(gateIsOn(activeOnly, {})).toBe(false);
    expect(gateIsOn(activeOnly, { TRADER_CEO_MODE: 'shadow' })).toBe(false);
    expect(gateIsOn(activeOnly, { TRADER_CEO_MODE: 'active' })).toBe(true);
    expect(gateIsOn({ env: 'X', defaultOn: false }, { X: 'true' })).toBe(true);
  });
});
