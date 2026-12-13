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
