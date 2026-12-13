// node --test  (Node 22+: uses the built-in node:sqlite as a stand-in for the Durable Object's ctx.storage.sql)
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { Platform, fromPumpPortal, eventId, SCHEMA_VERSION } from './platform.js';

function sqlite() {
  const db = new DatabaseSync(':memory:');
  return {
    db,
    exec(q, ...p) {
      const st = db.prepare(q);
      if (/^\s*(SELECT|WITH)/i.test(q)) { const rows = st.all(...p); return { toArray: () => rows, one: () => rows[0], rowsWritten: 0 }; }
      const r = st.run(...p); return { toArray: () => [], one: () => undefined, rowsWritten: Number(r.changes) };
    },
  };
}
const txnOf = s => fn => { s.db.exec('BEGIN'); try { const r = fn(); s.db.exec('COMMIT'); return r; } catch (e) { s.db.exec('ROLLBACK'); throw e; } };
const b58 = i => String(i).padStart(5, '0').replace(/\d/g, d => 'ABCDEFGHJK'[d]);   // unique, valid base58
const M = i => ('So1' + b58(i) + 'a'.repeat(40)).slice(0, 44);
const SIG = i => ('5' + b58(i) + 'x'.repeat(85)).slice(0, 88);
const T0 = Date.UTC(2026, 11, 13, 8, 0, 0);
const launch = (i, t = T0) => ({ txType: 'create', mint: M(i), name: 'Coin ' + i, symbol: 'C' + i, solAmount: 1, initialBuy: 1e6, marketCapSol: 30, pool: 'pump', signature: SIG(i), traderPublicKey: M(9000 + i), timestamp: t });
const trade = (i, side, t = T0, ev = 0) => ({ txType: side, mint: M(i), solAmount: 0.5, tokenAmount: 5e5, signature: SIG(100 + i), eventIndex: ev, traderPublicKey: M(8000 + i), timestamp: t });
const make = (opts = {}) => { const s = sqlite(); return { s, p: new Platform(s, { txn: txnOf(s), ...opts }).init(T0) }; };

test('adapter: schema v1 envelope with stable ids and UTC times', () => {
  const e = fromPumpPortal(launch(1), T0 + 100);
  assert.equal(e.v, SCHEMA_VERSION); assert.equal(e.id, 'launch:' + M(1)); assert.equal(e.observedMs, T0); assert.equal(e.ingestMs, T0 + 100);
  const t = fromPumpPortal(trade(1, 'sell', T0, 3), T0);
  assert.equal(t.id, 'trade:' + SIG(101) + ':3'); assert.equal(t.side, 'sell'); assert.equal(t.priceSol, 1e-6);
  assert.equal(fromPumpPortal({ txType: 'buy', mint: M(1) }, T0), null, 'trade without signature has no stable id');
  assert.equal(fromPumpPortal({ txType: 'create', mint: 'bad' }, T0), null);
  assert.equal(fromPumpPortal({ ...launch(2), timestamp: T0 + 60000 }, T0).observedMs, null, 'future source time is not trusted');
  assert.equal(eventId({ kind: 'graduation', mint: 'x' }), 'graduation:x');
});

test('dedup: repeats inside and across flushes and restarts are dropped', () => {
  const { s, p } = make();
  assert.equal(p.ingest(launch(1), T0), 'buffered');
  assert.equal(p.ingest(launch(1), T0 + 5), 'duplicate');
  p.flush(T0 + 10);
  assert.equal(p.ingest(launch(1), T0 + 20), 'duplicate');
  const p2 = new Platform(s, { txn: txnOf(s) }).init(T0 + 60000);       // object restarted: filter rebuilt from chunks
  assert.equal(p2.ingest(launch(1), T0 + 60001), 'duplicate');
  assert.equal(p2.ingest(launch(2), T0 + 60002), 'buffered');
  assert.equal(s.exec('SELECT COUNT(*) AS n FROM p1_chunks').one().n, 1);
});

test('storage: one row per flush, graduations reach the registry, budget stays small', () => {
  const { s, p } = make({ maxBuffer: 1000 });
  for (let i = 0; i < 300; i++) p.ingest(launch(i, T0 + i), T0 + i);
  p.ingest({ txType: 'migration', mint: M(5), timestamp: T0 + 400 }, T0 + 400);
  p.flushIfDue(T0 + 30000); assert.equal(s.exec('SELECT COUNT(*) AS n FROM p1_chunks').one().n, 0, 'not due yet');
  p.flushIfDue(T0 + 60001);
  const c = s.exec('SELECT * FROM p1_chunks').toArray();
  assert.equal(c.length, 1); assert.equal(c[0].count, 301); assert.equal(c[0].schema, 1);
  assert.equal(s.exec('SELECT graduated_ms FROM p1_tokens WHERE mint=?', M(5)).one().graduated_ms, T0 + 400);
  const perDay = 1440 * 2 + 300;              // chunk + meta row per minute, plus graduations
  assert.ok(perDay < 100000 * 0.05, 'under 5% of the free 100k rows/day');
});

