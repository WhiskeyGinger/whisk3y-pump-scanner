// WHISK3Y Phase 2 runner (shadow mode): feeds the pure engines in engines.js from free data sources, records a feature
// snapshot per evaluation and sends summaries only to the private shadow webhook. Never trades, never posts to members.
//
// Sources (free-first, blueprint page 5): PumpPortal launch/graduation feed (already connected), GeckoTerminal public API
// (pool screens up to 30 per call, last 300 trades per pool), Solana RPC (SOLANA_RPC_URL, e.g. Helius free plan: curve
// state, mint authorities, holders, wallet freshness), Jupiter lite API (sell simulation). Each adapter has a budget,
// a circuit breaker and p50/p95 latency (items 015, 017). Missing data never passes a gate: it holds.
import * as E from './engines.js';
import { timed } from './timed.js';

const GT = 'https://api.geckoterminal.com/api/v2/networks/solana';
const JUP = 'https://lite-api.jup.ag/swap/v1/quote';
const MIN = 60_000;
const num = x => x == null || x === '' || !Number.isFinite(Number(x)) ? null : Number(x);

export class Provider {
  constructor(name, { perMinute = 20, dailyBudget = Infinity, cost = () => 1 } = {}) {
    Object.assign(this, { name, perMinute, dailyBudget, cost });
    this.calls = 0; this.errors = 0; this.rateLimited = 0; this.lat = []; this.lastError = null; this.openUntil = 0;
    this.minute = { at: 0, n: 0 }; this.day = { key: '', used: 0 }; this.fails = 0; this.onTrip = null;
  }
  allowed(now, units = 1) {
    if (now < this.openUntil) return false;
    if (now - this.minute.at >= MIN) this.minute = { at: now, n: 0 };
    const key = new Date(now).toISOString().slice(0, 10);
    if (this.day.key !== key) this.day = { key, used: 0 };
    return this.minute.n < this.perMinute && this.day.used + units <= this.dailyBudget;
  }
  async call(fetchFn, url, init, { now = Date.now(), units = 1 } = {}) {
    if (!this.allowed(now, units)) return { ok: false, skipped: true };
    this.minute.n++; this.day.used += units; this.calls++;
    const t0 = Date.now();
    try {
      const res = await timed(signal => fetchFn(url, { ...init, signal, redirect: 'manual' }), 10_000);
      this.lat.push(Date.now() - t0); if (this.lat.length > 200) this.lat.shift();
      if (res.status === 429) { this.rateLimited++; const header = res.headers?.get?.('retry-after'); const secs = Number(header); const retry = header && Number.isFinite(secs) && secs >= 0 ? secs * 1000 : header ? Date.parse(header) - now : 0; this.trip(now, Math.max(2 * MIN, Number.isFinite(retry) ? retry : 0), 'http_429'); await res.arrayBuffer().catch(() => {}); return { ok: false, status: 429 }; }
      if (!res.ok) { this.errors++; this.fail(now, 'http_' + res.status); await res.arrayBuffer().catch(() => {}); return { ok: false, status: res.status }; }
      const body = await res.json();
      this.fails = 0;
      return { ok: true, body, ms: Date.now() - t0 };
    } catch (e) { this.errors++; this.fail(now, e?.name === 'TimeoutError' ? 'timeout' : 'network'); return { ok: false }; }
  }
  fail(now, why) { this.lastError = why; if (++this.fails >= 3) this.trip(now, 5 * MIN, why); }
  trip(now, ms, why) { this.lastError = why; this.openUntil = now + ms; this.fails = 0; this.onTrip?.(this.openUntil, why); }
  stats(now = Date.now()) {
    const s = [...this.lat].sort((a, b) => a - b), q = p => s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : null;
    return { calls: this.calls, errors: this.errors, rateLimited: this.rateLimited, p50Ms: q(0.5), p95Ms: q(0.95), lastError: this.lastError,
      circuitOpen: now < this.openUntil, backoffUntil: this.openUntil > now ? new Date(this.openUntil).toISOString() : null, usedToday: this.day.used, dailyBudget: Number.isFinite(this.dailyBudget) ? this.dailyBudget : null };
  }
}

