/**
 * Verifies the embedding-model change end to end, against a REAL Postgres and
 * the REAL embedding provider, through the production `PrismaMemoryStore`.
 *
 *   DATABASE_URL=postgresql://…:5435/… npx tsx scripts/verify-embedding-migration.ts
 *
 * Provider settings come from the environment exactly as Sentinel reads them
 * (NVIDIA_NIM_API_KEY, NVIDIA_NIM_EMBEDDING_MODEL, NVIDIA_NIM_EMBEDDING_DIM, …).
 * No key is printed.
 *
 * It writes rows with namespace `embedding-migration-check` only, and REFUSES
 * to run against port 5433 (the shared development database).
 *
 * Checks:
 *   1. the configured model answers and returns vectors of the configured size;
 *   2. `store()` writes a vector tagged provider:model with that size;
 *   3. a legacy row (tagged `nvidia-nim`, as the retired e5 model wrote) is left
 *      exactly as it was and is never returned by vector search;
 *   4. `search()` ranks the semantically closest new row first;
 *   5. with a broken model configured, `store()` keeps the row and `search()`
 *      degrades to text search instead of throwing.
 */
import { Prisma, PrismaClient } from '@prisma/client';
import { createProviderManager, loadProvidersConfigFromEnv } from '@tradew/ai-core';
import { PrismaMemoryStore } from '../src/brain/prisma-memory-store';

const NS = 'embedding-migration-check';
const url = process.env.DATABASE_URL ?? '';
if (!url || /:5433\//.test(url)) {
  console.error('Refusing: set DATABASE_URL to the isolated test database (not port 5433).');
  process.exit(2);
}

let failures = 0;
function check(label: string, ok: boolean, detail = ''): void {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures += 1;
}

async function main(): Promise<void> {
  const prisma = new PrismaClient({ datasources: { db: { url } } });
  await prisma.memoryRecord.deleteMany({ where: { namespace: NS } });

  const config = loadProvidersConfigFromEnv();
  const providers = createProviderManager(config);
  const embedder = providers.getEmbedding();
  console.log(`provider: ${embedder.name}, model: ${embedder.model ?? '?'}, configured size: ${embedder.dimensions}`);

  // 1. The model answers.
  const started = Date.now();
  const probe = await embedder.embed({ texts: ['NIFTY breakout above prior day high'], inputType: 'query' });
  check('model answers', probe.embeddings.length === 1, `${Date.now() - started} ms`);
  check('vector size matches configuration', probe.embeddings[0].length === embedder.dimensions, `${probe.embeddings[0].length}`);

  // 3 (setup). A legacy row exactly as the retired model left them.
  const legacy = await prisma.memoryRecord.create({
    data: { summary: 'legacy NIFTY breakout note', content: 'legacy row', sourceKind: 'observation', namespace: NS },
  });
  const legacyVector = `[${new Array(1024).fill(0).map((_, i) => (i % 7) / 7).join(',')}]`;
  await prisma.$executeRaw(Prisma.sql`
    UPDATE "MemoryRecord" SET "embedding" = ${legacyVector}::vector, "embeddingModel" = 'nvidia-nim', "embeddingDim" = 1024
    WHERE "id" = ${legacy.id}`);

  // 2. store() through the production store.
  const store = new PrismaMemoryStore(prisma as never, providers);
  const base = { source: { kind: 'observation' as const }, confidence: 0.6, tags: [], entities: [], relatedIds: [], userId: null, namespace: NS };
  const breakout = await store.store({ ...base, summary: 'NIFTY breaks out above the prior day high', content: 'Range expansion on rising volume; buyers in control above the previous session high.' } as never);
  await store.store({ ...base, summary: 'Gold drifts lower in a quiet MCX session', content: 'Commodity prices eased with thin participation.' } as never);
  await store.store({ ...base, summary: 'Bank Nifty option chain shows heavy put writing', content: 'Put open interest builds at lower strikes.' } as never);

  const tagged = await prisma.$queryRaw<{ id: string; model: string | null; dim: number | null; dims: number | null }[]>(Prisma.sql`
    SELECT "id", "embeddingModel" AS model, "embeddingDim" AS dim, vector_dims("embedding") AS dims
    FROM "MemoryRecord" WHERE "namespace" = ${NS} AND "id" <> ${legacy.id}`);
  const expectedTag = `${embedder.name}:${embedder.model}`;
  check('store() wrote a vector for every new row', tagged.length === 3 && tagged.every((r) => r.dims === embedder.dimensions), JSON.stringify(tagged.map((r) => r.dims)));
  check('rows tagged provider:model', tagged.every((r) => r.model === expectedTag), expectedTag);

  // 3. Legacy row untouched and excluded.
  const legacyAfter = await prisma.$queryRaw<{ model: string | null; dims: number | null }[]>(Prisma.sql`
    SELECT "embeddingModel" AS model, vector_dims("embedding") AS dims FROM "MemoryRecord" WHERE "id" = ${legacy.id}`);
  check('legacy row left unchanged', legacyAfter[0]?.model === 'nvidia-nim' && legacyAfter[0]?.dims === 1024);

  // 4. search() ranking.
  const hits = await store.search({ text: 'NIFTY breakout above yesterday high', namespace: NS, limit: 4 });
  check('search() returns results', hits.length > 0, `${hits.length} hit(s)`);
  check('closest row ranked first', hits[0]?.record.id === breakout.id, hits.map((h) => `${h.record.summary.slice(0, 24)}=${h.score.toFixed(3)}`).join(' | '));
  check('legacy row never returned by vector search', !hits.some((h) => h.record.id === legacy.id));

  // 5. A broken model: store keeps the row, search degrades instead of throwing.
  const broken = createProviderManager(loadProvidersConfigFromEnv({ ...process.env, NVIDIA_NIM_EMBEDDING_MODEL: 'nvidia/nv-embedqa-e5-v5', NVIDIA_NIM_EMBEDDING_DIM: '' }));
  const brokenStore = new PrismaMemoryStore(prisma as never, broken);
  const kept = await brokenStore.store({ ...base, summary: 'NIFTY breakout kept without a vector', content: 'stored while the embedder fails' } as never);
  const keptRow = await prisma.$queryRaw<{ vec: boolean }[]>(Prisma.sql`SELECT "embedding" IS NULL AS vec FROM "MemoryRecord" WHERE "id" = ${kept.id}`);
  check('failing embedder: row kept without a vector', keptRow[0]?.vec === true);
  let threw = false;
  let fallbackHits = 0;
  try {
    fallbackHits = (await brokenStore.search({ text: 'NIFTY', namespace: NS, limit: 5 })).length;
  } catch {
    threw = true;
  }
  check('failing embedder: search() falls back to text, no throw', !threw && fallbackHits > 0, `${fallbackHits} text hit(s)`);

  await prisma.memoryRecord.deleteMany({ where: { namespace: NS } });
  await prisma.$disconnect();
  console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