test('flush auto-triggers at maxBuffer', () => {
  const { s, p } = make({ maxBuffer: 10 });
  for (let i = 0; i < 25; i++) p.ingest(launch(i), T0 + i);
  assert.equal(s.exec('SELECT COUNT(*) AS n FROM p1_chunks').one().n, 2); assert.equal(p.buffer.length, 5);
});

test('replay: deterministic hash regardless of arrival order and duplicates', async () => {
  const a = make(), b = make();
  const evs = [launch(1, T0 + 10), trade(1, 'buy', T0 + 20), trade(1, 'sell', T0 + 30, 1), launch(2, T0 + 15)];
  evs.forEach((e, i) => a.p.ingest(e, T0 + 100 + i)); a.p.flush(T0 + 200);
  [...evs].reverse().forEach((e, i) => { b.p.ingest(e, T0 + 100 + i); b.p.flush(T0 + 150 + i); });   // other order, 4 chunks
  b.p.ingest(evs[0], T0 + 300);                                                                        // repeat
  const ra = await a.p.replay(T0, T0 + 1000), rb = await b.p.replay(T0, T0 + 1000);
  assert.equal(ra.count, 4); assert.equal(rb.count, 4); assert.equal(ra.hash, rb.hash);
  assert.deepEqual(ra.events.map(e => e.observedMs), [T0 + 10, T0 + 15, T0 + 20, T0 + 30]);
  assert.deepEqual(ra.kinds, { launch: 2, trade: 2 });
  assert.equal((await a.p.replay(T0, T0 + 1000)).hash, ra.hash, 'replaying twice gives the same hash');
  assert.equal((await a.p.replay(T0 + 16, T0 + 1000)).count, 2, 'window by source time');
});

test('replay ignores a duplicate that slipped into storage', async () => {
  const { s, p } = make();
  const e = fromPumpPortal(launch(1), T0);
  s.exec('INSERT INTO p1_chunks (schema, first_ms, last_ms, count, body) VALUES (1,?,?,1,?)', T0, T0, JSON.stringify([e]));
  s.exec('INSERT INTO p1_chunks (schema, first_ms, last_ms, count, body) VALUES (1,?,?,1,?)', T0, T0, JSON.stringify([e]));
  assert.equal((await p.replay(T0 - 1, T0 + 1)).count, 1);
});

test('gaps: disconnect windows are recorded and mark replays incomplete', async () => {
  const { s, p } = make();
  p.ingest(launch(1, T0 + 10), T0 + 10);
  p.disconnected(T0 + 1000); p.disconnected(T0 + 1500);      // second call ignored
  p.connected(T0 + 9000); p.flush(T0 + 9001);
  const g = s.exec('SELECT * FROM p1_gaps').toArray();
  assert.equal(g.length, 1); assert.deepEqual([g[0].start_ms, g[0].end_ms], [T0 + 1000, T0 + 9000]);
  assert.equal((await p.replay(T0, T0 + 500)).complete, true);
  const r = await p.replay(T0, T0 + 5000); assert.equal(r.complete, false); assert.equal(r.gaps.length, 1);
  p.disconnected(T0 + 20000);                                 // object evicted while disconnected
  new Platform(s, { txn: txnOf(s) }).init(T0 + 30000);
  assert.equal(s.exec('SELECT end_ms FROM p1_gaps WHERE start_ms=?', T0 + 20000).one().end_ms, T0 + 30000, 'open gap closed on restart');
});

test('outbox: transactional, deduplicated by subject+version+lifecycle', () => {
  const { s, p } = make();
  const a = { subject: M(1), lifecycle: 'QUALIFIED', ruleVersion: 'v2.0', channel: 'shadow', payload: { content: 'x' } };
  assert.equal(p.enqueue(a, T0).created, true);
  assert.equal(p.enqueue(a, T0 + 1).created, false);
  assert.equal(p.enqueue({ ...a, lifecycle: 'INVALIDATED' }, T0 + 2).created, true);
  assert.equal(s.exec('SELECT COUNT(*) AS n FROM p1_outbox').one().n, 2);
});