export const HISTORY_DAYS = 3, MAX_MINTS = 80_000;
export class EngineRunner {
  constructor({ sql, platform, env = {}, fetch: f }) {
    this.sql = sql; this.platform = platform; this.env = env;
    this.fetch = f || ((...a) => fetch(...a));
    this.rpcUrl = /^https:\/\//.test(env.SOLANA_RPC_URL || '') ? env.SOLANA_RPC_URL : null;
    this.gecko = new Provider('geckoterminal', { perMinute: Number(env.GECKO_PER_MINUTE) || 20 });
    this.rpc = new Provider('solana_rpc', { perMinute: 120, dailyBudget: Number(env.RPC_DAILY_CREDITS) || 10_000 });
    this.jup = new Provider('jupiter', { perMinute: 30 });
    this.watch = new Map();          // mint -> token state
    this.creators = new Map();       // creator wallet -> { launches, graduated, rugs }
    this.mintOwner = new Map();      // mint -> creator wallet, until it graduates (oldest first, bounded)
    this.ledger = new Map();         // wallet -> fills (bounded)
    this.coBuy = new Map();          // 'a|b' -> count of tokens co-bought in the same block
    this.queue = [];                 // mints waiting for a full evaluation
    this.counts = { screened: 0, candidates: 0, evaluations: 0, PASS: 0, HOLD: 0, REJECT: 0, discoveryPass: 0, shadowQueued: 0, errors: 0 };
    this.lastScreen = 0; this.lastError = null; this.lastEvaluation = 0; this.reasons = {};
    this.solUsd = null; this.solUsdAt = 0;
  }

  // Rebuild creator history and the watch list from stored platform batches (reads only).
  init(now = Date.now()) {
    this.sql.exec('CREATE TABLE IF NOT EXISTS p2_rpc_budget (day TEXT PRIMARY KEY, used INTEGER NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS p2_runtime (key TEXT PRIMARY KEY, value INTEGER NOT NULL)');
    const saved = new Map(this.sql.exec('SELECT key,value FROM p2_runtime').toArray().map(r => [r.key,r.value]));
    this.lastEvaluation = saved.get('lastEvaluation') || 0;
    for (const p of [this.gecko,this.rpc,this.jup]) {
      p.openUntil = saved.get('cooldown:'+p.name) || 0;
      p.onTrip = until => {
        try { this.sql.exec('INSERT INTO p2_runtime VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=MAX(value,excluded.value)', 'cooldown:'+p.name,until); }
        catch { this.lastError='cooldown_storage_failed'; }
      };
    }
    // One batch at a time and only the last days: loading everything at once outgrew the 128 MB an object may use (Dec 21 outage:
    // it crashed at every start, so the launch feed never connected). The stored batches themselves are kept for 30 days as before.
    const rows = this.sql.exec('SELECT body FROM p1_chunks WHERE last_ms >= ? ORDER BY id', now - HISTORY_DAYS * 86400_000);
    for (const r of rows[Symbol.iterator] ? rows : rows.toArray()) for (const e of JSON.parse(r.body)) this.onEvent(e, now, true);
    return this;
  }

  onEvent(e, now = Date.now(), replay = false) {
    if (!e || !e.mint) return;
    if (e.kind === 'launch') {
      if (e.wallet) { const c = this.creators.get(e.wallet) || { launches: 0, graduated: 0, rugs: 0 }; if (!this.mintOwner.has(e.mint)) { c.launches++; this.mintOwner.set(e.mint, e.wallet); if (this.mintOwner.size > MAX_MINTS) this.mintOwner.delete(this.mintOwner.keys().next().value); } this.creators.set(e.wallet, c); }
      const t = e.observedMs ?? e.ingestMs;
      if (now - t < 120 * MIN && !this.watch.has(e.mint)) this.watch.set(e.mint, { mint: e.mint, launchMs: t, creator: e.wallet, curveKey: e.curveKey || null, name: e.name, symbol: e.symbol, migratedMs: null, pool: e.curveKey || null, evals: 0 });
    } else if (e.kind === 'graduation') {
      const w = this.watch.get(e.mint);
      const t = e.observedMs ?? e.ingestMs;
      if (w) { w.migratedMs ??= t; w.pool = null; }        // the PumpSwap pool is looked up on the next screen
      const owner = this.mintOwner.get(e.mint);            // set to null once counted, so a repeat never counts twice
      if (owner) { this.creators.get(owner).graduated++; this.mintOwner.set(e.mint, null); }
    }
  }

