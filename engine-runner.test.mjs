import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { Platform } from './platform.js';
import { EngineRunner, Provider } from './engine-runner.js';
import * as E from './engines.js';

function sqlite() { const db = new DatabaseSync(':memory:'); return { db, exec(q, ...p) { const st = db.prepare(q);
  if (/^\s*(SELECT|WITH)/i.test(q)) { const rows = st.all(...p); return { toArray: () => rows, one: () => rows[0], rowsWritten: 0 }; }
  const r = st.run(...p); return { toArray: () => [], one: () => undefined, rowsWritten: Number(r.changes) }; } }; }
const b58 = i => String(i).padStart(5, '0').replace(/\d/g, d => 'ABCDEFGHJK'[d]);
const A = (p, i) => (p + b58(i) + 'a'.repeat(44)).slice(0, 44);
const pad = name => { const b = new Uint8Array(32); [...name].forEach((c, i) => { if (i < 32) b[i] = c.charCodeAt(0); }); return b; };
const MINT = A('Mnt', 1), CURVE = E.base58(pad('CURVE-OWNER-PLACEHOLDER')), DEV = A('Dev', 1);
const T0 = Date.UTC(2026, 11, 13, 19, 0, 0);
const res = (body, status = 200) => ({ ok: status < 300, status, json: async () => body, arrayBuffer: async () => {} });
function curveB64(rTok) { const b = new Uint8Array(49), v = new DataView(b.buffer); const vTok = rTok + 279_900_000, vSol = 30 * 1_073_000_000 / vTok;
  [vTok * 1e6, vSol * 1e9, rTok * 1e6, (vSol - 30) * 1e9, 1e15].forEach((x, i) => v.setBigUint64(8 + i * 8, BigInt(Math.round(x)), true)); return btoa(String.fromCharCode(...b)); }
function slice(owner, amount) { const b = new Uint8Array(40); const ob = new Uint8Array(32); [...owner].forEach((c, i) => { if (i < 32) ob[i] = c.charCodeAt(0); });
  b.set(ob); new DataView(b.buffer).setBigUint64(32, BigInt(Math.round(amount * 1e6)), true); return { account: { data: [btoa(String.fromCharCode(...b)), 'base64'] } }; }

function world({ rpc = true, top = 9e6 } = {}) {
  const now = T0 + 6 * 60_000;
  const trades = [];
  for (let i = 0; i < 40; i++) trades.push({ attributes: { block_number: 1000 + i * 3, block_timestamp: new Date(T0 + 20_000 + i * 8_000).toISOString(), tx_hash: 'h' + i, tx_from_address: A('Byr', i), kind: i % 4 === 3 ? 'sell' : 'buy',
    from_token_amount: i % 4 === 3 ? String(1000 + i) : '0.5', to_token_amount: i % 4 === 3 ? '0.4' : String(100_000 + i * 37), volume_in_usd: '30' } });
  // 60 holders with small balances (owners decoded back from bytes: compare via base58 of the same bytes)
  const holderOwners = Array.from({ length: 60 }, (_, i) => 'H' + String(i).padStart(3, '0'));
  const gpa = [slice('CURVE-OWNER-PLACEHOLDER', 600e6), ...holderOwners.map((o, i) => slice(o, i === 0 ? top : 2e6))];
  const calls = [];
  const f = async (url, init) => {
    calls.push(url.split('?')[0].replace(/\/pools\/multi\/.*/, '/pools/multi'));
    if (url.includes('/pools/multi/')) return res({ data: [{ attributes: { address: CURVE, base_token_price_native_currency: String(30 * 1_073_000_000 / 729_900_000 / 729_900_000), base_token_price_usd: '0.0000101', quote_token_price_usd: '58', market_cap_usd: null, fdv_usd: '20000',
      volume_usd: { m5: '6000' }, transactions: { m5: { buys: 60, sells: 40, buyers: 30 } }, reserve_in_usd: '9000' } }] });
    if (url.includes('/trades')) return res({ data: trades });
    if (url.includes('jup.ag')) return res({ outAmount: '400000000', priceImpactPct: '0.01', routePlan: [{ swapInfo: { label: 'Pump.fun' } }] });
    const body = JSON.parse(init.body);
    if (body.method === 'getAccountInfo' && body.params[0] === CURVE) return res({ result: { value: { data: [curveB64(450_000_000), 'base64'] } } });
    if (body.method === 'getAccountInfo') return res({ result: { value: { owner: E.TOKEN_PROGRAM, data: { parsed: { info: { mintAuthority: null, freezeAuthority: null } } } } } });
    if (body.method === 'getProgramAccounts') return res({ result: gpa });
    if (body.method === 'getSignaturesForAddress') return res({ result: Array.from({ length: 11 }, () => ({})) });
    return res({}, 404);
  };
  const s = sqlite();
  const platform = new Platform(s, {}).init(T0);
  const runner = new EngineRunner({ sql: s, platform, env: rpc ? { SOLANA_RPC_URL: 'https://rpc.example/?api-key=x' } : {}, fetch: f }).init(T0);
  platform.onEvent = (e, t) => runner.onEvent(e, t);
  platform.ingest({ txType: 'create', mint: MINT, name: 'Test', symbol: 'TST', traderPublicKey: DEV, bondingCurveKey: CURVE, pool: 'pump', solAmount: 0.5, initialBuy: 1e6, timestamp: T0 }, T0);
  return { s, platform, runner, now, calls, f };
}