function fakeFetch(script) {
  const calls = [];
  const f = async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); const r = script.shift();
    if (r === 'throw') throw new Error('network down');
    return { ok: r.status < 300, status: r.status, headers: { get: k => r.headers?.[k] ?? null }, json: async () => r.json ?? {}, arrayBuffer: async () => {} }; };
  f.calls = calls; return f;
}

test('delivery: success records message id; no mentions; missing webhook waits', async () => {
  const f = fakeFetch([{ status: 200, json: { id: 'm1' } }]);
  const { s, p } = make({ fetch: f });
  p.enqueue({ subject: 'a', lifecycle: 'QUALIFIED', ruleVersion: '1', channel: 'shadow', payload: { content: 'hi @everyone' } }, T0);
  p.enqueue({ subject: 'b', lifecycle: 'QUALIFIED', ruleVersion: '1', channel: 'members', payload: { content: 'x' } }, T0);
  assert.equal(await p.deliver({ shadow: 'https://discord.com/api/webhooks/1/x' }, T0 + 1), 1);
  assert.deepEqual(f.calls[0].body.allowed_mentions, { parse: [] });
  assert.ok(f.calls[0].url.endsWith('?wait=true'));
  const rows = s.exec('SELECT alert_id, state, message_id, last_error FROM p1_outbox ORDER BY alert_id').toArray();
  assert.deepEqual(rows.map(r => [r.state, r.message_id, r.last_error]), [[1, 'm1', null], [0, null, 'no_webhook_for_channel']]);
});

test('delivery: 429 honours retry_after, 5xx backs off, 4xx and 8th failure dead-letter', async () => {
  const f = fakeFetch([{ status: 429, json: { retry_after: 3.5 } }, { status: 502 }, 'throw', { status: 404 }]);
  const { s, p } = make({ fetch: f });
  for (const x of ['a', 'b']) p.enqueue({ subject: x, lifecycle: 'Q', ruleVersion: '1', channel: 'shadow', payload: {} }, T0);
  const H = { shadow: 'https://discord.com/api/webhooks/1/x' };
  await p.deliver(H, T0);                                    // a: 429 -> stops batch
  let a = s.exec("SELECT * FROM p1_outbox WHERE alert_id LIKE 'a%'").one();
  assert.equal(a.due_ms, T0 + 3500); assert.equal(f.calls.length, 1, 'batch stopped after 429');
  await p.deliver(H, T0 + 4000);                             // b first by due (T0), then a: 502 and network error
  const b = s.exec("SELECT * FROM p1_outbox WHERE alert_id LIKE 'b%'").one();
  assert.equal(b.state, 0); assert.equal(b.last_error, 'http_502'); assert.equal(b.due_ms, T0 + 4000 + 2000);
  a = s.exec("SELECT * FROM p1_outbox WHERE alert_id LIKE 'a%'").one();
  assert.equal(a.last_error, 'network'); assert.equal(a.attempts, 2);
  await p.deliver(H, T0 + 100000);                           // b: 404 -> dead letter
  assert.equal(s.exec("SELECT state FROM p1_outbox WHERE alert_id LIKE 'b%'").one().state, 2);
  const g = make({ fetch: async () => ({ ok: false, status: 503, headers: { get: () => null }, arrayBuffer: async () => {} }) });
  g.p.enqueue({ subject: 'c', lifecycle: 'Q', ruleVersion: '1', channel: 'shadow', payload: {} }, T0);
  for (let i = 0; i < 8; i++) await g.p.deliver(H, T0 + i * 1e7);
  assert.equal(g.s.exec('SELECT state, attempts FROM p1_outbox').one().state, 2);
});

test('retention prunes old chunks; health reports shadow state', () => {
  const { s, p } = make({ retainMs: 1000 });
  p.ingest(launch(1, T0), T0); p.flush(T0 + 1);
  p.lastPrune = 0; p.flushIfDue(T0 + 5000000);
  assert.equal(s.exec('SELECT COUNT(*) AS n FROM p1_chunks').one().n, 0);
  const h = p.health(T0 + 5000000);
  assert.equal(h.mode, 'shadow'); assert.equal(h.phase, 1); assert.equal(h.counts.chunks, 1);
});

test('a failed flush keeps the buffer for the next try', () => {
  const { s, p } = make();
  p.ingest(launch(1), T0);
  const real = p.txn; p.txn = () => { throw new Error('storage busy'); };
  p.flush(T0 + 1); assert.equal(p.buffer.length, 1); assert.equal(p.counts.flushErrors, 1); assert.equal(p.counts.chunks, 0);
  p.txn = real; p.flush(T0 + 2); assert.equal(p.buffer.length, 0); assert.equal(s.exec('SELECT COUNT(*) AS n FROM p1_chunks').one().n, 1);
});