  prune(now) {
    for (const [m, w] of this.watch) {
      const age = (now - (w.migratedMs ?? w.launchMs)) / MIN;
      if (age > 125 || (!w.migratedMs && (now - w.launchMs) / MIN > 95)) this.watch.delete(m);
    }
    if (this.ledger.size > 20_000) for (const k of [...this.ledger.keys()].slice(0, this.ledger.size - 15_000)) this.ledger.delete(k);
    if (this.coBuy.size > 50_000) this.coBuy.clear();
  }

  // One step per alarm tick: at most one screen call and one evaluation, so a tick stays small.
  async step(now = Date.now()) {
    this.prune(now);
    if (now - this.lastScreen >= 30_000) { this.lastScreen = now; await this.screen(now).catch(() => { this.counts.errors++; this.lastError = 'screen_failed'; }); }
    if (this.lastEvaluation && now - this.lastEvaluation < 180_000) return;
    const mint = this.queue.shift();
    if (mint && this.watch.has(mint)) {
      try { this.sql.exec('INSERT INTO p2_runtime VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value','lastEvaluation',now); }
      catch { this.lastError='evaluation_pacing_storage_failed'; return; }
      this.lastEvaluation = now;
    }
    if (mint && this.watch.has(mint)) await this.evaluate(mint, now).catch(e => { this.counts.errors++; this.lastError = 'evaluate_failed'; });
  }

  async screen(now) {
    // Graduated coins first need their pool address (one call each, cached).
    const needPool = [...this.watch.values()].find(w => w.migratedMs && !w.pool && !w.poolTried && now - (w.poolAttemptAt || 0) >= 5 * MIN);
    if (needPool) {
      needPool.poolTried = true; needPool.poolAttemptAt = now;
      const r = await this.gecko.call(this.fetch, `${GT}/tokens/${needPool.mint}/pools?page=1`, {}, { now });
      if (r.ok) { const p = (r.body.data || []).filter(x => (x.relationships?.dex?.data?.id || '') !== 'pump-fun').sort((a, b) => num(b.attributes?.reserve_in_usd) - num(a.attributes?.reserve_in_usd))[0];
        if (p) { needPool.pool = p.attributes.address; needPool.poolDex = p.relationships?.dex?.data?.id; } }
      if (!needPool.pool) { needPool.poolTried = false; await this.screenRpc(now); }
      return;
    }
    const due = [...this.watch.values()].filter(w => w.pool && (now - (w.migratedMs ?? w.launchMs)) >= 2 * MIN && now - (w.screenedAt || 0) >= 2 * MIN)
      .sort((a, b) => (a.screenedAt || 0) - (b.screenedAt || 0)).slice(0, 30);
    if (!due.length) { await this.screenRpc(now); return; }
    const r = await this.gecko.call(this.fetch, `${GT}/pools/multi/${due.map(w => w.pool).join(',')}`, {}, { now });
    if (!r.ok) { await this.screenRpc(now); return; }
    const byPool = new Map((r.body.data || []).map(p => [p.attributes?.address, p.attributes]));
    for (const w of due) {
      w.screenedAt = now;
      const a = byPool.get(w.pool);
      if (!a) continue;
      this.counts.screened++;
      const tx = a.transactions?.m5 || {};
      const priceSol = num(a.base_token_price_native_currency);
      const quoteUsd = num(a.quote_token_price_usd);
      if (quoteUsd) { this.solUsd = quoteUsd; this.solUsdAt = now; }
      w.screen = { at: now, mcapUsd: num(a.market_cap_usd) ?? num(a.fdv_usd), vol5m: num(a.volume_usd?.m5), buyers5m: num(tx.buyers), buys5m: num(tx.buys), sells5m: num(tx.sells),
        liqUsd: num(a.reserve_in_usd), priceSol, priceUsd: num(a.base_token_price_usd), curveEst: w.migratedMs ? null : E.curveFromPrice(priceSol) };
      const stageEst = w.migratedMs ? 'graduated' : w.screen.curveEst >= 0.70 ? 'finalStretch' : w.screen.curveEst >= 0.20 ? 'new' : null;
      if (!stageEst) continue;
      const ageMin = (now - (w.migratedMs ?? w.launchMs)) / MIN;
      const d = E.discovery({ stage: stageEst, ageMin, mcapUsd: w.screen.mcapUsd, curve: w.screen.curveEst, holders: E.STAGES[stageEst].holders,
        vol5m: w.screen.vol5m, buyers5m: w.screen.buyers5m, buys5m: w.screen.buys5m, sells5m: w.screen.sells5m, windowSec: Math.min(300, ageMin * 60) });
      // Screen passes when nothing measurable fails (holders are only known after the full evaluation).
      if (!d.fails.length && now - (w.evaluatedAt || 0) >= 5 * MIN && !this.queue.includes(w.mint)) { this.queue.push(w.mint); this.counts.candidates++; }
    }
    if (this.queue.length > 40) this.queue.splice(0, this.queue.length - 40);
  }

