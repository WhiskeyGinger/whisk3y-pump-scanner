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
