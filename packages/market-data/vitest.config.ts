import { defineConfig } from 'vitest/config';

/**
 * market-data's first test runner.
 *
 * `include` is an allowlist, matching the convention `services/api`,
 * `services/sentinel` and `packages/ai-core` set: adding a suite is a deliberate
 * act, and this config can never start failing on code it was never scoped to
 * cover.
 *
 * Everything listed is pure — the reliability layer takes its clock, its
 * credential source and its upstream call as injected functions, so the whole
 * 2026-08-17 failure sequence is reproducible with no network, no database and
 * no Dhan account.
 */
export default defineConfig({
  test: {
    include: [
      // Daily-bar bucketing. Dhan stamps daily bars at IST midnight, so the
      // naive conversion filed every session one calendar day early and put
      // trading sessions on Sundays. Found by auditing the table, not by a
      // test — these are the assertions that would have caught it.
      'src/providers/dhan/dhan-bar-bucket.spec.ts',
      // The 2026-08-17 Sentinel outage, as executable regressions: credential
      // lifecycle under Dhan's 24h regulatory cap, fault-vs-absence
      // classification, and the load bounding that stops one dead credential
      // becoming a metered-API retry storm.
      'src/providers/dhan/dhan-reliability.spec.ts',
      // The 2026-09-09 reconnect storm: every index reading 0.00 through a
      // live session because `onopen` reset the backoff, so a flapping socket
      // retried at the 1s floor forever and kept Dhan's rate limit engaged.
      'src/providers/dhan/dhan-reconnect.spec.ts',
      // The tradable universe. Two suites, both fixture-driven and offline:
      // the currency policy (every assertion is a wrong number that would
      // otherwise be shippable and plausible), and the three catalogue
      // adapters against the response shapes their vendors document.
      'src/universe/currency-policy.spec.ts',
      'src/universe/universe-catalogue.spec.ts',
      // What `lotSize` means on the MCX gold contracts. The comment above
      // those specs called it grams for months while the numbers counted 10 g
      // quote units — right numbers, wrong prose, nothing failing, and a
      // tenfold error for anyone reading the file to pick a contract.
      'src/universe/gold-contract-size.spec.ts',
      // The market-closed price invariant: real Dhan bytes -> parser -> last-
      // price store -> the projection the browser receives. Cover for the
      // defect where a closed exchange rendered every index card at 0.00,
      // and for the two places that zero came from.
      'src/quotes/last-price.spec.ts',
      // Rate-limit backoff. The chart routes had no rate bounding at all —
      // UpstreamGuard bounds duplicate and concurrent reads, not the rate
      // across distinct keys, which is all a multi-symbol scan produces. Dhan
      // answered DH-904 repeatedly, and on the chain route warned that further
      // requests may result in the user being blocked. Clock-injected, so the
      // backoff and its cap are asserted without waiting.
      'src/providers/dhan/rate-limit-breaker.spec.ts',
      // The 2026-12-08 rejected order: the breaker above shed a five-minute
      // expiry-list read, and the chain route answered "no strikes" without
      // consulting the warm chain it was holding — so a paper order was
      // refused as having no live price while the chart showed ₹94.45. These
      // assert both halves: that the retained chain IS served for a live
      // expiry, and the three conditions under which it must not be.
      'src/providers/dhan/degraded-chain.spec.ts',
      // The shareholding register's parser. The panel it fills showed a
      // hardcoded "Promoters 50.13%" for every company in the market, so the
      // failure being guarded against is not a crash but a plausible number
      // with nothing behind it. Most of the suite asserts a REFUSAL. Offline:
      // the bridge is a stubbed fetch, and the fixture is Dhan's own
      // documented sample — which sums to 91.30, not 100.
      'src/providers/fundamentals/dhan.ownership.spec.ts',
    ],
    environment: 'node',
    testTimeout: 5_000,
  },
});