  // Independent, bounded curve screening. Missing market/trade data remains unknown.
  async screenRpc(now) {
    if (!this.rpcUrl) return;
    const due = [...this.watch.values()].filter(w => !w.migratedMs && w.curveKey &&
      now - w.launchMs >= 2 * MIN && now - (w.screenedAt || 0) >= (w.screen?.curveEst >= 0.7 ? 2 : 5) * MIN)
      .sort((a,b) => (a.screenedAt || 0) - (b.screenedAt || 0)).slice(0, 100);
    if (!due.length) return;
    const r = await this.rpcCall('getMultipleAccounts', [due.map(w => w.curveKey), {encoding:'base64', commitment:'confirmed'}], 1, now);
    if (!Array.isArray(r?.value) || r.value.length !== due.length) return;
    for (const [i,w] of due.entries()) {
      w.screenedAt = now;
      const a = r.value[i];
      const curve = a?.owner === E.PUMP_PROGRAM ? E.decodeCurve(a.data?.[0]) : null;
      if (!curve) continue;
      this.counts.screened++;
      w.screen = {at:now, source:'solana_rpc', priceSol:curve.priceSol, curveEst:curve.progress};
      const stage = E.stageOf({curve});
      if (['new','finalStretch'].includes(stage) && now - (w.evaluatedAt || 0) >= 5 * MIN && !this.queue.includes(w.mint) && this.queue.length < 40) {
        this.queue.push(w.mint); this.counts.candidates++;
      }
    }
  }