test('launch -> screen -> evaluate -> snapshot -> shadow alert (all sources up)', async () => {
  const { s, platform, runner, now, calls } = world();
  assert.equal(runner.watch.get(MINT).pool, CURVE, 'pump.fun pool = bonding curve address');
  await runner.step(now);
  assert.equal(runner.counts.screened, 1); assert.equal(runner.counts.candidates, 1); assert.equal(runner.counts.evaluations, 1);
  const snap = JSON.parse(s.exec('SELECT features FROM p1_snapshots WHERE mint=?', MINT).one().features);
  assert.equal(snap.stage, 'new'); assert.ok(Math.abs(snap.curve.progress - (1 - 450 / 793.1)) < 1e-6);
  assert.equal(snap.concentration.holders, 60, 'the curve account is excluded from holders and the denominator');
  assert.equal(snap.security.status, 'HOLD', 'clean coin, but the bundle/sniper check needs trades back to launch');
  assert.ok(['PASS', 'HOLD', 'REJECT'].includes(snap.security.status));
  assert.equal(snap.authorities.status, 'PASS'); assert.equal(snap.execution.status, 'PASS'); assert.equal(snap.wallet.freshShare, 0, 'no buyer is fresh (11 signatures each)');
  assert.ok(calls.includes('https://lite-api.jup.ag/swap/v1/quote'));
  assert.equal(s.exec("SELECT COUNT(*) AS n FROM p1_outbox").one().n, 1, 'one shadow post');
  platform.flush(now);
  const stored = (await platform.replay(T0, now)).kinds;
  assert.equal(stored.launch, 1); assert.ok(stored.trade >= 30, 'GeckoTerminal trades stored as schema v1 events');
});

test('without an RPC URL every holder/authority/curve gate holds; nothing passes on missing data', async () => {
  const { s, runner, now } = world({ rpc: false });
  await runner.step(now);
  const f = JSON.parse(s.exec('SELECT features FROM p1_snapshots').one().features);
  assert.equal(f.stage, null); assert.equal(f.security.status, 'HOLD'); assert.equal(f.discovery.status, 'HOLD');
  assert.ok(f.security.missing.includes('holders')); assert.ok(f.security.missing.includes('token authorities'));
});

test('a concentrated holder is a confirmed REJECT and never reaches the shadow channel', async () => {
  const { s, runner, now } = world({ top: 80e6 });
  await runner.step(now);
  const f = JSON.parse(s.exec('SELECT features FROM p1_snapshots').one().features);
  assert.equal(f.security.status, 'REJECT'); assert.ok(f.security.fails.some(x => /largest holder|top 10/.test(x)));
  assert.equal(s.exec('SELECT COUNT(*) AS n FROM p1_outbox').one().n, 0);
});

