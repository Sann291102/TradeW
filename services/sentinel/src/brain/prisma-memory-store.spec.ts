/**
 * The memory store under an embedding-model change.
 *
 * On 2026-08-25 NVIDIA retired `nvidia/nv-embedqa-e5-v5`; every embed call then
 * answered 410 Gone. `store()` survived (it already caught the failure and kept
 * the row without a vector) but `search()` threw straight through to its
 * callers. And because rows were tagged with the provider name only
 * (`nvidia-nim`), a new model's vectors would have been compared against the
 * old model's — a cosine between two different embedding spaces.
 *
 * Asserted here, with no database and no network (the convention for this
 * suite): the SQL the store sends and the values bound into it.
 */
import { Prisma } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { ProviderNotAvailableError } from '@tradew/ai-core';
import { PrismaMemoryStore, embeddingTag } from './prisma-memory-store';

const NEW_MODEL = 'nvidia/nemotron-3.5-embed-1b';

function sqlText(q: Prisma.Sql): string {
  return q.strings.join('?');
}

function harness(opts: { embedThrows?: boolean; noEmbedder?: boolean } = {}) {
  const executed: Prisma.Sql[] = [];
  const queried: Prisma.Sql[] = [];
  const prisma = {
    memoryRecord: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        id: 'm-new', ...data, entities: [], tags: [], userId: null, namespace: 'global', confidence: 0.5,
        sourceKind: 'observation', sourceReference: null, sourceProvider: null, staleAfter: null, metadata: null,
        createdAt: new Date(), updatedAt: new Date(),
      })),
      findMany: vi.fn(async () => []),
    },
    memoryRelation: { upsert: vi.fn(), findMany: vi.fn(async () => []) },
    $executeRaw: vi.fn(async (q: Prisma.Sql) => {
      executed.push(q);
      return 1;
    }),
    $queryRaw: vi.fn(async (q: Prisma.Sql) => {
      queried.push(q);
      return [];
    }),
  };
  const embedder = {
    name: 'nvidia-nim',
    model: NEW_MODEL,
    dimensions: 1024,
    embed: vi.fn(async ({ texts }: { texts: string[] }) => {
      if (opts.embedThrows) throw new Error('nvidia-nim embeddings failed: 410 Gone');
      return { embeddings: texts.map(() => new Array(1024).fill(0.01)), dimensions: 1024, servedBy: { provider: 'nvidia-nim', model: NEW_MODEL } };
    }),
    healthCheck: vi.fn(async () => true),
  };
  const providers = {
    getEmbedding: () => {
      if (opts.noEmbedder) {
        throw new ProviderNotAvailableError('embedding', []);
      }
      return embedder;
    },
  };
  const store = new PrismaMemoryStore(prisma as never, providers as never);
  Object.defineProperty(store, 'logger', { value: { warn: vi.fn(), log: vi.fn(), error: vi.fn() } });
  return { store, prisma, embedder, executed, queried };
}

const record = {
  summary: 'NIFTY breakout above prior day high',
  content: 'Observed a range expansion on the 15m chart.',
  source: { kind: 'observation' as const },
  confidence: 0.6,
  tags: [],
  entities: [],
  relatedIds: [],
  userId: null,
  namespace: 'global',
};

describe('embeddingTag', () => {
  it('records provider AND model', () => {
    expect(embeddingTag({ name: 'nvidia-nim', model: NEW_MODEL })).toBe(`nvidia-nim:${NEW_MODEL}`);
  });
  it('falls back to the served model, then to the bare provider name', () => {
    expect(embeddingTag({ name: 'voyage' }, 'voyage-3')).toBe('voyage:voyage-3');
    expect(embeddingTag({ name: 'x' })).toBe('x');
  });
  it('can never equal the legacy tag the retired model wrote', () => {
    expect(embeddingTag({ name: 'nvidia-nim', model: NEW_MODEL })).not.toBe('nvidia-nim');
  });
});

describe('store()', () => {
  it('writes the vector tagged with the new model and its real size', async () => {
    const h = harness();
    await h.store.store(record as never);
    expect(h.executed).toHaveLength(1);
    const q = h.executed[0];
    expect(sqlText(q)).toMatch(/UPDATE "MemoryRecord" SET "embedding"/);
    expect(q.values).toContain(`nvidia-nim:${NEW_MODEL}`);
    expect(q.values).toContain(1024);
  });

  it('keeps the row without a vector when the embedder fails (no throw)', async () => {
    const h = harness({ embedThrows: true });
    await expect(h.store.store(record as never)).resolves.toMatchObject({ id: 'm-new' });
    expect(h.executed).toHaveLength(0);
  });
});

describe('search()', () => {
  it('searches only vectors of the same model and size', async () => {
    const h = harness();
    await h.store.search({ text: 'NIFTY breakout', limit: 5 });
    expect(h.queried).toHaveLength(1);
    const q = h.queried[0];
    expect(sqlText(q)).toMatch(/"embeddingModel" = \?/);
    expect(sqlText(q)).toMatch(/"embeddingDim" = \?/);
    expect(q.values).toContain(`nvidia-nim:${NEW_MODEL}`);
    expect(q.values).toContain(1024);
  });

  it('falls back to text search when the embedder fails, instead of throwing', async () => {
    const h = harness({ embedThrows: true });
    await expect(h.store.search({ text: 'NIFTY breakout', limit: 5 })).resolves.toEqual([]);
    expect(h.queried).toHaveLength(1);
    expect(sqlText(h.queried[0])).toMatch(/ILIKE/);
    expect(sqlText(h.queried[0])).not.toMatch(/<=>/);
  });

  it('still falls back to text search when no embedder is configured', async () => {
    const h = harness({ noEmbedder: true });
    await h.store.search({ text: 'NIFTY', limit: 5 });
    expect(sqlText(h.queried[0])).toMatch(/ILIKE/);
  });
});