  async rpcCall(method, params, units, now) {
    if (!this.rpcUrl || !this.rpc.allowed(now, units)) return null;
    const day = new Date(now).toISOString().slice(0,10);
    // Reserve before sending, including failed requests. Fail closed on storage failure.
    try {
      this.sql.exec('INSERT OR IGNORE INTO p2_rpc_budget VALUES (?,0)', day);
      const reserved = this.sql.exec('UPDATE p2_rpc_budget SET used=used+? WHERE day=? AND used+?<=?', units, day, units, this.rpc.dailyBudget);
      if (!reserved.rowsWritten) return null;
    } catch { this.lastError = 'rpc_budget_storage_failed'; return null; }
    const r = await this.rpc.call(this.fetch, this.rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }, { now, units });
    if (r.ok && r.body.error) { this.rpc.errors++; this.rpc.lastError = 'rpc_response_error'; return null; }
    return r.ok ? r.body.result ?? null : null;
  }

  async evaluate(mint, now) {
    const w = this.watch.get(mint);
    w.evaluatedAt = now; w.evals++; this.counts.evaluations++;
    // Trades (free): last 300 on the pool.
    let trades = [];
    const tr = await this.gecko.call(this.fetch, `${GT}/pools/${w.pool}/trades`, {}, { now });
    if (tr.ok) {
      trades = E.normTrades(tr.body.data, mint);
      for (const x of trades) {
        const f = this.ledger.get(x.wallet) || [];
        if (!f.some(y => y.sig === x.sig && y.side === x.side)) { f.push({ mint, side: x.side, tokens: x.tokens, usd: x.usd, t: x.t, sig: x.sig }); if (f.length > 200) f.shift(); this.ledger.set(x.wallet, f); }
        this.platform?.record?.({ v: 1, source: 'geckoterminal', kind: 'trade', mint, wallet: x.wallet, side: x.side, sol: x.sol, tokens: x.tokens, priceSol: x.sol && x.tokens ? x.sol / x.tokens : null,
          usd: x.usd, slot: x.block, signature: x.sig, eventIndex: x.side === 'buy' ? 0 : 1, observedMs: x.t, ingestMs: now, id: 'trade:' + x.sig + ':' + x.side + ':' + x.tokens });
      }
    }
    // Verified protocol state and holders (Solana RPC; holds if not configured or over budget).
    let curve = null, mintInfo = null, holders = null;
    if (!w.migratedMs && w.curveKey) { const a = await this.rpcCall('getAccountInfo', [w.curveKey, { encoding: 'base64' }], 1, now); curve = a?.value?.data?.[0] ? E.decodeCurve(a.value.data[0]) : null; }
    const m = await this.rpcCall('getAccountInfo', [mint, { encoding: 'jsonParsed' }], 1, now);
    if (m?.value) mintInfo = { program: m.value.owner, info: m.value.data?.parsed?.info };
    const programs = [mintInfo?.program || E.TOKEN_PROGRAM];
    const h = await this.rpcCall('getProgramAccounts', [programs[0], { encoding: 'base64', dataSlice: { offset: 32, length: 40 },
      filters: [...(programs[0] === E.TOKEN_PROGRAM ? [{ dataSize: 165 }] : []), { memcmp: { offset: 0, bytes: mint } }] }], 10, now);
    if (Array.isArray(h)) holders = E.parseHolderSlices(h);
    const stage = E.stageOf({ curve, migrated: Boolean(w.migratedMs) });
    const excluded = [w.curveKey, w.migratedMs ? w.pool : null].filter(Boolean);
    const conc = holders ? E.withOwners(E.concentration(holders, { excluded, creator: w.creator }), holders) : null;
    // Freshness: up to 8 recent buyers, one cheap signature lookup each.
    let freshShare = null;
    if (conc && this.rpcUrl) {
      const recentBuyers = [...new Set(trades.filter(x => x.side === 'buy' && x.t > now - 5 * MIN).map(x => x.wallet))].slice(0, 8);
      const fresh = [];
      let known = 0;
      for (const b of recentBuyers) { const s = await this.rpcCall('getSignaturesForAddress', [b, { limit: E.WALLET_RULES.freshMaxTxs + 1 }], 1, now); if (Array.isArray(s)) { known++; if (s.length <= E.WALLET_RULES.freshMaxTxs) fresh.push(b); } }
      if (recentBuyers.length && known === recentBuyers.length) freshShare = conc.shareOf(fresh);
    }
    // Sell simulation (~$25 paper size) through Jupiter.
    let exec = null;
    const priceUsd = w.screen?.priceUsd;
    if (priceUsd > 0) {
      const amount = BigInt(Math.max(1, Math.round(25 / priceUsd * 1e6)));
      const quoteStarted = Date.now();
      const q = await this.jup.call(this.fetch, `${JUP}?inputMint=${mint}&outputMint=${E.WSOL}&amount=${amount}&slippageBps=500`, {}, { now });
      exec = E.execution(q.ok ? q.body : null, stage || (w.migratedMs ? 'graduated' : 'new'), q.ok ? Date.now() - quoteStarted : 0);
    } else exec = E.execution(null);
    // Engines.
    const coversLaunch = !w.migratedMs && trades.length > 0 && trades.length < 300 && trades[0].t <= w.launchMs + 15_000;
    const launch = E.launchBehaviour(trades, conc, { creator: w.creator, excluded, coversLaunch });
    const cl = E.clusters(trades, this.coBuy);
    for (const p of E.coBuyPairs(trades)) this.coBuy.set(p, (this.coBuy.get(p) || 0) + 1);
    const clusterShare = conc ? Math.max(0, ...cl.groups.map(g => conc.shareOf(g))) : null;
    const manip = E.manipulation(trades, { prevHolders: w.prevHolders, holders: conc?.holders, prevLiq: w.prevLiq, liq: w.screen?.liqUsd, devWallet: w.creator, insiders: launch.known ? launch.insiderWallets : [] });
    const creator = E.creatorRep(this.creators.get(w.creator));
    const auth = E.authorities(mintInfo);
    const security = E.securityGate({ conc, launch, clusterShare, auth, manip, creator, exec });
    if (!tr.ok) { security.missing.push("trade history unavailable"); if (security.status === "PASS") security.status = "HOLD"; }
    const ageMin = (now - (w.migratedMs ?? w.launchMs)) / MIN;
    const firstT = trades[0]?.t;
    const disc = E.discovery({ stage, ageMin, mcapUsd: w.screen?.mcapUsd, curve: curve?.progress ?? null, holders: conc?.holders ?? null,
      vol5m: w.screen?.vol5m, buyers5m: w.screen?.buyers5m, buys5m: w.screen?.buys5m, sells5m: w.screen?.sells5m, windowSec: firstT ? Math.min(300, (now - firstT) / 1000) : null });
    const mom = E.momentum(trades, now, w.prevHolders, conc?.holders ?? null, w.prevLiq, w.screen?.liqUsd);
    const wallet = E.walletSignal(trades, now, this.ledger, cl.groups, { freshShare });
    w.prevHolders = conc?.holders ?? w.prevHolders; w.prevLiq = w.screen?.liqUsd ?? w.prevLiq;
    this.counts[security.status]++;
    for (const [prefix, values] of [['security_fail',security.fails],['security_missing',security.missing],['discovery_fail',disc.fails],['discovery_missing',disc.missing]]) {
      for (const value of values) { const key = prefix + ':' + String(value).replace(/\d+(?:\.\d+)?%?/g,'#').slice(0,100); this.reasons[key] = (this.reasons[key] || 0) + 1; }
    }
    if (disc.status === 'PASS') this.counts.discoveryPass++;
    const features = { stage, ageMin: +ageMin.toFixed(2), discovery: disc, security, wallet, momentum: { '1m': mom['1m'], '5m': mom['5m'], holderGrowth: mom.holderGrowth, breakoutConfirmed: mom.breakoutConfirmed },
      concentration: conc && { holders: conc.holders, top10: conc.top10, largest: conc.largest, dev: conc.dev, denominator: conc.denominator }, launch: launch.known ? { bundle: launch.bundle, sniper: launch.sniper, insider: launch.insider } : { known: false },
      clusterShare, clusterEvidence: cl.evidence.slice(0, 5), manipulation: manip.flags, creator, authorities: auth, execution: exec, trades: trades.length, curve: curve && { progress: curve.progress, complete: curve.complete },
      sources: { screen: w.screen?.source || "geckoterminal", trades: tr.ok, rpc: Boolean(this.rpcUrl), holders: Boolean(holders), quote: exec?.status !== 'HOLD' } };
    try { this.sql.exec('INSERT OR REPLACE INTO p1_snapshots VALUES (?,?,?,?,?)', mint, stage || 'unknown', now, E.RULES_VERSION, JSON.stringify(features)); } catch { this.lastError = 'snapshot_write_failed'; }
    // Security overrides everything: rejected coins stay in the snapshots only.
    if (security.status !== 'REJECT' && !disc.fails.length) this.shadow(w, features, now);
    return features;
  }

  shadow(w, f, now) {
    if (!this.platform?.enqueue) return;
    const hourKey = Math.floor(now / 3600_000);
    if (this.shadowHour !== hourKey) { this.shadowHour = hourKey; this.shadowCount = 0; }
    if (this.shadowCount >= (Number(this.env.SHADOW_MAX_PER_HOUR) || 20)) return;
    const color = { PASS: 0x22c55e, HOLD: 0xf59e0b, REJECT: 0xef4444 }[f.security.status];
    const p = x => x == null ? '?' : (x * 100).toFixed(1) + '%';
    const lines = [
      `Stage **${f.stage || 'unverified'}** · age ${f.ageMin}m · discovery **${f.discovery.status}**${f.discovery.partial ? ' (partial window)' : ''}`,
      `Security **${f.security.status}**` + (f.security.fails.length ? ' · ' + f.security.fails.slice(0, 3).join('; ') : '') + (f.security.missing.length ? ' · missing: ' + f.security.missing.slice(0, 4).join(', ') : ''),
      f.concentration ? `Holders ${f.concentration.holders} · top10 ${p(f.concentration.top10)} · largest ${p(f.concentration.largest)} · dev ${p(f.concentration.dev)}` : 'Holders: unknown (no RPC)',
      `Wallets: ${f.wallet.independentProfitable} independent profitable · net 5m $${Math.round(f.wallet.netUsd)} · fresh ${p(f.wallet.freshShare)} → ${f.wallet.status}`,
      `Momentum 1m buyers ${f.momentum['1m'].buyers} (prior ${f.momentum['1m'].priorBuyers}) · breakout ${f.momentum.breakoutConfirmed ? 'yes' : 'no'}`,
      `Creator ${f.creator.label} (${f.creator.launches} launches, ${f.creator.graduated} graduated)` + (f.manipulation.length ? ' · flags: ' + f.manipulation.map(x => x.kind).join(', ') : ''),
    ];
    const { created } = this.platform.enqueue({ subject: w.mint, lifecycle: 'EVAL_' + f.security.status, ruleVersion: E.RULES_VERSION, channel: 'shadow',
      payload: { username: 'WHISK3Y · Phase 2 shadow', embeds: [{ title: `🧪 ${(w.symbol || '?').slice(0, 20)} · ${f.security.status}`, url: 'https://pump.fun/coin/' + w.mint, description: lines.join('\n').slice(0, 3900), color,
        footer: { text: `${E.RULES_VERSION} · shadow test, not a pick · ${w.mint}` }, timestamp: new Date(now).toISOString() }] } }, now);
    if (created) { this.shadowCount++; this.counts.shadowQueued++; }
  }

  health(now = Date.now()) {
    const day = new Date(now).toISOString().slice(0,10);
    const persisted = this.sql.exec('SELECT used FROM p2_rpc_budget WHERE day=?',day).toArray()[0]?.used ?? 0;
    return { rpcReservedToday: persisted, evaluationIntervalSeconds:180, rejectionDiagnostics: Object.fromEntries(Object.entries(this.reasons).sort((a,b)=>b[1]-a[1]).slice(0,30)), rules: E.RULES_VERSION, watched: this.watch.size, queued: this.queue.length, creatorsKnown: this.creators.size, walletsKnown: this.ledger.size,
      counts: this.counts, lastError: this.lastError, rpcConfigured: Boolean(this.rpcUrl),
      providers: { geckoterminal: this.gecko.stats(now), solana_rpc: this.rpc.stats(now), jupiter: this.jup.stats(now) } };
  }
}