test('provider: budget, rate limit, circuit breaker, latency stats', async () => {
  const p = new Provider('x', { perMinute: 2, dailyBudget: 3 });
  const ok = async () => res({ a: 1 });
  assert.equal((await p.call(ok, 'u', {}, { now: T0 })).ok, true);
  assert.equal((await p.call(ok, 'u', {}, { now: T0 })).ok, true);
  assert.equal((await p.call(ok, 'u', {}, { now: T0 })).skipped, true, 'per-minute cap');
  assert.equal((await p.call(ok, 'u', {}, { now: T0 + 61_000, units: 2 })).skipped, true, 'daily budget');
  const q = new Provider('y');
  await q.call(async () => res({}, 429), 'u', {}, { now: T0 });
  assert.equal(q.stats(T0).circuitOpen, true); assert.equal(q.stats(T0).rateLimited, 1);
  assert.equal((await q.call(ok, 'u', {}, { now: T0 + 1000 })).skipped, true);
  const z = new Provider('z'); for (let i = 0; i < 3; i++) await z.call(async () => res({}, 500), 'u', {}, { now: T0 });
  assert.equal(z.stats(T0).circuitOpen, true, '3 errors in a row open the circuit');
  assert.ok(p.stats(T0).p50Ms >= 0);
});

test('creator history rebuilt from stored launches and graduations', () => {
  const s = sqlite(); const platform = new Platform(s, {}).init(T0);
  for (let i = 0; i < 6; i++) platform.ingest({ txType: 'create', mint: A('Mnt', 10 + i), traderPublicKey: DEV, bondingCurveKey: A('Crv', 10 + i), timestamp: T0 + i }, T0 + i);
  platform.ingest({ txType: 'migration', mint: A('Mnt', 10), timestamp: T0 + 100 }, T0 + 100);
  platform.ingest({ txType: 'migration', mint: A('Mnt', 11), timestamp: T0 + 100 }, T0 + 100);
  platform.flush(T0 + 200);
  const r = new EngineRunner({ sql: s, platform, env: {}, fetch: async () => res({}) }).init(T0 + 300);
  assert.equal(E.creatorRep(r.creators.get(DEV)).label, 'proven'); assert.equal(r.creators.get(DEV).graduated, 2);
});

test('Gecko 429 falls back to batched RPC and records a HOLD without trade history', async () => {
  const {s,runner,now,f}=world();
  let batches=0;
  runner.fetch=async (url,init)=>{
    if(url.includes('geckoterminal')) return res({},429);
    if(init?.body && JSON.parse(init.body).method==='getMultipleAccounts') {
      batches++; return res({result:{value:[{owner:E.PUMP_PROGRAM,data:[curveB64(450_000_000),'base64']}]}});
    }
    return f(url,init);
  };
  await runner.step(now);
  assert.equal(batches,1); assert.equal(runner.counts.evaluations,1);
  const snap=JSON.parse(s.exec('SELECT features FROM p1_snapshots').one().features);
  assert.equal(snap.sources.screen,'solana_rpc'); assert.equal(snap.security.status,'HOLD');
  assert.equal(snap.discovery.status,'HOLD'); assert.equal(snap.wallet.freshShare,null);
});

test('RPC fallback rejects wrong account owner', async()=>{
  const {runner,now}=world();
  runner.fetch=async(url,init)=>url.includes('geckoterminal')?res({},429):res({result:{value:[{owner:E.TOKEN_PROGRAM,data:[curveB64(450_000_000),'base64']}]}});
  await runner.step(now); assert.equal(runner.counts.evaluations,0);
});

