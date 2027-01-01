// WHISK3Y shared intelligence platform, Phase 1 (Master Blueprint V2 items 005-008, 060).
// Shadow mode: it records and replays the existing Pump.fun feed. It sends nothing to member channels and never trades.
//
// Free-plan budget (Cloudflare Durable Objects free tier: 100,000 SQL rows written per day). Events are stored in
// batches ("chunks"): one row per flush (every 60 s or 500 events), a counters row every 10th flush, plus a registry row
// per graduation. That is roughly 1,800-2,000 rows a day, however busy the feed is.
//
// Tables (all additive, CREATE IF NOT EXISTS; the Durable Object migration tag v1 is unchanged):
//   p1_chunks   raw normalized events, append-only JSON batches, schema version per chunk (item 006)
//   p1_gaps     feed disconnect windows, so later engines know which data is missing (item 008)
//   p1_tokens   token registry; one row per graduated mint (launch rows live in the chunks) (item 007)
//   p1_snapshots feature snapshots, filled from Phase 2 on (item 007)
//   p1_alerts / p1_outbox  transactional outbox: an alert and its delivery row are written together (items 007, 060)
//   p1_outcomes paper outcomes, filled from Phase 6 on (item 007)
//   p1_meta     counters, written once per flush

export const SCHEMA_VERSION = 1;
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;
const DAY = 86400000;
const num = x => x == null || x === '' || typeof x === 'boolean' || !Number.isFinite(Number(x)) ? null : Number(x);
const text = (x, n = 80) => String(x ?? '').replace(/[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/g, ' ').trim().slice(0, n);

// Stable identity: on-chain signature + event index when the source gives one; launch and graduation are unique per mint.
export function eventId(e) {
  if (e.kind === 'trade') return e.signature ? 'trade:' + e.signature + ':' + (e.eventIndex ?? 0) : null;
  return e.kind + ':' + e.mint;
}

// Adapter: one PumpPortal data-API message -> schema v1 envelope, or null. Times are UTC milliseconds.
export function fromPumpPortal(raw, ingestMs) {
  if (!raw || typeof raw !== 'object' || !BASE58.test(raw.mint ?? '')) return null;
  const type = String(raw.txType ?? raw.type ?? '').toLowerCase();
  const kind = type === 'create' ? 'launch' : ['migration', 'migrate', 'graduation'].includes(type) ? 'graduation'
    : ['buy', 'sell'].includes(type) ? 'trade' : null;
  if (!kind) return null;
  const t = num(raw.blockTime ?? raw.timestamp);
  const observed = t == null ? null : t < 1e12 ? t * 1000 : t;
  const sol = num(raw.solAmount), tokens = num(raw.tokenAmount ?? raw.initialBuy);
  const e = {
    v: SCHEMA_VERSION, source: 'pumpportal', kind, mint: raw.mint,
    wallet: BASE58.test(raw.traderPublicKey ?? '') ? raw.traderPublicKey : null,
    side: kind === 'trade' ? type : kind === 'launch' && sol ? 'buy' : null,
    sol, tokens, priceSol: sol != null && tokens ? sol / tokens : null,
    mcapSol: num(raw.marketCapSol), curveSol: num(raw.vSolInBondingCurve),
    pool: text(raw.pool, 24).toLowerCase() || null,
    curveKey: BASE58.test(raw.bondingCurveKey ?? '') ? raw.bondingCurveKey : null,   // optional v1 field (2026-12-13)
    name: kind === 'launch' ? text(raw.name) || null : null, symbol: kind === 'launch' ? text(raw.symbol, 24) || null : null,
    slot: num(raw.slot), signature: SIGNATURE.test(raw.signature ?? '') ? raw.signature : null,
    eventIndex: num(raw.eventIndex ?? raw.event_index),
    observedMs: observed != null && observed <= ingestMs + 5000 && observed > ingestMs - DAY ? observed : null,
    ingestMs,
  };
  e.id = eventId(e);
  return e.id ? e : null;
}

// Deterministic order for replay: source time when known, else ingest time, then id.
const order = (a, b) => ((a.observedMs ?? a.ingestMs) - (b.observedMs ?? b.ingestMs)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

async function sha256(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}

export class Platform {
  constructor(sql, opts = {}) {
    this.sql = sql;
    this.txn = opts.txn || (fn => fn());
    this.flushMs = opts.flushMs ?? 60000;
    this.maxBuffer = opts.maxBuffer ?? 500;
    this.retainMs = opts.retainMs ?? 30 * DAY;
    this.fetch = opts.fetch || ((...a) => fetch(...a));
    this.onEvent = opts.onEvent || null;        // called with each new envelope (Phase 2 runner)
    this.buffer = [];
    this.seen = new Map();          // id -> ingestMs, last 2 h: drops repeats across reconnects
    this.lastFlush = 0;
    this.disconnectedAt = null; this.gapReason = null;
    this.counts = { ingested: 0, duplicates: 0, invalid: 0, chunks: 0, flushErrors: 0, delivered: 0, deadLettered: 0 };
  }

  init(now = Date.now()) {
    const s = this.sql;
    s.exec('CREATE TABLE IF NOT EXISTS p1_chunks (id INTEGER PRIMARY KEY AUTOINCREMENT, schema INTEGER NOT NULL, first_ms INTEGER NOT NULL, last_ms INTEGER NOT NULL, count INTEGER NOT NULL, body TEXT NOT NULL)');
    s.exec('CREATE TABLE IF NOT EXISTS p1_gaps (start_ms INTEGER NOT NULL, end_ms INTEGER, reason TEXT NOT NULL, PRIMARY KEY (start_ms, reason))');
    s.exec('CREATE TABLE IF NOT EXISTS p1_tokens (mint TEXT PRIMARY KEY, launch_ms INTEGER, graduated_ms INTEGER, name TEXT, symbol TEXT, creator TEXT, updated_ms INTEGER NOT NULL)');
    s.exec('CREATE TABLE IF NOT EXISTS p1_snapshots (mint TEXT NOT NULL, stage TEXT NOT NULL, at_ms INTEGER NOT NULL, rule_version TEXT NOT NULL, features TEXT NOT NULL, PRIMARY KEY (mint, at_ms, rule_version))');
    s.exec('CREATE TABLE IF NOT EXISTS p1_alerts (id TEXT PRIMARY KEY, subject TEXT NOT NULL, lifecycle TEXT NOT NULL, rule_version TEXT NOT NULL, channel TEXT NOT NULL, payload TEXT NOT NULL, created_ms INTEGER NOT NULL)');
    s.exec('CREATE TABLE IF NOT EXISTS p1_outbox (alert_id TEXT PRIMARY KEY, state INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, due_ms INTEGER NOT NULL, message_id TEXT, delivered_ms INTEGER, last_error TEXT)');
    s.exec('CREATE TABLE IF NOT EXISTS p1_outcomes (alert_id TEXT NOT NULL, horizon_min INTEGER NOT NULL, at_ms INTEGER NOT NULL, quote TEXT NOT NULL, PRIMARY KEY (alert_id, horizon_min))');
    s.exec('CREATE TABLE IF NOT EXISTS p1_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    // Rebuild the duplicate filter from the last 2 hours of chunks (reads are cheap; no extra writes).
    for (const r of s.exec('SELECT body FROM p1_chunks WHERE last_ms >= ? ORDER BY id', now - 2 * 3600000).toArray())
      for (const e of JSON.parse(r.body)) this.seen.set(e.id, e.ingestMs);
    const m = s.exec("SELECT value FROM p1_meta WHERE key='counts'").toArray()[0];
    if (m) try { Object.assign(this.counts, JSON.parse(m.value)); } catch { /* keep zeros */ }
    // A gap left open by an evicted object is closed at the first start, with the start time as its end.
    s.exec('UPDATE p1_gaps SET end_ms = ? WHERE end_ms IS NULL', now);
    this.lastFlush = now;
    return this;
  }

  ingest(raw, now = Date.now()) {
    const e = fromPumpPortal(raw, now);
    if (!e) { this.counts.invalid++; return 'invalid'; }
    if (this.seen.has(e.id)) { this.counts.duplicates++; return 'duplicate'; }
    return this.keep(e, now);
  }

  // Events built by other adapters (e.g. GeckoTerminal trades): same envelope, same dedup and storage.
  record(e, now = Date.now()) {
    if (!e?.id || !e.kind || !e.mint) { this.counts.invalid++; return 'invalid'; }
    if (this.seen.has(e.id)) { this.counts.duplicates++; return 'duplicate'; }
    return this.keep({ v: SCHEMA_VERSION, ...e }, now);
  }

  keep(e, now) {
    this.seen.set(e.id, now);
    this.buffer.push(e);
    this.counts.ingested++;
    if (this.onEvent && e.source === 'pumpportal') try { this.onEvent(e, now); } catch { /* the runner never blocks storage */ }
    if (this.buffer.length >= this.maxBuffer) this.flush(now);
    return 'buffered';
  }

  connected(now = Date.now()) {
    if (this.disconnectedAt != null) {
      this.sql.exec('INSERT OR REPLACE INTO p1_gaps VALUES (?,?,?)', this.disconnectedAt, now, this.gapReason || 'feed_disconnected');
      this.disconnectedAt = null;
    }
  }

  disconnected(now = Date.now(), reason = 'feed_disconnected') {
    if (this.disconnectedAt != null) return;
    this.disconnectedAt = now; this.gapReason = reason;
    this.sql.exec('INSERT OR REPLACE INTO p1_gaps VALUES (?,?,?)', now, null, reason);
  }

  flushIfDue(now = Date.now()) {
    if (this.buffer.length && now - this.lastFlush >= this.flushMs) this.flush(now);
    else if (!this.buffer.length && now - this.lastFlush >= this.flushMs) { this.lastFlush = now; this.prune(now); }
  }

  flush(now = Date.now()) {
    if (!this.buffer.length) return 0;
    const batch = this.buffer.slice().sort(order);
    try {
      this.txn(() => {
        this.sql.exec('INSERT INTO p1_chunks (schema, first_ms, last_ms, count, body) VALUES (?,?,?,?,?)', SCHEMA_VERSION,
          batch[0].ingestMs, Math.max(...batch.map(e => e.ingestMs)), batch.length, JSON.stringify(batch));
        for (const e of batch) if (e.kind === 'graduation')
          this.sql.exec('INSERT INTO p1_tokens (mint, graduated_ms, updated_ms) VALUES (?,?,?) ON CONFLICT(mint) DO UPDATE SET graduated_ms=COALESCE(graduated_ms, excluded.graduated_ms), updated_ms=excluded.updated_ms',
            e.mint, e.observedMs ?? e.ingestMs, now);
        if ((this.counts.chunks + 1) % 10 === 1)      // counters saved every 10th batch (~10 min) to save writes
          this.sql.exec("INSERT OR REPLACE INTO p1_meta VALUES ('counts', ?)", JSON.stringify({ ...this.counts, chunks: this.counts.chunks + 1 }));
      });
      this.counts.chunks++;
      this.buffer = [];
    } catch {
      this.counts.flushErrors++;            // keep the buffer; the next flush retries it
      if (this.buffer.length > 5 * this.maxBuffer) this.buffer = this.buffer.slice(-this.maxBuffer);
    }
    this.lastFlush = now;
    this.prune(now);
    return batch.length;
  }

  prune(now) {
    for (const [id, t] of this.seen) if (t < now - 2 * 3600000) this.seen.delete(id); else break;
    if (now - (this.lastPrune ?? 0) < 3600000) return;
    this.lastPrune = now;
    this.sql.exec('DELETE FROM p1_chunks WHERE last_ms < ?', now - this.retainMs);
    this.sql.exec('DELETE FROM p1_gaps WHERE end_ms IS NOT NULL AND end_ms < ?', now - this.retainMs);
  }

  // Item 008: deterministic replay. The same stored chunks always give the same ordered stream and hash, whatever
  // order they were written in or how often an event repeats.
  async replay(fromMs, toMs) {
    const rows = this.sql.exec('SELECT body FROM p1_chunks WHERE last_ms >= ? AND first_ms <= ? ORDER BY id', fromMs, toMs).toArray();
    const byId = new Map();
    for (const r of rows) for (const e of JSON.parse(r.body)) {
      const t = e.observedMs ?? e.ingestMs;
      if (t >= fromMs && t <= toMs && !byId.has(e.id)) byId.set(e.id, e);
    }
    const events = [...byId.values()].sort(order);
    const gaps = this.sql.exec('SELECT start_ms, end_ms, reason FROM p1_gaps WHERE start_ms <= ? AND (end_ms IS NULL OR end_ms >= ?) ORDER BY start_ms', toMs, fromMs).toArray();
    const kinds = {};
    for (const e of events) kinds[e.kind] = (kinds[e.kind] || 0) + 1;
    return { fromMs, toMs, events, count: events.length, kinds, gaps, complete: gaps.length === 0,
      hash: await sha256(JSON.stringify(events.map(e => [e.id, e.kind, e.mint, e.wallet, e.side, e.sol, e.tokens, e.observedMs ?? e.ingestMs]))) };
  }

  // Item 007/060: an alert and its outbox row are written in one transaction, keyed by subject + version + lifecycle,
  // so a repeat is ignored instead of posted twice.
  enqueue({ subject, lifecycle, ruleVersion, channel, payload }, now = Date.now()) {
    const id = [subject, ruleVersion, lifecycle].join('|');
    let created = false;
    this.txn(() => {
      const r = this.sql.exec('INSERT OR IGNORE INTO p1_alerts VALUES (?,?,?,?,?,?,?)', id, subject, lifecycle, ruleVersion, channel, JSON.stringify(payload), now);
      if (r.rowsWritten) { this.sql.exec('INSERT INTO p1_outbox (alert_id, due_ms) VALUES (?,?)', id, now); created = true; }
    });
    return { id, created };
  }

  // Delivers due outbox rows to the webhook for each channel. Shadow mode passes only a private test webhook.
  // Retry-After and 5xx back off; other 4xx and the 8th failure go to the dead-letter state (2). No mentions ever.
  async deliver(hooks, now = Date.now(), limit = 5) {
    const rows = this.sql.exec('SELECT o.alert_id, o.attempts, a.channel, a.payload FROM p1_outbox o JOIN p1_alerts a ON a.id = o.alert_id WHERE o.state = 0 AND o.due_ms <= ? ORDER BY o.due_ms LIMIT ?', now, limit).toArray();
    let sent = 0;
    for (const r of rows) {
      const url = hooks[r.channel];
      if (!url) { this.sql.exec('UPDATE p1_outbox SET due_ms = ?, last_error = ? WHERE alert_id = ?', now + 3600000, 'no_webhook_for_channel', r.alert_id); continue; }
      let status = 0, wait = 0, messageId = null, err = null;
      try {
        const body = { ...JSON.parse(r.payload), allowed_mentions: { parse: [] } };
        const res = await this.fetch(url + '?wait=true', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), redirect: 'manual' });
        status = res.status;
        if (res.ok) messageId = (await res.json().catch(() => ({}))).id ?? null;
        else if (status === 429) wait = Math.ceil((Number((await res.json().catch(() => ({}))).retry_after) || Number(res.headers.get('retry-after')) || 2) * 1000);
        else await res.arrayBuffer().catch(() => {});
      } catch { err = 'network'; }
      if (status >= 200 && status < 300) {
        this.sql.exec('UPDATE p1_outbox SET state = 1, attempts = attempts + 1, message_id = ?, delivered_ms = ?, last_error = NULL WHERE alert_id = ?', messageId, Date.now(), r.alert_id);
        this.counts.delivered++; sent++;
        continue;
      }
      const attempts = r.attempts + 1;
      const permanent = status >= 400 && status < 500 && status !== 429;
      const dead = permanent || attempts >= 8;
      const delay = wait || Math.min(600000, 1000 * 2 ** attempts);
      this.sql.exec('UPDATE p1_outbox SET state = ?, attempts = ?, due_ms = ?, last_error = ? WHERE alert_id = ?', dead ? 2 : 0, attempts, now + delay, err || 'http_' + status, r.alert_id);
      if (dead) this.counts.deadLettered++;
      if (status === 429) break;             // respect Discord's wait for the rest of this batch
    }
    return sent;
  }

  health(now = Date.now()) {
    const one = (q, ...p) => this.sql.exec(q, ...p).toArray()[0] || {};
    const chunks = one('SELECT COUNT(*) AS n, COALESCE(SUM(count),0) AS events, MIN(first_ms) AS oldest, MAX(last_ms) AS newest FROM p1_chunks');
    const day = one('SELECT COUNT(*) AS n, COALESCE(SUM(count),0) AS events FROM p1_chunks WHERE last_ms >= ?', now - DAY);
    const gaps = this.sql.exec('SELECT start_ms, end_ms, reason FROM p1_gaps WHERE start_ms >= ? ORDER BY start_ms DESC LIMIT 10', now - DAY).toArray();
    const ob = this.sql.exec('SELECT state, COUNT(*) AS n FROM p1_outbox GROUP BY state').toArray();
    return {
      phase: 1, mode: 'shadow', schemaVersion: SCHEMA_VERSION,
      storedChunks: chunks.n ?? 0, storedEvents: chunks.events ?? 0,
      oldest: chunks.oldest ? new Date(chunks.oldest).toISOString() : null,
      newest: chunks.newest ? new Date(chunks.newest).toISOString() : null,
      last24h: { chunks: day.n ?? 0, events: day.events ?? 0 },
      buffered: this.buffer.length, lastFlush: this.lastFlush ? new Date(this.lastFlush).toISOString() : null,
      feedGapOpen: this.disconnectedAt != null,
      gapsLast24h: gaps.map(g => ({ start: new Date(g.start_ms).toISOString(), end: g.end_ms ? new Date(g.end_ms).toISOString() : null, reason: g.reason })),
      outbox: Object.fromEntries(ob.map(r => [['pending', 'delivered', 'dead_letter'][r.state], r.n])),
      counts: this.counts,
    };
  }
}
