# Whisk3y Pump Scanner

Real-time Pump.fun launch and graduation monitoring for Odds & Ends.

## Phase 1 shared platform (WHISK3Y Master Blueprint V2, shadow mode) — v1.1.0

`platform.js` records the same PumpPortal feed into a shared, replayable event store inside this Worker's existing
Durable Object. It adds **no new PumpPortal connection or subscription**, sends nothing to member channels and never
trades. Turn it off with the Worker variable `PLATFORM_ENABLED=false`; the scanner's own alerts are unaffected either way.

- **Schema v1 events** (`fromPumpPortal`): stable id (`launch:<mint>`, `graduation:<mint>`, `trade:<signature>:<index>`),
  source, kind, mint, wallet, side, SOL and token amounts, price, slot, signature, event index, source time and ingest
  time (UTC ms).
- **Storage**: append-only batches in `p1_chunks` (one row per minute or 500 events), so the Free plan's
  100,000 rows written per day is not at risk (about 3,000–4,000 rows a day). Kept 30 days.
- **Duplicates** are dropped across reconnects and restarts (filter rebuilt from the last 2 hours of batches).
- **Gaps**: every feed disconnect is stored in `p1_gaps`; a replay overlapping one reports `complete: false`.
- **Registry and research tables**: `p1_tokens` (graduated mints), `p1_snapshots`, `p1_outcomes` (filled from later phases).
- **Transactional outbox** (`p1_alerts` + `p1_outbox`): alert and delivery row written together, keyed by
  subject + rule version + lifecycle; retries with backoff, honours Discord `retry_after`, dead-letters 4xx and the
  8th failure, `allowed_mentions` always empty. Delivers only to `DISCORD_SHADOW_WEBHOOK` (a private 🧪 TEST LAB
  channel) when that secret is set.
- **Diagnostics**: `/health` → `platform`; `GET /platform/replay?from=<ms>&to=<ms>` (max 1 hour) → count, kinds, gaps,
  completeness and a SHA-256 hash of the ordered stream: the same window always gives the same hash.
- Tests: `npm test` (Node 22+, uses the built-in `node:sqlite` in place of the Durable Object's storage).

## Phase 2 engines (WHISK3Y Master Blueprint V2 pages 6–7, shadow mode) — v1.2.0

`engines.js` (pure rules, rule set `p2-rules-v2.0`) and `engine-runner.js` (data + scheduling). Every evaluation is
stored in `p1_snapshots`; summaries go **only** to `DISCORD_SHADOW_WEBHOOK`. Turn off with `ENGINES_ENABLED=false`.

- **Discovery** (page 6 initial settings): New / Final Stretch / Graduated windows for age, market cap, curve, holders,
  5-minute volume, buyers and buy ratio. Coins younger than five minutes are scaled to a full window and labelled
  partial; under a minute holds. The stage of record comes from the decoded bonding-curve account (or a migration event).
- **Security gates**: top 10 ≤ 20 %, largest ≤ 3 %, dev ≤ 2 %, bundle/sniper/insider ≤ 5 %, connected cluster ≤ 8 %,
  mint and freeze authority disabled, no risky Token-2022 extensions, no confirmed manipulation or creator rugs, and a
  successful sell simulation on the expected venue. Holders exclude the verified curve/pool accounts (denominator =
  supply minus those balances). **Confirmed failure → REJECT; missing data → HOLD; never a pass on missing data.**
- **Wallet graph**: same-block, similar-size buys (medium) and repeated same-block co-buying across coins (high) merge
  wallets into one entity; exchange funding alone is never used. **Wallet quality**: realized average-cost P&L from
  trades seen before the alert time only; incomplete cost basis is flagged, not counted.
- **Momentum**: 15 s / 1 m / 5 m equal windows vs the prior window (buyers, net volume, buy ratio), holder growth and
  liquidity change between evaluations. **Manipulation**: round trips, repeated sizes, volume without holder growth,
  liquidity bleed, dev and insider selling, with evidence labels. **Creators**: launches and graduations from our own
  30-day history; new creators are "unknown", never safe.
- **Sources and budgets**: PumpPortal feed (free), GeckoTerminal public API (≤ 20 calls/min, `GECKO_PER_MINUTE`),
  Solana RPC `SOLANA_RPC_URL` (≤ `RPC_DAILY_CREDITS`, default 10,000/day), Jupiter lite quotes. Each has a circuit
  breaker and p50/p95 latency in `/health → engines.providers`. Without `SOLANA_RPC_URL` every holder, authority and
  curve check holds.
- Tests: `npm test` (34 tests, incl. the blueprint's page-7 cases).

## v1.2.1 — Phase 2 RPC screening fallback

When GeckoTerminal fails, screen up to 100 known, non-migrated curve accounts per getMultipleAccounts request. Only accounts owned by the configured Pump program enter the fallback queue. Missing USD prices, trade history and sell quotes remain HOLD; no new trade subscription or member alert is introduced. Graduated pool discovery still requires indexed data. RPC transaction-history decoding is not included in this patch. The existing RPC budget is process-local and does not cover legacy enrichment; it is not a hard account-wide spending cap.

Deploy by replacing worker.js and engine-runner.js, adding the updated engine-runner.test.mjs and README.md, and running npm test on Node 22 before merging. Keep existing secrets and migration tag. Verify /health version 1.2.1, engines.counts.evaluations and shadow delivery. Roll back by reverting the commit or disable ENGINES_ENABLED. No live verification performed locally.
