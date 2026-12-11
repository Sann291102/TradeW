import { defineConfig } from 'vitest/config';

/**
 * Scoped deliberately narrow: the discipline module's pure logic, and the
 * security decisions added by the 2026-07-29 hardening pass.
 *
 * It is NOT an attempt to backfill coverage across `services/api`. The 2026-08
 * audit pass added the three highest-risk gaps it named — order fill math,
 * entitlement decisions, and bearer-token parsing — but margin computation
 * (`computeMargin`), the matching engine's polling loop, and the whole of
 * `crypto/`, `instruments/`, `knowledge/`, `market-data/`, `notification/` and
 * `sentinel/` remain uncovered and are tracked separately. The `include` below
 * is an allowlist rather than a glob over `src/**` so adding a suite is a
 * deliberate act, and so this config can never start failing CI on code it was
 * never scoped to cover.
 *
 * Everything under test is pure or dependency-injected: no database, no Nest
 * application context, no network. `vitest run` needs nothing running. The guard
 * suites construct guards directly with a stub JwtService and a structural
 * ExecutionContext for the same reason.
 */
export default defineConfig({
  test: {
    // The real-database specs share one Postgres and some state in it is global
    // by design (the `ExecutionControl` halt row). Run in parallel, the Path B
    // safety spec's halt made the Path A lifecycle spec's entries refuse. With a
    // TEST_DATABASE_URL, files therefore run one at a time; without one (CI, the
    // default) every DB spec skips and files stay parallel.
    fileParallelism: !process.env.TEST_DATABASE_URL,
    include: [
      // The autonomous scanner: the master switch defaulting OFF, the
      // market-data port routing each market to its own source and its own
      // venue clock, and the rule that a data fault is reported as our failure
      // to find out rather than as a market with no setups. Also asserts
      // structurally that nothing in the module imports Sentinel.
      'src/autonomous/setup-scanner.spec.ts',
      // The bridge source: quotes are bucketed by asset class, so every
      // array is searched — reading only `indices` cost GOLD its entire
      // freshness signal, and the miss looked exactly like a missing quote.
      // Also pins fault-versus-absence on the bridge's HTTP-200 error body.
      'src/autonomous/dhan-bridge.source.spec.ts',
      // The shadow-outcome walk. Every case is a way of being wrong that
      // would FLATTER the brain — a bar spanning both levels counted as a
      // target, a gap through the stop filled at the stop, the signal bar
      // itself traded on. An optimistic shadow book is worse than none,
      // because it reads as evidence.
      'src/autonomous/outcome-resolver.spec.ts',
      // The journal's two guarantees: one row per BAR (not per poll, which
      // would inflate the dataset thirtyfold with duplicates) and
      // decision-time state that is never rewritten — asserted on which
      // Prisma verb is used, because the verb IS the guarantee.
      'src/autonomous/brain-journal.spec.ts',
      // The brain's loop reporting itself to the admin timeline. `AgentRun` and
      // `AgentActivity` were purpose-built for that timeline and both were
      // EMPTY — their only writer was the chat orchestrator — so the orbit had
      // nothing to draw for the only agents that actually trade. Asserted
      // through the REAL telemetry bus, because the bus drops activity with no
      // ambient run and a test around it would pass on code writing nothing.
      'src/autonomous/brain-telemetry.spec.ts',
      'src/autonomous/brain-observer-execution.spec.ts',
      // Sizing from the STOP DISTANCE. Distinct from `planRisk`, which risks
      // the whole premium — sizing off the full premium when a stop exists
      // systematically under-sizes and makes every realised R a fraction of
      // what the plan said. Also pins that it refuses rather than tightening
      // a stop to fit a budget.
      'src/autonomous/autonomous-sizing.spec.ts',
      // The execution gates. Every case is a way the brain could take a trade
      // it should have refused: chasing a missed entry, trading stale data or
      // a closed venue, double-executing one candidate, or entering on a
      // contract that cannot pay 1:3. Also asserts structurally that this
      // service reads nothing of Sentinel's.
      'src/autonomous/autonomous-execution.spec.ts',
      // Position management: the ratchet on the brief's own worked example,
      // stops that never move backwards, realised R measured from the ACTUAL
      // fill, square-off before the close, and restart recovery from the
      // database rather than from memory. Also asserts structurally that the
      // manager cannot re-derive a setup mid-trade.
      'src/autonomous/autonomous-position-manager.spec.ts',
      // Path B obeys the halt, account authorization, flatten and wallet-reset
      // guard — against a real database. Skips without TEST_DATABASE_URL.
      'src/autonomous/autonomous-safety.db.spec.ts',
      // Backtesting. The money suite pins the identity that makes a result
      // trustworthy — gross - fees - slippage = net, on every trade — plus the
      // pessimistic fill rules (stop before target within a bar, a gap fills at
      // the open) and the risk gates. The metrics suite pins the other half:
      // which numbers are suppressed for insufficient sample rather than
      // printed as if they meant something.
      // Agent Trading Laboratory, Phase 0. Pins the three properties whose
      // absence is silent: an idempotency key that is not idempotent, a health
      // gate that cannot tell "switched off" from "waiting", and an
      // availability record that calls a closed market a degraded feed. Also
      // asserts the no-fake-dashboard rule structurally - an event kind whose
      // machinery does not exist yet cannot be emitted.
      'src/lab/lab-phase0.spec.ts',
      // The tradable universe's read path. Pins the properties that only fail
      // once the catalogue is genuinely large: the server-side page ceiling,
      // the keyset seek's agreement with Postgres enum ordering, and the
      // default status filter (which must keep FX pairs, whose status is
      // UNKNOWN by definition, while hiding delisted equities).
      'src/universe/universe.service.spec.ts',
      'src/backtest/execution-simulator.spec.ts',
      'src/backtest/backtest-metrics.spec.ts',
      'src/backtest/backtest-config.spec.ts',
      // Canonical market analysis: which symbols have an NSE analysis path,
      // that a crypto request makes NO outbound call to the NSE engine at all,
      // and that Sentinel's premium verdict cannot cross this route.
      'src/market-analysis/market-analysis.spec.ts',
      'src/discipline/discipline-limits.spec.ts',
      'src/discipline/market-calendar.spec.ts',
      // Venue sessions — WHEN each venue trades, as opposed to which days the
      // calendar above allows. Every case is a silent failure: MCX stamped
      // with the NSE 15:30 close (gold loses two thirds of its session and
      // `execution-fill` refuses every fill after it), a 24/7 venue given a
      // square-off, or a crypto day counter rolling at an Indian session edge.
      'src/discipline/venue-session.spec.ts',
      // Broker OAuth: which callback may write a credential, and whose.
      'src/broker/oauth-state.spec.ts',
      // The single-use claim: conditional update, claimed before the exchange.
      'src/broker/dhan-auth.service.spec.ts',
      // Encryption at rest. What reaches Prisma is ciphertext; a missing keyring
      // refuses the write instead of storing plaintext; and no DTO or query
      // carries the credential. The column was plaintext until 2026-08-20, so
      // every assertion here is a regression guard on a real exposure.
      'src/broker/credential-storage.spec.ts',
      // Authentication, operator authorization, and cross-user refusal.
      'src/broker/broker-authz.spec.ts',
      // Feed link validation — the XSS boundary on third-party content.
      'src/news/feed-url.spec.ts',
      // The NSE dataset allowlist: the only thing between a caller-supplied
      // string and an outbound request from inside this network. Nothing
      // outside the catalogue resolves, no entry leaves nseindia.com, and the
      // one interpolated path segment cannot be other than eight digits.
      'src/nse/nse-datasets.spec.ts',
      // The participant-OI CSV reader. Every failure mode is a confident
      // number attributed to the wrong participant or the wrong column, and
      // the real file's padded headers make an untrimmed lookup miss silently.
      'src/nse/nse.service.spec.ts',
      // Proof that a secret cannot be logged through the security logger.
      'src/common/security-log.spec.ts',
      // How an unhandled error becomes an HTTP response. Sign-in returned a
      // bare 500 "Internal server error" for every account on an un-migrated
      // database until 2026-09-03; these assertions pin the classification
      // (environment fault → 503 with a remedy, unexplained → 500), the
      // request id that ties a response to its log line, and — just as
      // important — that HttpException bodies still pass through untouched.
      'src/common/all-exceptions.filter.spec.ts',
      // The other half of that fix: reading the database's own migration
      // bookkeeping and saying, at boot, exactly which migrations are missing.
      'src/prisma/migration-status.spec.ts',
      // Learning Platform: entitlement/admin access decisions, and progress math.
      'src/learning/learning-access.spec.ts',
      'src/learning/learning-progress.spec.ts',
      // Position averaging and realized P&L — the paper-money arithmetic.
      'src/sim/order-fill.spec.ts',
      // T+1 settlement's only arithmetic: merging a settled lot into a Holding.
      'src/sim/settlement.spec.ts',
      // Trade History's algebraic entry-price recovery, incl. the flip-fill edge case.
      'src/sim/trade-history.spec.ts',
      // Performance's percent-return arithmetic.
      'src/sim/performance.spec.ts',
      // "Today's P&L" on the Portfolio overview. Both failures it guards put a
      // plausible wrong number on the Portfolio tab while the Orders tab — one
      // click away in the same workspace — showed the right P&L on the very
      // same fills: an intraday round trip contributed nothing (it leaves no
      // open position row to be summed from), and a symbol held as both MIS and
      // NRML contributed its realised P&L once per row.
      'src/sim/daily-pnl.spec.ts',
      // …and its wiring: WHICH rows each query reads. The arithmetic suite
      // above passes against the broken services, because the arithmetic was
      // never the broken part — the account total was assembled from position
      // rows that could not see all of the day's fills. These drive the real
      // services against a stub Prisma and assert the `where` clauses.
      'src/sim/daily-pnl-wiring.spec.ts',
      // …and WHICH PRICE that figure measures today's move against. The
      // session-open mark used to be the price of the day's first fill, which
      // is not a session-open price: a position carried in and closed by one
      // fill today showed ₹0.00 on Portfolio while the order book showed the
      // whole P&L, and a row no fill touched today was measured against a
      // snapshot from whatever day it last traded. Pins the exchange's
      // previous close as the mark, the session test that refuses a close
      // from a quote that has not ticked today, and the rule that every
      // fallback contributes exactly 0 rather than a guess.
      'src/sim/session-mark.spec.ts',
      'src/sim/order-attribution.spec.ts',
      'src/sim/square-off-policy.spec.ts',
      // Telling the three look-alike feed faults apart. The bridge is down, the
      // bridge is up but its Dhan socket is not, the socket is up and nothing
      // is ticking — all three presented as "no market data", and separating
      // them took two timed curls by hand. Also pins that the alert fires once
      // per episode, only during a session the API's OWN calendar calls open,
      // and never during the startup grace.
      'src/sim/feed-health.spec.ts',
      // Phase 4.2 — telling "the stack was off" from "the stack was broken".
      'src/common/runtime-marker.spec.ts',
      // Phase 6.5 — the learning cycle reading the brain's real trades.
      'src/paper-execution/autonomous-journal.spec.ts',
      // Phase 6.5 — which table each reader actually reads.
      'src/paper-execution/learning-source.spec.ts',
      // WHY a trade was taken, written at the moment it was taken. Asserts
      // that the sentence states the deciding facts and NO outcome (it is
      // composed before the order is placed, so it cannot know one), and that
      // the bearish-read-is-a-long-put translation is spelled out — glossing
      // over it is what made the position manager exit a put on the tick it
      // opened.
      'src/autonomous/trade-reason.spec.ts',
      // And which ROWS a reader may average. brain:report printed -74.49R
      // expectancy over a population measuring +0.05R, because two closed rows
      // carried an exit booked at zero and it averaged them in while the
      // learning cycle excluded them. Asserts the relationship — adding a
      // fictitious row must change no reported figure — rather than a literal.
      'src/paper-execution/executed-trade-report.spec.ts',
      // The 503 contract the Sentinel empty state reads.
      'src/sentinel/sentinel-fault-relay.spec.ts',
      'src/sim/wallet-reset.spec.ts',
      'src/sim/market-price-venue.spec.ts',
      // Network ceilings: a silent bridge or Sentinel fails fast instead of hanging.
      'src/sim/network-timeouts.spec.ts',
      // AI chat prices: live bridge overlay; stored rows flagged stale.
      'src/ai/market/market-context-live.spec.ts',
      // Position Management "Convert product type" merge math.
      'src/sim/position-convert.spec.ts',
      // …and the session-open baseline that conversion used to throw away.
      // A relabelling moves exposure between two rows with no trade and no
      // price, and the baseline that converts lifetime P&L into today's moved
      // with neither of them: the create path stamped "opened the session
      // flat", so a position carried in from an earlier day reported its
      // whole carried-in gain as today's, and on the merge path the target
      // kept a snapshot of what it alone had held while its quantity and cost
      // now included the source's. Pins the combined basis, the mark read
      // before the transaction opens, and the two ways it degrades to 0
      // rather than guessing.
      'src/sim/convert-session-basis.spec.ts',
      // Sentinel paper execution. Two pure modules, both load-bearing:
      //
      //  · identity — the idempotency guarantee. One Sentinel decision must
      //    never open two paper positions because a poll repeated or a replica
      //    raced, and the key deliberately EXCLUDES the Sentinel run id (a
      //    fresh uuid per call would mint a new key every tick).
      //  · policy   — the risk gate, including the PAPER-only refusal that
      //    holds even against a row this application did not write.
      //  · open-positions — the count a limit and its own display must agree
      //    on. Two implementations of it drifted apart, and the disagreement
      //    was invisible in both: each was self-consistent, and only the
      //    console showed the account's number against the profile's limit.
      'src/paper-execution/execution-identity.spec.ts',
      'src/paper-execution/execution-policy.spec.ts',
      'src/paper-execution/execution-open-positions.spec.ts',
      //  · account   — WHOSE account an agent may trade. Pins the two bypasses
      //    that would let an agent trade a real person's money without consent:
      //    labelling a real account SYSTEM_PAPER to skip the consent check, and
      //    marking it USER_PAPER without ever asking.
      'src/paper-execution/execution-account.spec.ts',
      //  · ownership — WHICH executor owns a profile. `ExecutionProfile` has
      //    two independent executors reading it, and nothing divided the rows
      //    between them; the scheduler swept up the brain's four profiles and
      //    refused each one every 30 s, ~2,880 persisted refusals a day. Pins
      //    that the skip is a skip and not a widened gate: `runProfile` still
      //    refuses a brain profile, so the operator hand-run route cannot step
      //    around it.
      'src/paper-execution/execution-ownership.spec.ts',
      // Who is allowed to use a paid capability, and until when.
      // Active pricing served to every surface. Asserts across the API boundary
      // that no route can produce a withdrawn annual Sentinel term.
      'src/pricing/pricing.spec.ts',
      'src/entitlements/entitlements.spec.ts',
      // Redemption must create a real subscription. It used to happen entirely
      // in the browser, so the UI unlocked and every premium call still 403'd.
      'src/entitlements/coupon-redeem.spec.ts',
      // Email templates: all 15 render, values are escaped, a missing
      // placeholder or a non-http CTA refuses to render. Mail config keeps the
      // legacy SMTP_* keys working. The template sender retries only transient
      // failures and logs every delivery.
      'src/mail/email-templates.spec.ts',
      'src/mail/email.service.spec.ts',
      // Email auth + Stripe billing against a REAL Postgres (TEST_DATABASE_URL)
      // and, with STRIPE_TEST_SECRET_KEY, the real Stripe test-mode API.
      // Skipped, not simulated, when either is absent.
      'src/billing/billing-catalog.spec.ts',
      'src/billing/billing-integration.spec.ts',
      // Bearer-token parsing: the gate in front of every authenticated route.
      'src/auth/auth.guard.spec.ts',
      // When an OTP may appear in its own HTTP response. The rule was "only
      // when the channel is unconfigured" but the test was `!delivered`, which
      // is also true of a configured provider that failed — so any provider
      // outage turned POST /auth/otp/request into an OTP oracle for any
      // address. Pinned in both directions, for mail and SMS.
      'src/auth/otp-disclosure.spec.ts',
      // Mail provider selection, and the `preview`-only-in-console-mode
      // invariant the disclosure rule above is built on.
      'src/mail/mail.service.spec.ts',
      // Boot-time secret policy: no dev-fallback / vendor-key auth secrets
      // (2026-08-10 assessment — JWT_SECRET forgery + ADMIN_API_TOKEN reuse).
      'src/common/secret-validation.spec.ts',
      // AdminTokenGuard fails closed on a weak/vendor operator secret.
      'src/auth/admin-token-guard.spec.ts',
      // The two-door admin gate: the operator door never weakens the product-
      // admin door, and the operator token is required-but-never-sufficient.
      'src/admin/admin-access.guard.spec.ts',
      // Operator identity: assertion signed with its OWN key (not JWT_SECRET),
      // revocation as a per-request store read, and login lockout.
      'src/admin/operator/operator.service.spec.ts',
      // Rate limiting: the global bucket really is global, and probes are exempt.
      'src/common/throttling.spec.ts',
      // Background timers run on exactly one instance (the horizontal-scaling gate).
      'src/common/leader-election.spec.ts',
      // Fundamental research: the vendor normalizer, the ratio engine and the
      // balance-sheet check. Every failure mode in this pipeline is a CONFIDENT
      // WRONG NUMBER on a research page — a vendor null coerced to zero, a
      // ratio computed against a missing operand, a balance sheet quietly
      // "fixed" so it always reconciles, a derived figure presented as
      // reported. The old /research page shipped exactly those, hardcoded, so
      // the replacement's arithmetic is asserted rather than eyeballed.
      'src/research/research-pipeline.spec.ts',
      // The regression gate: the specific fabricated values the old page
      // rendered must never reappear in the research render path.
      'src/research/no-fabricated-values.spec.ts',
      // Telemetry attribution: an operator principal must never be written
      // into a column that foreign-keys to `User`. A `createMany` batch throws
      // as a whole, so this one mistake discarded unrelated rows too.
      'src/telemetry/telemetry-attribution.spec.ts',
      // The system graph. Every case here is a WRONG-BUT-PLAUSIBLE failure: a
      // guarded route drawn as public on a screen a security review reads, a
      // refuting relation flattened into an ordinary link, a hub that vanishes
      // at the zoom level where it matters, a filter that blanks the page
      // instead of degrading. Route discovery is asserted against a real Nest
      // testing container, so it proves what the framework would actually
      // serve rather than what a regex over the source suggests.
      'src/graph/graph.projection.spec.ts',
      // Sentinel events becoming durable notifications: the receiving end of the
      // no-direction boundary, durable dedupe, and never failing an observation.
      'src/sentinel/sentinel-event-dispatcher.spec.ts',
      // The sentinel-py ingress allowlist: the alert tier the notification bell
      // styles from must cross into the row, and nothing unreviewed may.
      'src/sentinel/sentinel-py-notify.spec.ts',
      // The advice boundary. TRADEW-OS.md §1 requires "observation, never
      // advice" to hold architecturally, so these suites are the evidence that
      // it does — both that advice is blocked and that ordinary market
      // commentary is not.
      'src/ai/compliance/compliance.rules.spec.ts',
      'src/ai/compliance/compliance.gate.spec.ts',
      // Persona names are user-controlled text that reaches a model prompt.
      'src/ai/persona/persona-name.filter.spec.ts',
      // The 02:30 IST trading-day boundary, incl. DST-free IST offset math.
      'src/ai/conversation/trading-day.spec.ts',
      // Intent classification upstream of the agents.
      'src/ai/orchestrator/intent.spec.ts',
      // End-to-end: the assistant pipeline as exercised through its service
      // surface, including direct-API attempts that bypass the UI.
      'src/ai/assistant.e2e.spec.ts',
      // ---- Autonomous paper agents (2026-08-30) --------------------------
      //  · risk — the three percentages and their three DIFFERENT bases, plus
      //    the invariant the whole capital model rests on: realised risk never
      //    exceeds the budget. Swept over the input space rather than sampled,
      //    because an arithmetic bug hides in the cases nobody picks.
      'src/paper-execution/execution-risk.spec.ts',
      //  · fill — a paper fill's stated provenance, and the detection of the
      //    SYNTHETIC bid/ask the price service fabricates when a tick carries
      //    no depth. A P&L computed against an invented 10bp spread is
      //    systematically optimistic, and a journal that cannot say which it
      //    got reads as more accurate than it is.
      'src/paper-execution/execution-fill.spec.ts',
      //  · freshness — "the feed is reachable" is not "the feed is alive". The
      //    2026-08-17 incident is the whole reason this exists: the bridge
      //    answered every request in ~30 ms while serving a tick map that had
      //    stopped advancing. Unknown age FAILS.
      'src/paper-execution/execution-freshness.spec.ts',
      //  · position decisions — the ONE authoritative exit decision per
      //    observation, its precedence order, and the trailing ratchet that
      //    may never loosen.
      'src/paper-execution/position-decision.spec.ts',
      //  · calibration — bounded learning. A completed trade may move ONE
      //    number, in ONE direction past a hard floor, and the 70% platform
      //    bar is unreachable from it by construction.
      'src/paper-execution/execution-calibration.spec.ts',
      //  · the lifecycle end to end, against a real Postgres when one is
      //    configured — entry through stop/target/trail/invalidation to a
      //    journal and a calibration the NEXT decision consumes.
      'src/paper-execution/paper-lifecycle.spec.ts',
      // Restart recovery (ported from PR #24): a decision orphaned between
      // claim and submit is failed, never re-claimed into a second order.
      'src/paper-execution/execution-lifecycle-recovery.spec.ts',
      // ---- Give-back and concentration bounds (2026-09-07) ---------------
      //  · drawdown/exposure — the two bounds `maxLossPerDay` and
      //    `capitalAllocationPct` structurally cannot express. A day that peaks
      //    +50,000 and gives back 45,000 never breaches an absolute loss floor
      //    (realized P&L stays positive), and three positions each inside a 20%
      //    single-position allocation still commit 60% of the account. Both
      //    failure modes are silent: every existing check passes.
      'src/paper-execution/execution-drawdown.spec.ts',
      //  · post-trade analysis — EXPECTED → ACTUAL → DIFFERENCE → WHY →
      //    LESSON, and the three separations that decide whether the learning
      //    loop is taught anything true: P&L is not thesis correctness (a
      //    stopped trade that first ran +2R was RIGHT and badly managed), a
      //    missing measurement is not a zero, and an operator flatten teaches
      //    nothing about the strategy at all.
      'src/paper-execution/post-trade-analysis.spec.ts',
      //  · the staged learning pipeline — the two properties that decide
      //    whether "it learns" is safe rather than merely true. A candidate can
      //    never be generated from ONE session (the sample floor is checked
      //    against accumulated history, so three catastrophic losses in a day
      //    propose nothing), and every proposable kind is risk-neutral or
      //    risk-reducing — a loosening change is unrepresentable, not merely
      //    rejected. Also pins that validation is out-of-sample and that a
      //    proposal the journal cannot settle is reported INCONCLUSIVE rather
      //    than quietly validated.
      'src/paper-execution/learning-cycle.spec.ts',
      //  · the learning cycle's audit trail — the two properties that make it
      //    worth having. An audit write can NEVER break the cycle (it stamps
      //    `lastLearnedDate` only on success, so an escaping error would re-run
      //    the cycle every five minutes for the rest of the day), and a cycle
      //    that reviewed profiles and proposed nothing must stay
      //    distinguishable from a cycle that never ran — the exact ambiguity
      //    that made "are the agents learning?" take an audit to answer.
      'src/paper-execution/learning-event.spec.ts',
      // ---- Multi-market experiment (2026-09-07) ---------------------------
      //  · market isolation — "a BTC experiment must NEVER accidentally place
      //    an Indian-market order". That held only because ONE adapter
      //    existed; these assertions are what replaces safety-by-arity. Also
      //    pins the two refusals that would otherwise be SILENT: a bearish
      //    crypto signal dropped (making the win rate a filtered statistic
      //    presented as a complete one) and a gold agent sized to zero lots
      //    (indistinguishable from one that found no setup).
      'src/paper-execution/markets/market-isolation.spec.ts',
      //  · cross-market comparison — the rules that keep the experiment's own
      //    output honest. Three failure modes, all of which render a perfectly
      //    reasonable-looking table: a cross-currency P&L total (there is no FX
      //    conversion in the wallet path, so it would be fabricated), a
      //    two-trade fluke ranked above a two-hundred-trade record, and a
      //    confound — spot crypto cannot short — left to be inferred from the
      //    numbers rather than stated beside them.
      'src/paper-execution/cross-market-performance.spec.ts',
      // ---- AI organization, Phase 2: registry and runtime telemetry -------
      //  · status is derived from measurements only, and "no measurement" is
      //    never drawn as idle or healthy
      'src/registry/component-status.spec.ts',
      //  · the registry is pinned to the code: an unregistered lease job,
      //    agent name, perceptor or heartbeat id fails here
      'src/registry/registry-catalog.spec.ts',
      //  · the ingress only accepts what a token may speak for
      'src/telemetry/telemetry-ingest.spec.ts',
      //  · the probe never guesses loopback inside a container
      'src/registry/service-probe.spec.ts',
      //  · the same against real Postgres (skips without TEST_DATABASE_URL)
      'src/registry/registry.db.spec.ts',
      // ---- AI organization, Phase 3: connection monitoring -----------------
      //  · status from observed traffic only; "no traffic" is never green
      'src/connections/connection-status.spec.ts',
      'src/connections/market-distribution.spec.ts',
      'src/trader-ceo/ceo-synthesis.spec.ts',
      'src/trader-ceo/trader-ceo-observer.spec.ts',
      'src/trader-ceo/trader-ceo.db.spec.ts',
      //  · deltas add up, the ingress confines edges to their caller, and
      //    only the lease holder records a transition (real Postgres)
      'src/connections/connections.db.spec.ts',
    ],
    environment: 'node',
    // The suite is deterministic and clock-injected; a slow test means a real
    // hang, not a busy machine.
    testTimeout: 5_000,
  },
});