test('RPC budget survives runner restart and resets at UTC midnight', async()=>{
  const {s,platform,runner}=world();
  runner.rpc.dailyBudget=3;
  runner.fetch=async()=>res({result:123});
  assert.equal(await runner.rpcCall('test',[],2,T0),123);
  const next=new EngineRunner({sql:s,platform,env:{SOLANA_RPC_URL:'https://rpc.example',RPC_DAILY_CREDITS:'3'},fetch:runner.fetch}).init(T0);
  assert.equal(await next.rpcCall('test',[],2,T0),null);
  assert.equal(next.health(T0).rpcReservedToday,2);
  assert.equal(await next.rpcCall('test',[],2,T0+86400000),123);
});
test('evaluation pacing preserves queued candidates',async()=>{
  const {runner,now}=world();
  runner.lastEvaluation=now-1000; runner.lastScreen=now; runner.queue.push(MINT);
  await runner.step(now); assert.equal(runner.queue.length,1); assert.equal(runner.counts.evaluations,0);
});
test('rejection reasons appear in health',async()=>{
  const {runner,now}=world({top:80e6}); await runner.step(now);
  assert.ok(Object.keys(runner.health(now).rejectionDiagnostics).some(k=>k.startsWith('security_fail:')));
});

test('429 honors retry-after and persists restart cooldown', async () => {
  const sql=sqlite(), now=T0; sql.exec('CREATE TABLE p1_chunks(id INTEGER,last_ms INTEGER,body TEXT)');
  const r=new EngineRunner({sql,platform:null}).init(now);
  let requests=0;
  await r.gecko.call(async()=>{requests++;return {...res({},429),headers:new Headers({'retry-after':'600'})}},'https://example.invalid',{}, {now});
  assert.equal(r.gecko.openUntil,now+600000);
  const after=new EngineRunner({sql,platform:null}).init(now+1000);
  const response=await after.gecko.call(async()=>{requests++;return res({})},'https://example.invalid',{}, {now:now+1000});
  assert.equal(response.skipped,true);assert.equal(requests,1);
  assert.equal(after.gecko.allowed(now+600000),true);
});
test('evaluation pacing survives restart', async () => {
  const sql=sqlite(); sql.exec('CREATE TABLE p1_chunks(id INTEGER,last_ms INTEGER,body TEXT)'); const a=new EngineRunner({sql,platform:null}).init(T0);
  a.watch.set(MINT,{launchMs:T0});a.queue.push(MINT);a.lastScreen=T0;a.evaluate=async()=>{};
  await a.step(T0);const b=new EngineRunner({sql,platform:null}).init(T0+1000);
  b.watch.set(MINT,{launchMs:T0});b.queue.push(MINT);b.lastScreen=T0+1000;
  let n=0;b.evaluate=async()=>{n++};await b.step(T0+1000);
  assert.equal(n,0);assert.equal(b.queue.length,1);
});
import { HISTORY_DAYS, MAX_MINTS } from './engine-runner.js';
test('startup reads history one batch at a time and only the last days, so it cannot outgrow the object', () => {
  const now = 1.8e12, asked = []; let live = 0, most = 0;
  const sql = { exec(q, ...p) { if (!/FROM p1_chunks/.test(q)) return { toArray: () => [], rowsWritten: 0 };
    asked.push(p[0]); return { toArray() { throw Error('never load all batches'); }, *[Symbol.iterator]() { for (let i = 0; i < 5; i++) { live++; most = Math.max(most, live); yield { body: JSON.stringify([{ id: 'l' + i, kind: 'launch', mint: 'm' + i, wallet: 'dev', ingestMs: now }, { id: 'g' + i, kind: 'graduation', mint: 'm' + i, ingestMs: now }, { id: 'h' + i, kind: 'graduation', mint: 'm' + i, ingestMs: now }]) }; live--; } } }; } };
  const r = new EngineRunner({ sql, platform: null, env: {} }).init(now);
  assert.deepEqual(asked, [now - HISTORY_DAYS * 86400000]); assert.equal(most, 1);
  assert.equal(r.creators.get('dev').launches, 5); assert.equal(r.creators.get('dev').graduated, 5, 'a repeated graduation counts once');
  for (let i = 0; i < MAX_MINTS + 50; i++) r.onEvent({ kind: 'launch', mint: 'x' + i, wallet: 'w', ingestMs: 0 }, now, true);
  assert.equal(r.mintOwner.size, MAX_MINTS);
});
