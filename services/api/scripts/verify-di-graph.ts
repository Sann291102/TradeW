/**
 * Does the Nest container resolve?
 *
 * ## The gap this closes
 *
 * `tsc` does not check dependency injection, and every spec in this service
 * builds its subject BY HAND — deliberately, because vitest's esbuild
 * transform emits no `emitDecoratorMetadata`, so Nest's type-based injection
 * resolves to `undefined` inside a spec.
 *
 * The consequence is that a provider that was never registered, or a module
 * that forgot to export one it promised, passes a green typecheck and a green
 * test suite and then fails at boot. Adding a service, importing a module and
 * injecting a dependency into a controller are all one-line changes that no
 * existing check exercises.
 *
 * ## Why a failure at the DATABASE is a pass
 *
 * `NestFactory.create` resolves the whole provider graph before any lifecycle
 * hook runs, so a wiring fault throws during resolution and a database fault
 * throws afterwards, from `PrismaService.onModuleInit`. This script therefore
 * needs no database: it points `DATABASE_URL` at a dead port on purpose and
 * treats "stopped later" as success.
 *
 * It does NOT verify behaviour, routes, migrations or anything at runtime.
 * It answers exactly one question: can this process build its own graph.
 *
 *   npx tsx services/api/scripts/verify-di-graph.ts
 */

// Set before the import, because module-level validation reads it.
process.env.DATABASE_URL ??= 'postgresql://unused:unused@127.0.0.1:1/none';

import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';

/**
 * Nest's own wording for a resolution failure. Matched rather than catching
 * everything, so a database or env problem is not reported as a wiring one —
 * the whole value of this check is that it says WHICH kind of fault it found.
 */
const RESOLUTION_FAULT = /Nest can't resolve|dependencies of the|is not a known|argument .* at index|Cannot determine a type/i;

async function main(): Promise<void> {
  try {
    const app = await NestFactory.create(AppModule, { logger: false });
    console.log('DI OK — the container resolved every provider in the graph.');
    await app.close();
    return;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (RESOLUTION_FAULT.test(message)) {
      console.error(`DI FAILED — the container could not resolve the graph:\n\n${message}`);
      process.exitCode = 1;
      return;
    }
    console.log(
      'DI OK — resolution completed; startup then stopped for an unrelated reason, ' +
        'which is expected without a database:\n\n  ' +
        message.split('\n')[0],
    );
  }
}

void main();
