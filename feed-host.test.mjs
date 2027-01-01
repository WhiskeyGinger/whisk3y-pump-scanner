import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Scanner } from './worker.js';
import { runFeed } from './feed-host.js';
import { timed } from './timed.js';
const HOOK = 'https://discord.com/api/webhooks/1/abc', MINT = 'So1ABCDE' + 'a'.repeat(36), tick = (ms = 5) => new Promise(r => setTimeout(r, ms));
// Two ends of one socket.
function pair() {
  const end = () => ({ readyState: 1, h: {}, got: [], att: null, wait: [], ok: false, accept() { this.ok = true; for (const f of this.wait.splice(0)) queueMicrotask(f); }, addEventListener(k, f) { (this.h[k] ??= []).push(f); }, emit(k, e) { for (const f of this.h[k] || []) f(e); },
    serializeAttachment(a) { this.att = structuredClone(a); }, deserializeAttachment() { return this.att; },
    send(m) { if (this.readyState !== 1) throw Error('closed'); const o = this.other; o.got.push(m); const f = () => o.onmsg ? o.onmsg(m) : o.emit('message', { data: m }); o.ok || o.onmsg ? queueMicrotask(f) : o.wait.push(f); },   // like the real one: nothing is delivered before accept()
    close() { if (this.readyState !== 1) return; this.readyState = 3; const o = this.other; if (o.readyState === 1) queueMicrotask(() => { o.readyState = 3; o.onclose ? o.onclose() : o.emit('close', { code: 1000 }); }); } });
  const a = end(), b = end(); a.other = b; b.other = a; return [a, b];
}
function rig(env = {}) {
  const db = new DatabaseSync(':memory:'), sql = { exec(q, ...p) { const st = db.prepare(q); if (/^\s*(SELECT|WITH)/i.test(q)) { const r = st.all(...p); return { toArray: () => r, one: () => r[0], rowsWritten: 0 }; } const r = st.run(...p); return { toArray: () => [], one: () => undefined, rowsWritten: Number(r.changes) }; } };
  const socks = [], c = { storage: { sql, transactionSync: f => f(), getAlarm: async () => 1, setAlarm: async () => {} }, waitUntil() {}, getWebSockets: () => socks, acceptWebSocket(w) { socks.push(w); w.onmsg = m => s.webSocketMessage(w, m); w.onclose = () => s.webSocketClose(w); } };
  const e = { DISCORD_LAUNCH_WEBHOOK: HOOK, FEED_HOST: 'worker', ...env }, s = new Scanner(c, e); s.wakes = []; s.wake = ms => s.wakes.push(ms);
  const stub = { fetch: async (u, o) => s.fetch({ url: u, method: 'GET', headers: new Headers(o?.headers) }) };
  const open = { now: 0, max: 0, all: [] }, feed = async () => { const [mine, theirs] = pair(); open.now++; open.max = Math.max(open.max, open.now); open.all.push(theirs); theirs.emit = (k) => { if (k === 'close') open.now--; }; const was = mine.close.bind(mine); return { status: 101, webSocket: mine }; };
  return { s, e, stub, open, feed, sql, gaps: () => sql.exec('SELECT reason,end_ms FROM p1_gaps ORDER BY start_ms').toArray() };
}
const real = { R: globalThis.Response, P: globalThis.WebSocketPair };
test.before(() => { globalThis.WebSocketPair = class { constructor() { const [a, b] = pair(); this[0] = a; this[1] = b; } };
  globalThis.Response = class extends real.R { constructor(b, i) { if (i?.status === 101) { super(null); Object.defineProperty(this, 'status', { value: 101 }); this.webSocket = i.webSocket; } else super(b, i); } }; });
test.after(() => { globalThis.Response = real.R; globalThis.WebSocketPair = real.P; });
const L = { maxMs: 5000, standbyMs: 5000, beatMs: 1000, handshakeMs: 50 }, nap = () => tick(1);

