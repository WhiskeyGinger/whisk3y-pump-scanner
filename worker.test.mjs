import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { Scanner } from './worker.js';

function ctx() {
  const db = new DatabaseSync(':memory:');
  const sql = { exec(q, ...p) { const st = db.prepare(q);
    if (/^\s*(SELECT|WITH)/i.test(q)) { const rows = st.all(...p); return { toArray: () => rows, one: () => rows[0], rowsWritten: 0 }; }
    const r = st.run(...p); return { toArray: () => [], one: () => undefined, rowsWritten: Number(r.changes) }; } };
  let alarm = null;
  return { db, storage: { sql, transactionSync: fn => { db.exec('BEGIN'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } },
    getAlarm: async () => alarm, setAlarm: async t => { alarm = t; } }, waitUntil: () => {} };
}
const HOOK = 'https://discord.com/api/webhooks/1/abc';
const MINT = 'So1ABCDE' + 'a'.repeat(36);

test('scanner records feed events in the platform and still queues its own alert', () => {
  const c = ctx(); const s = new Scanner(c, { DISCORD_LAUNCH_WEBHOOK: HOOK });
  s.wake = () => {};
  const raw = { txType: 'create', mint: MINT, name: 'X', symbol: 'X', solAmount: 1, initialBuy: 1e6, pool: 'pump' };
  s.platformCall(p => p.ingest(raw)); s.ingest(raw);
  assert.equal(s.platform.buffer.length, 1);
  assert.equal(c.storage.sql.exec('SELECT COUNT(*) AS n FROM events').one().n, 1, 'existing alert path unchanged');
  s.platform.flush(Date.now());
  assert.equal(c.storage.sql.exec('SELECT COUNT(*) AS n FROM p1_chunks').one().n, 1);
});

test('a broken platform never stops the existing alerts', () => {
  const c = ctx(); const s = new Scanner(c, { DISCORD_LAUNCH_WEBHOOK: HOOK });
  s.wake = () => {};
  s.platform.ingest = () => { throw new Error('boom'); };
  s.platformCall(p => p.ingest({})); s.ingest({ txType: 'create', mint: MINT, pool: 'pump' });
  assert.equal(s.platformError, 'platform_call_failed');
  assert.equal(c.storage.sql.exec('SELECT COUNT(*) AS n FROM events').one().n, 1);
});

test('kill switch: PLATFORM_ENABLED=false creates nothing', () => {
  const c = ctx(); const s = new Scanner(c, { DISCORD_LAUNCH_WEBHOOK: HOOK, PLATFORM_ENABLED: 'false' });
  assert.equal(s.platform, null);
  assert.equal(c.storage.sql.exec("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE 'p1_%'").one().n, 0);
});

test('health and replay routes include the platform', async () => {
  const c = ctx(); const s = new Scanner(c, { DISCORD_LAUNCH_WEBHOOK: HOOK });
  s.wake = () => {};
  s.platformCall(p => p.ingest({ txType: 'create', mint: MINT, pool: 'pump' }));
  const h = await (await s.fetch(new Request('https://internal/health'))).json();
  assert.match(h.version, /^1\.\d+\.\d+$/); assert.equal(h.engines.rules, 'p2-rules-v2.0'); assert.ok(h.storageWrites.rowsWritten >= 0); assert.equal(h.platform.mode, 'shadow'); assert.equal(h.platform.shadowWebhookConfigured, false);
  const r = await (await s.fetch(new Request('https://internal/platform-replay'))).json();
  assert.equal(r.count, 1); assert.equal(r.complete, true); assert.match(r.hash, /^[0-9a-f]{64}$/);
});

function scanner(c, fetcher) {
  const s = new Scanner(c, { DISCORD_LAUNCH_WEBHOOK: HOOK }); s.wake = () => {}; s.handshakeMs = 20; globalThis.fetch = fetcher; return s;
}
test('an unanswered handshake gives up, backs off, then stays quiet for over an hour, also across restarts', async () => {
  const real = globalThis.fetch, c = ctx(); let calls = 0; const hang = () => { calls++; return new Promise(() => {}); };
  try {
    let s = scanner(c, hang);
    await s.connect(); assert.equal(s.feedError, 'handshake_timeout'); assert.equal(s.connecting, null); assert.equal(s.feedStage, 'retry_wait'); assert.ok(s.nextConnect > Date.now());
    s = scanner(c, hang); assert.equal(s.failures, 1); await s.connect(); assert.equal(calls, 1, 'a restart keeps waiting');
    s.nextConnect = 0; await s.connect(); s.nextConnect = 0; await s.connect(); assert.equal(calls, 3);
    assert.equal(s.feedStage, 'cooldown'); assert.ok(s.nextConnect > Date.now() + 60 * 60000);
    s = scanner(c, hang); await s.connect(); assert.equal(calls, 3); assert.equal(s.feedStage, 'cooldown');
  } finally { globalThis.fetch = real; }
});
test('it connects again after the wait and a coin clears the failure count; a late answer is closed', async () => {
  const real = globalThis.fetch, c = ctx(), sock = () => ({ readyState: 1, sent: [], h: {}, addEventListener(k, f) { this.h[k] = f; }, accept() {}, send(m) { this.sent.push(m); }, close() { this.closed = true; } });
  try {
    const slow = sock(); let answer; let s = scanner(c, () => new Promise(r => { answer = r; }));
    await s.connect(); answer({ status: 101, webSocket: slow }); await new Promise(r => setTimeout(r, 5)); assert.ok(slow.closed); assert.equal(s.sock, null);
    const ws = sock(); s = scanner(c, async () => ({ status: 101, webSocket: ws })); s.nextConnect = 0; await s.connect();
    assert.equal(s.feedStage, 'connected'); assert.equal(ws.sent.length, 2); assert.equal(s.failures, 1);
    ws.h.message({ data: JSON.stringify({ txType: 'create', mint: MINT, pool: 'pump' }) }); assert.equal(s.failures, 0); assert.equal(s.feedStage, 'receiving');
    assert.equal(new Scanner(c, { DISCORD_LAUNCH_WEBHOOK: HOOK }).failures, 0);
  } finally { globalThis.fetch = real; }
});
test('a tick stays awake until the handshake is settled, and saves the result for the next start', async () => {
  const real = globalThis.fetch, c = ctx();
  try {
    let answer; const ws = { readyState: 1, addEventListener() {}, accept() {}, send() {}, close() {} };
    let s = scanner(c, () => new Promise(r => { answer = r; })); s.handshakeMs = 500; let done = false;
    const t = s.tick().then(() => { done = true; }); await new Promise(r => setTimeout(r, 30));
    assert.equal(done, false); assert.equal(s.saved().lastDialResult, 'no_answer_recorded');
    answer({ status: 101, webSocket: ws }); await t; assert.equal(s.feedStage, 'connected'); assert.equal(s.saved().lastDialResult, 'connected');
    const c2 = ctx(); s = scanner(c2, () => new Promise(() => {})); await s.tick(); assert.equal(s.saved().failuresInARow, 1);
    const h = await (await scanner(c2, () => { throw Error('must wait'); }).fetch(new Request('https://internal/health'))).json();
    assert.equal(h.saved.lastDialResult, 'failed'); assert.ok(h.saved.lastTick);
  } finally { globalThis.fetch = real; }
});
