# TradeW

A modular trading platform for Indian markets: live market data, paper-trading order management, and AI systems that explain and watch rather than act. This repository holds the program only — documentation, notes and agent definitions are kept outside it.

[![Node.js](https://img.shields.io/badge/Node.js-20+-339933?logo=node.js)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript)](https://www.typescriptlang.org/)
[![NestJS](https://img.shields.io/badge/NestJS-10-E0234E?logo=nestjs)](https://nestjs.com/)
[![Next.js](https://img.shields.io/badge/Next.js-16-000000?logo=nextdotjs)](https://nextjs.org/)
[![React](https://img.shields.io/badge/React-19-61DAFB?logo=react)](https://react.dev/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16%20+%20pgvector-336791?logo=postgresql)](https://www.postgresql.org/)

---

## Table of contents

- [What TradeW is](#what-tradew-is)
- [Architecture](#architecture)
- [Repository layout](#repository-layout)
- [Technology stack](#technology-stack)
- [AI and retrieval](#ai-and-retrieval)
- [Quick start](#quick-start)
- [Running the stack](#running-the-stack)
- [Database](#database)
- [Tests and CI](#tests-and-ci)
- [Security](#security)
- [Billing](#billing)
- [Licence](#licence)

---

## What TradeW is

Three principles shape every part of this codebase:

1. **Platform, not advice.** TradeW explains and surfaces; it never directs trades. The AI layers analyse, summarise and reflect — they do not initiate orders.
2. **Evidence over assertion.** Retrieval results carry their source and confidence; the Sentinel services log what they observed and why.
3. **Separation of concerns.** The core platform (markets, orders, portfolios) runs independently of the AI research service and of the Sentinel safety nets — separate runtimes, one product surface.

Order execution is simulated. The paper-trading OMS in `services/api/src/sim` covers the full lifecycle — equities, F&O, per-strike option premiums, margin simulation (MIS/CNC/NRML), fill matching, positions and P&L — against real market data. No live broker order is placed anywhere in this repository.

---

## Architecture

```
                    ┌──────────────┐     ┌──────────────┐
                    │  apps/web    │     │ apps/admin   │
                    │  Next.js 16  │     │  Next.js 16  │
                    │   :3000      │     │   :3001      │
                    └──────┬───────┘     └──────┬───────┘
                           │                    │
                           └────────┬───────────┘
                                    ▼
                         ┌─────────────────────┐
                         │   services/api      │  NestJS 10, :4000
                         │   auth · OMS · AI   │  the main browser surface
                         │   billing · admin   │
                         └──┬────────┬─────────┘
            ┌───────────────┘        └──────────────┬──────────────────┐
            ▼                                       ▼                  ▼
┌────────────────────────┐          ┌────────────────────────┐  ┌──────────────┐
│ services/market-data   │          │ services/sentinel      │  │ sentinel-py  │
│ NestJS ingestor +      │          │ NestJS, :4010          │  │ FastAPI      │
│ live feed bridge :4600 │          │ intelligence · brain   │  │ :4011        │
└────────────┬───────────┘          └───────────┬────────────┘  └──────┬───────┘
             │                                  │                      │
             └──────────────┬───────────────────┴──────────────────────┘
                            ▼
                 ┌────────────────────────┐      ┌────────────────────────┐
                 │ PostgreSQL 16 :5433    │      │ services/company-data  │
                 │ Prisma · pgvector      │◄─────│ filings ingestion      │
                 └────────────────────────┘      └────────────────────────┘
```

`services/api` carries almost all browser traffic. The one exception is the live feed bridge: `apps/web/src/lib/dhanLiveFeed.ts` and the quote hooks read `NEXT_PUBLIC_DHAN_LIVE_URL` (`:4600`) from the client, falling back to a same-origin `/feed` path when it is unset.

`services/sentinel` (`service-token-guard`) and `services/sentinel-py` (`app/core/auth.py`) accept only requests carrying a shared service token and are not routed publicly. `services/company-data` is an ingestion runtime that claims work per job row; nothing in `apps/*` reaches it.

---

## Repository layout

```
apps/
  web/            Next.js 16 trader application (:3000)
  admin/          Next.js 16 operator console (:3001), token-gated
services/
  api/            NestJS 10 — auth, paper-trading OMS, AI assistant, billing, admin endpoints (:4000)
  market-data/    NestJS quote ingestor plus the standalone live feed bridge (:4600)
  sentinel/       NestJS — intelligence agents, knowledge index, backtest engine, ontology (:4010)
  sentinel-py/    FastAPI — personal strategy watcher, alert-only, places no orders (:4011)
  tradew-ai/      NestJS — the conversation brain behind the assistant, called only by services/api
  company-data/   NestJS — exchange-filing ingestion, claimed per job row, never reached by apps/*
packages/
  types/          shared TypeScript contracts
  database/       Prisma schema, migrations, credential encryption at rest
  ai-core/        provider manager, memory, cognition primitives
  market-data/    provider and feed contracts, the Dhan adapter, ingestion primitives
  strategy-core/  strategy rules and setup decisions
  ui/             design-system tokens, motion and primitives; no separate build step
infra/
  docker/         docker-compose for local Postgres and the production stack
  azure/          Bicep templates
  terraform/      cloud infrastructure
scripts/          preflight, dev helpers, load tests
tests/            cross-service end-to-end suites
```

Five workspaces are consumed through their built `dist/`, so a clean checkout builds them in dependency order from the root `postinstall`: `@tradew/types`, `@tradew/database`, `@tradew/ai-core`, `@tradew/market-data`, `@tradew/strategy-core`.

---

## Technology stack

| Layer | Choice |
|---|---|
| Language | TypeScript 5.7 across the monorepo; Python 3.11+ for `services/sentinel-py` |
| Runtime | Node.js 20+ |
| Frontend | Next.js 16 (App Router), React 19 |
| Backend | NestJS 10 |
| Python service | FastAPI |
| Database | PostgreSQL 16 with the `vector` extension |
| ORM | Prisma 5 |
| Vector store | pgvector on the same Postgres — no external vector database |
| Keyword search | in-process BM25 over the learned corpus |
| LLM providers | pluggable through `@tradew/ai-core`: Anthropic, plus any OpenAI-compatible endpoint (OpenAI, NVIDIA NIM, Ollama) |
| Embeddings | Voyage, or an OpenAI-compatible embedding endpoint |
| Web research | Tavily (primary), Brave, Anthropic web search, Firecrawl |
| Market data | Dhan — real quotes, chart history, option chains |
| Charts | TradingView |
| Auth | JWT (HS256, 15-minute access) with rotating refresh tokens |
| Billing | Stripe Checkout, webhook-fulfilled |
| Tests | Vitest (TypeScript), pytest (Python) |
| CI | GitHub Actions |
| Packaging | Docker, docker-compose |

---

## AI and retrieval

The intelligence layer is built in-house on small primitives rather than assembled from a framework:

- **Providers** — `packages/ai-core/src/providers/factory.ts` builds a provider manager from the environment and resolves each capability by a configurable preference order (`AI_RESEARCH_ORDER` and friends), so a missing key degrades to the next provider instead of failing.
- **Memory and retrieval** — `MemoryRecord` embeddings live in pgvector; similarity search uses pgvector's `<=>` cosine-distance operator through raw SQL, since Prisma does not model vector columns.
- **Lexical search** — `services/sentinel/.../knowledge/knowledge-index.service.ts` keeps a BM25 index (`k1 = 1.4`, `b = 0.75`) over every learned chunk, scored and then weighted by corpus tier. It complements the vector store rather than replacing it.
- **LangChain interoperability** — `packages/ai-core/src/cognition/langchain-adapter.ts` exposes the brain in LangChain's shapes *by structure, with no LangChain dependency*, so chains can read it without pulling a second provider, embedding and retrieval stack into the tree.
- **Intelligence agents** — `services/sentinel/src/sentinel-intelligence/agents/` holds the market, news, risk, options-chain, emotion, historical-pattern and learning agents behind one contract.
- **Grounding** — `agent.contract.ts` scores an agent's citations (`groundingScore`) and blends that into its structural confidence (`blendConfidence`: `structural × (0.55 + 0.45 × grounding)`), so weak sourcing lowers confidence rather than silently passing. `explain/explain.service.ts` builds explanations from recorded facts so a reason cannot be invented.
- **Control flow** — `orchestrator/sentinel-orchestrator.service.ts` and `state-machine/state-machine.service.ts` sequence the work; the Python watcher runs its own `IDLE → FORMING → CONFIRMED` progression and never suggests or places a trade (`app/main.py`).

---

## Quick start

### Prerequisites

- Node.js 20 or newer
- Docker Desktop (for PostgreSQL)
- Python 3.11+ (only for `services/sentinel-py`)

### Install

```bash
git clone https://github.com/Sann291102/TradeW.git
cd TradeW
npm install          # postinstall builds the five dist-consumed packages in order
```

### Environment

Copy `.env.example` to `.env` at the repository root. That one file is the source of truth for local development across every workspace, and it has to exist before the database step, because `npm run db:migrate` runs `prisma migrate dev` and reads `DATABASE_URL` from it.

```bash
cp .env.example .env
```

`JWT_SECRET` and `DATABASE_URL` are required — the API refuses to sign with a default secret and exits rather than binding `:4000`. Most of the rest degrades when unset: billing reports `billingEnabled: false`, AI providers fall through to the next one configured, and the knowledge features start with empty corpora.

### Database

```bash
docker compose -f infra/docker/docker-compose.yml up -d    # pgvector/pgvector:pg16 on :5433
npm run db:migrate
```

The compose file matches the default connection string: `postgresql://tradew:tradew@localhost:5433/tradew`.

### Check before starting

```bash
npm run preflight    # .env present, JWT_SECRET, DATABASE_URL, Postgres reachable
```

This exists because each of those faults otherwise surfaces as an unexplained HTTP 500 on every `/api/*` call.

---

## Running the stack

Each command runs in its own terminal.

```bash
npm run dev:api            # services/api          :4000
npm run dev:web            # apps/web              :3000
npm run dev:market-data    # live feed bridge      :4600
npm run dev:sentinel       # services/sentinel     :4010
npm run dev:sentinel-py    # services/sentinel-py  :4011
npm run dev:admin          # apps/admin            :3001
npm run dev:ai             # services/tradew-ai
```

| Endpoint | URL |
|---|---|
| Trader app | http://localhost:3000 |
| Admin console | http://localhost:3001 |
| API health | http://localhost:4000/health |
| Sentinel health | http://localhost:4010/health |
| Live feed bridge | http://localhost:4600 |

If Next's dev cache desyncs — `Cannot find module './NNN.js'` on every route — stop the dev servers and run `npm run dev:reset`.

---

## Database

- **PostgreSQL 16** with the `vector` extension.
- **98 Prisma models** across the trading, market-data, AI, ontology, cognition, subscription, discipline, broker, strategy-watch, billing and news domains.
- **60 migrations**, applied from scratch in CI and checked for drift against `schema.prisma` on every push.
- Broker credentials are encrypted at rest; the format lives in `packages/database/src/credential-crypto.ts`.

```bash
npm run db:generate    # regenerate the Prisma client
npm run db:migrate     # apply migrations
```

---

## Tests and CI

```bash
npm test                          # every workspace that defines a test script
npm run test -w @tradew/api       # one workspace
cd services/sentinel-py && pytest # the Python service
```

GitHub Actions runs, on every push and pull request: the TypeScript test suites, the Python suite, typechecks for api/sentinel/admin/market-data and separately for web, a migration-drift job that applies every migration to an empty database, Docker image builds for web, api, sentinel, market-data and sentinel-py, and a `docker compose config` resolution check for both compose files.

---

## Security

- JWT access tokens, 15 minutes by default (`ACCESS_TOKEN_TTL`), with refresh tokens stored only as hashes and revoked on use. The signing secret is validated at boot — the API refuses to start on a placeholder rather than signing with a public default.
- Google sign-in over OAuth 2.0, enabled by setting `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.
- Login alerts on every sign-in, plus password-changed and one-time-code emails.
- Admin endpoints are double-gated: an `isAdmin` claim in the JWT *and* a shared `ADMIN_API_TOKEN`.
- `services/sentinel` and `services/sentinel-py` accept only service-token traffic and are not publicly routed. Service-to-service mTLS is not configured; the shared tokens are the boundary.
- Broker credentials are encrypted at rest.
- `services/api/src/common/security-log.ts` is the one place that decides what a security event may log: every field passes a broad forbidden-key pattern, so a caller cannot leak a token by handing it to a log call.

Report a vulnerability privately rather than opening a public issue.

---

## Billing

Stripe Checkout in `services/api/src/billing/`: catalogue sync, checkout sessions, a signature-verified webhook, and idempotent fulfilment through the entitlements service. Billing reports itself disabled until the Stripe keys are configured, so no account can be charged in a fresh checkout. Plans grant capabilities and quotas through `Plan`, `PlanGrant`, `Subscription`, `UsageCounter` and `EntitlementOverride`.

---

## Licence

There is no `LICENSE` file in this repository and no `license` field in any workspace manifest. Nothing here states terms of use yet.