test('the worker holds the socket; the object gets every message in order, runs the same alert path and never dials itself', async () => {
  const r = rig(), run = runFeed(r.e, r.stub, { fetcher: r.feed, limits: L, sleep: nap }); await tick();
  assert.equal(r.s.feedLive(), true); assert.equal(r.s.feedStage, 'connected'); assert.equal(r.s.sock, null); assert.deepEqual(r.open.all[0].got.map(x => JSON.parse(x).method), ['subscribeNewToken', 'subscribeMigration']);
  r.open.all[0].send(JSON.stringify({ txType: 'create', mint: MINT, pool: 'pump' })); await tick();
  assert.equal(r.sql.exec('SELECT COUNT(*) AS n FROM events').one().n, 1); assert.equal(r.s.platform.buffer.length, 1); assert.equal(r.s.feedStage, 'receiving'); assert.equal(r.s.alphaFeed(0).feedConnected, true);
  const f = globalThis.fetch; globalThis.fetch = () => { throw Error('a second connection'); }; try { await r.s.tick(); await r.s.connect(); } finally { globalThis.fetch = f; } assert.equal(r.s.feedLive(), true);
  assert.equal(await runFeed(r.e, r.stub, { fetcher: () => assert.fail('busy'), limits: L }), 'busy'); r.s.retire(r.s.host()); assert.equal(await run, 'object_closed'); assert.equal(r.open.max, 1);
});
test('handover: the next worker dials only after the old connection is closed', async () => {
  const r = rig(); r.s.handMs = 0; const a = runFeed(r.e, r.stub, { fetcher: r.feed, limits: L, sleep: nap }); await tick();
  const b = runFeed(r.e, r.stub, { fetcher: r.feed, limits: L, sleep: nap }); assert.equal(await a, 'handed_over'); await tick();
  assert.equal(r.open.all.length, 2); assert.equal(r.open.max, 1); assert.equal(r.s.feedLive(), true); assert.equal(r.s.handovers, 1); assert.equal(r.s.failures, 0); assert.deepEqual(r.gaps().map(g => [g.reason, g.end_ms > 0]), [['feed_handover', true]]);
  r.s.retire(r.s.host()); await b;
});
test('a worker that disappears: this object dials itself after 5 s, and the next minute hands it back', async () => {
  const r = rig(); r.s.retire = Scanner.prototype.retire; const a = runFeed(r.e, r.stub, { fetcher: r.feed, limits: L, sleep: nap }); await tick();
  const w = r.s.host(); w.readyState = 3; await r.s.webSocketClose(w); assert.equal(r.s.feedError, 'feed_worker_lost'); assert.deepEqual(r.s.wakes, [5000]); assert.ok(r.s.nextConnect > Date.now() + 4000); w.other.emit('close', {}); await a; await tick(); assert.equal(r.open.now, 0);
  assert.equal(await runFeed(r.e, r.stub, { fetcher: () => assert.fail('too early'), limits: L }), 'busy');
  const f = globalThis.fetch; globalThis.fetch = r.feed; try { r.s.nextConnect = 0; await r.s.connect(); } finally { globalThis.fetch = f; } assert.equal(r.s.hostHealth().heldBy, 'object');
  const b = runFeed(r.e, r.stub, { fetcher: r.feed, limits: L, sleep: nap }); await tick(); assert.equal(r.s.hostHealth().heldBy, 'worker'); assert.equal(r.open.max, 1); r.s.retire(r.s.host()); await b;
});
test('refusals and silence keep today\'s waiting times; nobody dials during them', async () => {
  let r = rig(); assert.equal(await runFeed(r.e, r.stub, { fetcher: async () => ({ status: 429 }), limits: L }), 'refused'); await tick(); assert.equal(r.s.feedStage, 'cooldown'); assert.equal(r.s.feedHandshakeStatus, 429); assert.ok(r.s.nextConnect > Date.now() + 3500000);
  assert.equal(await runFeed(r.e, r.stub, { fetcher: () => assert.fail('cooldown'), limits: L }), 'busy');
  r = rig(); for (let i = 1; i < 4; i++) { r.s.nextConnect = 0; assert.equal(await runFeed(r.e, r.stub, { fetcher: () => new Promise(() => {}), limits: L }), 'failed'); await tick(); assert.equal(r.s.failures, i); } assert.ok(r.s.nextConnect > Date.now() + 60 * 60000);
  r = rig(); const a = runFeed(r.e, r.stub, { fetcher: r.feed, limits: L, sleep: nap }); await tick(); r.open.all[0].send('{"message":"rate limit error"}'); await a; await tick(); assert.equal(r.s.feedStage, 'cooldown'); assert.equal(r.s.feedLive(), false); assert.ok(r.s.nextConnect > Date.now() + 3500000);
});
test('a silent worker or feed is replaced; switching back and switching off close it', async () => {
  for (const [name, set] of [['silent', s => { s.born = 0; s.lastBeat = Date.now() - 46000; }], ['no feed', s => { s.born = 0; s.lastWire = Date.now() - 121000; }]]) { const r = rig(), a = runFeed(r.e, r.stub, { fetcher: r.feed, limits: L, sleep: nap }); await tick(); set(r.s); await r.s.tick(); assert.equal(r.s.feedLive(), false, name); await a; }
  let r = rig(), a = runFeed(r.e, r.stub, { fetcher: r.feed, limits: L, sleep: nap }); await tick(); r.s.env = { ...r.e, FEED_HOST: 'object' }; await r.s.tick(); assert.equal(r.s.feedLive(), false); await a; assert.equal(await runFeed(r.s.env, r.stub), 'off'); assert.equal((await r.stub.fetch('https://internal/feed-host', { headers: { upgrade: 'websocket' } })).status, 409);
  r = rig(); a = runFeed(r.e, r.stub, { fetcher: r.feed, limits: L, sleep: nap }); await tick(); r.s.env = { ...r.e, ENABLED: 'false' }; await r.s.tick(); assert.equal(r.s.feedLive(), false); await a;
});
test('timed: the limit covers the body, the timer ends with the answer, and no source goes back to AbortSignal.timeout', async () => {
  const before = process.getActiveResourcesInfo().filter(x => x === 'Timeout').length, r = await timed(async () => new Response('{"a":1}', { status: 201, headers: { 'retry-after': '3' } }), 60000);
  assert.equal(process.getActiveResourcesInfo().filter(x => x === 'Timeout').length, before); assert.equal(r.status, 201); assert.equal(r.headers.get('retry-after'), '3'); assert.deepEqual(await r.json(), { a: 1 });
  await assert.rejects(timed(s => new Promise((_, no) => s.addEventListener('abort', () => no(s.reason))), 10), e => e.name === 'TimeoutError' && /timeout/.test(e.message));
  const slow = s => new Response(new ReadableStream({ start(c) { s.addEventListener('abort', () => c.error(s.reason)); } })); await assert.rejects(timed(async s => slow(s), 10), e => e.name === 'TimeoutError');
  for (const f of ['worker.js', 'engine-runner.js', 'platform.js', 'feed-host.js']) assert.doesNotMatch(readFileSync(new URL(f, import.meta.url), 'utf8'), /AbortSignal\.timeout/, f);
});
