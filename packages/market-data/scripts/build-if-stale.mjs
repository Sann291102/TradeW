/**
 * Rebuild `@tradew/market-data`'s `dist/` only when `src/` has changed.
 *
 * ── WHY THIS EXISTS ───────────────────────────────────────────────────────
 *
 * The live-feed bridge is the one consumer of this package that had no such
 * guard, and it is the one that needed it most. `npm run dev:market-data`
 * runs `scripts/live-feed-server.ts` through `ts-node -T` — transpile only.
 * So the bridge gets NO typecheck at startup, and it resolves this package
 * through `main: dist/index.js`, never `src/`.
 *
 * Both halves of that are quiet. Add an export here, start the bridge without
 * rebuilding, and the import is simply `undefined` at runtime: no module
 * error, no type error, nothing at boot. The first call that reaches the new
 * code throws `x is not a function`, inside whichever handler happens to use
 * it — and `tsc --noEmit` and this package's vitest, which both read `src/`,
 * stay green throughout.
 *
 * That is not hypothetical here. The 2026-12-08 fix for a rejected option
 * order added `decideDegradedChain` and called it from the bridge's
 * `/optionchain` fault path — a path that only runs while the Dhan breaker is
 * open. Without this guard the first rate-limit event after an un-rebuilt
 * start would throw inside the very catch block meant to rescue the order,
 * leaving the request hanging: strictly worse than the bug being fixed.
 *
 * `services/api` and `services/sentinel` already learned this lesson, through
 * `@tradew/database` and `@tradew/strategy-core` respectively. This mirrors
 * `packages/strategy-core/scripts/build-if-stale.mjs` deliberately, down to
 * the mtime comparison, so there is one pattern to recognise rather than
 * three.
 *
 * ── WHY IT IS CONDITIONAL ─────────────────────────────────────────────────
 *
 * `npm run start:all` boots several services at once, and an unconditional
 * build on each of their `predev` hooks means concurrent `tsc` runs writing
 * the same `dist/`. A cheap mtime comparison makes it a no-op on effectively
 * every normal boot.
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function newestMtime(paths) {
  let newest = 0;
  for (const p of paths) {
    if (!existsSync(p)) continue;
    const stat = statSync(p);
    if (stat.isDirectory()) {
      for (const entry of readdirSync(p, { withFileTypes: true })) {
        const full = join(p, entry.name);
        newest = Math.max(newest, entry.isDirectory() ? newestMtime([full]) : statSync(full).mtimeMs);
      }
    } else {
      newest = Math.max(newest, stat.mtimeMs);
    }
  }
  return newest;
}

const inputs = [join(PKG_ROOT, 'src'), join(PKG_ROOT, 'tsconfig.json')];
const output = join(PKG_ROOT, 'dist', 'index.js');

const inputTime = newestMtime(inputs);
const outputTime = existsSync(output) ? statSync(output).mtimeMs : 0;

if (outputTime > 0 && outputTime >= inputTime) {
  console.log('[@tradew/market-data] build up to date, skipping.');
  process.exit(0);
}

console.log('[@tradew/market-data] src/ changed since last build — rebuilding dist/.');
const result = spawnSync('npm', ['run', 'build'], { cwd: PKG_ROOT, stdio: 'inherit', shell: true });
process.exit(result.status ?? 1);
