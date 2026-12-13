// WHISK3Y Phase 2 engines (Master Blueprint V2 pages 6-7; tracker items 019-033). Pure functions: no network, no storage,
// no clock except the `now` passed in, so every result can be replayed and tested.
//
// Rule set RULES_V2_0 holds the blueprint's INITIAL research settings. They are hypotheses, not proven edges, and are
// versioned so later changes stay comparable. Three outcomes for every gate:
//   PASS   all required inputs present and inside the limits
//   REJECT a confirmed failure (a limit broken with data in hand)
//   HOLD   a required input is missing, stale or too thin to judge ("unknown required data holds")

export const RULES_VERSION = 'p2-rules-v2.0';
export const PUMP_PROGRAM = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
export const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS14EPFLZUbVt14KjVPbx8i';
export const WSOL = 'So11111111111111111111111111111111111111112';

// Pump.fun bonding curve constants (6-decimal token, 1B supply): virtual start 30 SOL / 1,073,000,000 tokens,
// 793,100,000 tokens sold before migration.
const V_SOL0 = 30, V_TOK0 = 1_073_000_000, REAL_TOK0 = 793_100_000, SUPPLY = 1_000_000_000;

export const STAGES = {
  new:          { ageMin: [2, 15],  mcapUsd: [8_000, 35_000],   curve: [0.20, 0.70], holders: 50,  vol5m: 5_000,  buyers5m: 20, buyRatio: [0.55, 0.80] },
  finalStretch: { ageMin: [3, 90],  mcapUsd: [25_000, 100_000], curve: [0.70, 0.99], holders: 150, vol5m: 15_000, buyers5m: 40, buyRatio: [0.55, 0.75] },
  graduated:    { ageMin: [2, 120], mcapUsd: [60_000, 500_000], curve: null,         holders: 250, vol5m: 30_000, buyers5m: 60, buyRatio: [0.55, 0.75] },
};
export const GATES = { top10: 0.20, largest: 0.03, dev: 0.02, bundle: 0.05, sniper: 0.05, insider: 0.05, cluster: 0.08 };
export const WALLET_RULES = { minClosed: 3, independentProfitable: 3, windowMs: 5 * 60_000, freshMax: 0.15, freshMaxTxs: 10 };
const SNIPER_MS = 5_000;          // bought within 5 s of the first trade = sniper (initial research setting)

const num = x => x == null || x === '' || !Number.isFinite(Number(x)) ? null : Number(x);
const inRange = (x, [lo, hi]) => x >= lo && x <= hi;

// ── Bonding curve ──────────────────────────────────────────────────────────────────────────────────────────────────
// Verified protocol state: decode the curve account (base64 from getAccountInfo). Layout: 8-byte discriminator, then
// u64 virtual_token, virtual_sol, real_token, real_sol, token_total_supply, then bool complete.
export function decodeCurve(base64) {
  let b;
  try { b = Uint8Array.from(atob(base64), c => c.charCodeAt(0)); } catch { return null; }
  if (b.length < 49) return null;
  const v = new DataView(b.buffer);
  const u = o => Number(v.getBigUint64(o, true));
  const c = { virtualToken: u(8) / 1e6, virtualSol: u(16) / 1e9, realToken: u(24) / 1e6, realSol: u(32) / 1e9, supply: u(40) / 1e6, complete: b[48] === 1 };
  if (!(c.virtualToken > 0 && c.virtualSol > 0)) return null;
  c.progress = c.complete ? 1 : Math.min(1, Math.max(0, 1 - c.realToken / REAL_TOK0));
  c.priceSol = c.virtualSol / c.virtualToken;
  return c;
}
// Screening estimate only (from a quoted price, constant product). Never used as the stage of record.
export function curveFromPrice(priceSol) {
  if (!(priceSol > 0)) return null;
  const vTok = Math.sqrt(V_SOL0 * V_TOK0 / priceSol);
  return Math.min(1, Math.max(0, (V_TOK0 - vTok) / REAL_TOK0));
}

// ── Discovery stage (items 019-020) ─────────────────────────────────────────────────────────────────────────────────
// m: { stage: 'new'|'finalStretch'|'graduated' (from verified state), ageMin, mcapUsd, curve, holders, vol5m, buyers5m,
//      buys5m, sells5m, windowSec (seconds of trading the 5-minute figures cover) }
// Tokens younger than five minutes: volume and buyers are scaled to a full 5 minutes and labelled partial.
export function discovery(m) {
  const r = STAGES[m.stage];
  if (!r) return { status: 'HOLD', missing: ['stage'], fails: [], partial: false };
  const missing = [], fails = [];
  const window = Math.min(300, Math.max(0, m.windowSec ?? 300));
  const partial = window < 300;
  const scale = partial && window >= 60 ? 300 / window : 1;
  const need = (k, v) => { if (v == null) missing.push(k); return v; };
  const age = need('ageMin', m.ageMin), mcap = need('mcapUsd', m.mcapUsd), holders = need('holders', m.holders);
  const vol = need('vol5m', m.vol5m), buyers = need('buyers5m', m.buyers5m);
  const trades = (m.buys5m ?? 0) + (m.sells5m ?? 0);
  if (m.buys5m == null || m.sells5m == null) missing.push('buyRatio');
  if (partial && window < 60) missing.push('window<60s');
  if (age != null && !inRange(age, r.ageMin)) fails.push('age ' + age.toFixed(1) + 'm');
  if (mcap != null && !inRange(mcap, r.mcapUsd)) fails.push('mcap $' + Math.round(mcap));
  if (r.curve) { const c = need('curve', m.curve); if (c != null && !inRange(c, r.curve)) fails.push('curve ' + Math.round(c * 100) + '%'); }
  if (holders != null && holders < r.holders) fails.push('holders ' + holders);
  if (vol != null && vol * scale < r.vol5m) fails.push('5m volume $' + Math.round(vol * scale));
  if (buyers != null && buyers * scale < r.buyers5m) fails.push('5m buyers ' + Math.round(buyers * scale));
  const ratio = trades ? m.buys5m / trades : null;
  if (ratio != null && !inRange(ratio, r.buyRatio)) fails.push('buy ratio ' + Math.round(ratio * 100) + '%');
  return { status: fails.length ? 'REJECT' : missing.length ? 'HOLD' : 'PASS', fails, missing, partial, scale, buyRatio: ratio };
}

// Stage of record: graduated only when the curve account says complete (or a verified migration event); otherwise
// by curve progress. Below 20% is "early" (watched, not a discovery stage).
export function stageOf({ curve, migrated }) {
  if (migrated || curve?.complete) return 'graduated';
  if (!curve) return null;
  return curve.progress >= 0.70 ? 'finalStretch' : curve.progress >= 0.20 ? 'new' : 'early';
}

// ── Trades (GeckoTerminal) ─────────────────────────────────────────────────────────────────────────────────────────
export function normTrades(rows, mint) {
  const out = [];
  for (const r of rows || []) {
    const a = r?.attributes || r;
    const t = Date.parse(a.block_timestamp);
    const side = a.kind === 'buy' ? 'buy' : a.kind === 'sell' ? 'sell' : null;
    if (!side || !Number.isFinite(t) || !a.tx_from_address) continue;
    const tokens = num(side === 'buy' ? a.to_token_amount : a.from_token_amount);
    const sol = num(side === 'buy' ? a.from_token_amount : a.to_token_amount);
    out.push({ sig: a.tx_hash, block: num(a.block_number), t, wallet: a.tx_from_address, side, usd: num(a.volume_in_usd) ?? 0,
      tokens, sol, anomalous: a.is_anomalous === true, mint });
  }
  // de-duplicate (same tx can carry several swap legs) and order oldest first
  const seen = new Set();
  return out.filter(x => { const k = x.sig + ':' + x.side + ':' + x.tokens; if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((a, b) => a.t - b.t || (a.block ?? 0) - (b.block ?? 0));
}

// ── Momentum (item 032): equal windows, current vs prior, never cumulative ─────────────────────────────────────────
export function momentum(trades, now, prevHolders, holders, prevLiq, liq) {
  const out = {};
  for (const [name, ms] of [['15s', 15_000], ['1m', 60_000], ['5m', 300_000]]) {
    const cur = trades.filter(x => x.t > now - ms && x.t <= now), prior = trades.filter(x => x.t > now - 2 * ms && x.t <= now - ms);
    const f = w => { const buyers = new Set(w.filter(x => x.side === 'buy').map(x => x.wallet));
      const buyUsd = w.filter(x => x.side === 'buy').reduce((s, x) => s + x.usd, 0), sellUsd = w.filter(x => x.side === 'sell').reduce((s, x) => s + x.usd, 0);
      return { buyers: buyers.size, netUsd: buyUsd - sellUsd, buyRatio: w.length ? w.filter(x => x.side === 'buy').length / w.length : null, trades: w.length }; };
    const c = f(cur), p = f(prior);
    out[name] = { ...c, priorBuyers: p.buyers, buyerGrowth: c.buyers - p.buyers, netUsdChange: c.netUsd - p.netUsd };
  }
  out.holderGrowth = holders != null && prevHolders != null ? holders - prevHolders : null;
  out.liquidityChange = liq != null && prevLiq != null && prevLiq > 0 ? (liq - prevLiq) / prevLiq : null;
  out.breakoutConfirmed = out['1m'].buyerGrowth > 0 && out['5m'].buyerGrowth > 0 && (out.holderGrowth == null || out.holderGrowth > 0);
  return out;
}

// ── Holders and concentration (items 021-022) ──────────────────────────────────────────────────────────────────────
// holders: [{ owner, amount }] (token units). excluded: verified curve/pool owner addresses. Denominator = total supply
// minus the excluded balances ("circulating outside the curve/pool"); documented in the result.
export function concentration(holders, { excluded = [], creator = null, supply = SUPPLY } = {}) {
  if (!Array.isArray(holders)) return null;
  const ex = new Set(excluded);
  const byOwner = new Map();
  for (const h of holders) if (h.owner && h.amount > 0) byOwner.set(h.owner, (byOwner.get(h.owner) || 0) + h.amount);
  let excludedAmt = 0;
  for (const o of ex) if (byOwner.has(o)) { excludedAmt += byOwner.get(o); byOwner.delete(o); }
  const denom = supply - excludedAmt;
  if (!(denom > 0)) return null;
  const sorted = [...byOwner.entries()].sort((a, b) => b[1] - a[1]);
  const share = a => a / denom;
  return {
    holders: sorted.length, denominator: 'total supply minus verified curve/pool balances', denom,
    top10: share(sorted.slice(0, 10).reduce((s, x) => s + x[1], 0)),
    largest: sorted.length ? share(sorted[0][1]) : 0, largestOwner: sorted[0]?.[0] ?? null,
    dev: creator ? share(byOwner.get(creator) || 0) : null,
    shareOf: owners => share([...new Set(owners)].reduce((s, o) => s + (byOwner.get(o) || 0), 0)),
    balance: o => byOwner.get(o) || 0,
  };
}

// ── Launch behaviour from trades: bundles, snipers, insiders (item 021) ────────────────────────────────────────────
// Needs trades back to the first one (coverage). Bundle = several buyers in the token's first block; sniper = bought
// within SNIPER_MS of the first trade; insider proxy = holds tokens but never bought them in the covered history
// (received by transfer), excluding the creator (counted as dev) and excluded accounts.
export function launchBehaviour(trades, conc, { creator = null, excluded = [], coversLaunch = false } = {}) {
  if (!conc) return { known: false };
  if (!coversLaunch || !trades.length) return { known: false, reason: 'trade history does not reach the launch' };
  const first = trades[0];
  const firstBuyers = new Set(trades.filter(x => x.block === first.block && x.side === 'buy').map(x => x.wallet));
  const snipers = new Set(trades.filter(x => x.side === 'buy' && x.t - first.t <= SNIPER_MS).map(x => x.wallet));
  if (creator) { firstBuyers.delete(creator); snipers.delete(creator); }
  const bought = new Set(trades.filter(x => x.side === 'buy').map(x => x.wallet));
  const ex = new Set([...excluded, creator].filter(Boolean));
  return {
    known: true,
    bundle: firstBuyers.size >= 2 ? conc.shareOf([...firstBuyers]) : 0, bundleWallets: firstBuyers.size >= 2 ? [...firstBuyers] : [],
    sniper: conc.shareOf([...snipers]), sniperWallets: [...snipers],
    insider: conc.shareOf(holdersNotBuyers(conc, bought, ex)), insiderWallets: holdersNotBuyers(conc, bought, ex),
  };
}
function holdersNotBuyers(conc, bought, ex) {
  return (conc._owners || []).filter(o => !bought.has(o) && !ex.has(o));
}
export function withOwners(conc, holders) { if (conc) conc._owners = [...new Set(holders.filter(h => h.amount > 0).map(h => h.owner))]; return conc; }

// ── Wallet graph (items 028-029) ───────────────────────────────────────────────────────────────────────────────────
// Evidence we can see for free: buys in the same block by different wallets with near-identical size ("synchronized
// buys", medium confidence) and repeated same-block co-buying across tokens (high). Shared exchange funding is never
// used as proof. Related wallets are merged (union-find) and counted as one entity.
export function clusters(trades, history = new Map()) {
  const parent = new Map(), find = w => { while (parent.get(w) !== w) { parent.set(w, parent.get(parent.get(w))); w = parent.get(w); } return w; };
  const add = w => { if (!parent.has(w)) parent.set(w, w); }, union = (a, b) => { add(a); add(b); const x = find(a), y = find(b); if (x !== y) parent.set(x, y); };
  const evidence = [];
  const byBlock = new Map();
  for (const t of trades) if (t.side === 'buy' && t.block != null) { const k = t.block; (byBlock.get(k) || byBlock.set(k, []).get(k)).push(t); }
  for (const [block, buys] of byBlock) {
    const ws = [...new Set(buys.map(b => b.wallet))];
    if (ws.length < 2) continue;
    for (let i = 0; i < ws.length; i++) for (let j = i + 1; j < ws.length; j++) {
      const a = buys.find(b => b.wallet === ws[i]), b = buys.find(x => x.wallet === ws[j]);
      const similar = a.tokens && b.tokens && Math.abs(a.tokens - b.tokens) / Math.max(a.tokens, b.tokens) <= 0.05;
      const pair = [ws[i], ws[j]].sort().join('|');
      const repeat = (history.get(pair) || 0) >= 2;          // co-bought in the same block on 2+ earlier tokens
      if (similar || repeat) { union(ws[i], ws[j]); evidence.push({ wallets: [ws[i], ws[j]], block, kind: repeat ? 'repeated_same_block' : 'synchronized_similar_size', confidence: repeat ? 'high' : 'medium' }); }
    }
  }
  const groups = new Map();
  for (const w of parent.keys()) { const r = find(w); (groups.get(r) || groups.set(r, []).get(r)).push(w); }
  return { groups: [...groups.values()].filter(g => g.length > 1), evidence };
}
export function coBuyPairs(trades) {      // pairs to remember for repeated same-block evidence on later tokens
  const pairs = new Set(), byBlock = new Map();
  for (const t of trades) if (t.side === 'buy' && t.block != null) (byBlock.get(t.block) || byBlock.set(t.block, new Set()).get(t.block)).add(t.wallet);
  for (const ws of byBlock.values()) { const a = [...ws].sort(); for (let i = 0; i < a.length; i++) for (let j = i + 1; j < a.length; j++) pairs.add(a[i] + '|' + a[j]); }
  return pairs;
}

// ── Wallet quality (items 030-031): only information from before `asOf` ───────────────────────────────────────────
// ledger: Map wallet -> [{ mint, side, tokens, usd, t }]. Average-cost realized P&L per token; a sell larger than the
// tokens bought in our history marks the cost basis incomplete for that position.
export function walletQuality(fills, asOf) {
  const pos = new Map();
  let realized = 0, closed = 0, wins = 0, losses = 0, incomplete = 0, holdMs = [];
  for (const f of (fills || []).filter(x => x.t < asOf).sort((a, b) => a.t - b.t)) {
    const p = pos.get(f.mint) || { tokens: 0, cost: 0, opened: null, pnl: 0, incomplete: false };
    if (f.side === 'buy') { p.tokens += f.tokens; p.cost += f.usd; p.opened ??= f.t; }
    else if (f.tokens > 0) {
      if (p.tokens <= 0 || f.tokens > p.tokens * 1.001) { p.incomplete = true; }
      const qty = Math.min(f.tokens, p.tokens), avg = p.tokens > 0 ? p.cost / p.tokens : 0;
      const proceeds = f.usd * (qty / f.tokens);
      p.pnl += proceeds - avg * qty; p.cost -= avg * qty; p.tokens -= qty;
      if (p.tokens <= 1e-9) {
        if (p.incomplete) incomplete++; else { closed++; realized += p.pnl; p.pnl > 0 ? wins++ : losses++; if (p.opened != null) holdMs.push(f.t - p.opened); }
        pos.delete(f.mint); continue;
      }
    }
    pos.set(f.mint, p);
  }
  holdMs.sort((a, b) => a - b);
  return { closed, realized, wins, losses, lossRate: closed ? losses / closed : null, incomplete,
    medianHoldMin: holdMs.length ? holdMs[holdMs.length >> 1] / 60_000 : null,
    profitable: closed >= WALLET_RULES.minClosed && realized > 0 && wins > losses };
}
// Hypothesis (item 031): 3 independent profitable wallets buying within 5 minutes, positive net flow, fresh supply <15%.
export function walletSignal(trades, now, ledger, clusterGroups, { freshShare = null } = {}) {
  const recent = trades.filter(x => x.side === 'buy' && x.t > now - WALLET_RULES.windowMs && x.t <= now);
  const entityOf = new Map();
  for (const g of clusterGroups) for (const w of g) entityOf.set(w, g[0]);
  const profitable = new Set();
  for (const b of recent) if (walletQuality(ledger.get(b.wallet), b.t).profitable) profitable.add(entityOf.get(b.wallet) || b.wallet);
  const w5 = trades.filter(x => x.t > now - WALLET_RULES.windowMs && x.t <= now);
  const netUsd = w5.reduce((s, x) => s + (x.side === 'buy' ? x.usd : -x.usd), 0);
  const missing = freshShare == null ? ['freshShare'] : [];
  const pass = profitable.size >= WALLET_RULES.independentProfitable && netUsd > 0 && freshShare != null && freshShare < WALLET_RULES.freshMax;
  return { independentProfitable: profitable.size, netUsd, freshShare, status: pass ? 'PASS' : missing.length && profitable.size >= WALLET_RULES.independentProfitable && netUsd > 0 ? 'HOLD' : 'FAIL', missing };
}

// ── Manipulation and distribution (items 025-026): evidence labels, never certainty ───────────────────────────────
export function manipulation(trades, { prevHolders = null, holders = null, prevLiq = null, liq = null, devWallet = null, insiders = [] } = {}) {
  const flags = [];
  const byWallet = new Map();
  for (const t of trades) (byWallet.get(t.wallet) || byWallet.set(t.wallet, []).get(t.wallet)).push(t);
  let roundTrips = 0;
  for (const [w, ts] of byWallet) for (let i = 0; i < ts.length; i++) if (ts[i].side === 'buy') {
    const s = ts.find(x => x.side === 'sell' && x.t >= ts[i].t && x.t - ts[i].t <= 60_000 && ts[i].tokens && Math.abs(x.tokens - ts[i].tokens) / ts[i].tokens <= 0.02);
    if (s) roundTrips++;
  }
  if (roundTrips >= 3) flags.push({ kind: 'round_trips', count: roundTrips, confidence: roundTrips >= 6 ? 'high' : 'medium' });
  const sizes = new Map();
  for (const t of trades) if (t.tokens) { const k = t.side + ':' + t.tokens.toPrecision(6); sizes.set(k, (sizes.get(k) || 0) + 1); }
  const repeated = Math.max(0, ...sizes.values());
  if (repeated >= 5) flags.push({ kind: 'repeated_sizes', count: repeated, confidence: repeated >= 10 ? 'high' : 'medium' });
  const vol = trades.reduce((s, t) => s + t.usd, 0);
  if (holders != null && prevHolders != null && holders <= prevHolders && vol > 5_000) flags.push({ kind: 'volume_without_holder_growth', volumeUsd: Math.round(vol), confidence: 'medium' });
  if (liq != null && prevLiq != null && prevLiq > 0 && (liq - prevLiq) / prevLiq <= -0.25) flags.push({ kind: 'liquidity_decline', change: (liq - prevLiq) / prevLiq, confidence: 'high' });
  const sellers = new Set(trades.filter(t => t.side === 'sell').map(t => t.wallet));
  if (devWallet && sellers.has(devWallet)) flags.push({ kind: 'dev_selling', confidence: 'high' });
  const dumping = insiders.filter(w => sellers.has(w));
  if (dumping.length) flags.push({ kind: 'insider_selling', wallets: dumping.length, confidence: dumping.length >= 2 ? 'high' : 'medium' });
  const confirmed = flags.some(f => f.confidence === 'high' && ['round_trips', 'repeated_sizes', 'dev_selling', 'insider_selling'].includes(f.kind));
  return { flags, confirmed, roundTrips, repeatedSize: repeated };
}

// ── Creator reputation (item 033): from our own launch/graduation history only ────────────────────────────────────
export function creatorRep(rec) {
  if (!rec || rec.launches <= 1) return { label: 'unknown', launches: rec?.launches ?? 0, graduated: rec?.graduated ?? 0, rugs: rec?.rugs ?? 0, note: 'new creators are unknown, not safe' };
  const gradRate = rec.graduated / rec.launches;
  const label = rec.rugs > 0 ? 'confirmed_rugs' : rec.launches >= 5 && gradRate >= 0.2 ? 'proven' : rec.launches >= 10 && rec.graduated === 0 ? 'serial_no_graduations' : 'mixed';
  return { label, launches: rec.launches, graduated: rec.graduated, rugs: rec.rugs, gradRate };
}

// ── Authorities and execution (items 023) ─────────────────────────────────────────────────────────────────────────
// mint: parsed getAccountInfo of the mint ({ program, info: { mintAuthority, freezeAuthority, extensions } })
const RISKY_EXT = new Set(['transferFeeConfig', 'transferHook', 'permanentDelegate', 'nonTransferable', 'defaultAccountState', 'confidentialTransferMint', 'pausableConfig']);
export function authorities(mint) {
  if (!mint?.info) return { status: 'HOLD', missing: ['mint'] };
  const fails = [];
  if (mint.info.mintAuthority) fails.push('mint authority enabled');
  if (mint.info.freezeAuthority) fails.push('freeze authority enabled');
  const ext = (mint.info.extensions || []).map(e => e.extension).filter(e => RISKY_EXT.has(e));
  if (ext.length) fails.push('token extensions: ' + ext.join(', '));
  if (![TOKEN_PROGRAM, TOKEN_2022].includes(mint.program)) fails.push('unknown token program');
  return { status: fails.length ? 'REJECT' : 'PASS', fails, program: mint.program === TOKEN_2022 ? 'token-2022' : 'token' };
}
// quote: Jupiter sell quote token -> SOL. Venue verified if the route uses the expected venue for the stage.
export function execution(quote, stage, quoteAgeMs) {
  if (!quote) return { status: 'HOLD', missing: ['sell quote'] };
  if (quoteAgeMs > 10_000) return { status: 'HOLD', missing: ['fresh quote (<=10 s)'] };
  const venues = (quote.routePlan || []).map(r => r.swapInfo?.label || '');
  const expected = stage === 'graduated' ? /pump.?swap|pumpswap|raydium|meteora|orca/i : /pump\.?fun/i;
  const fails = [];
  if (!(num(quote.outAmount) > 0)) fails.push('sell simulation returned nothing');
  if (!venues.some(v => expected.test(v))) fails.push('unexpected venue: ' + (venues.join(', ') || 'none'));
  const impact = num(quote.priceImpactPct);
  return { status: fails.length ? 'REJECT' : 'PASS', fails, venues, priceImpact: impact };
}

// ── Security gate (page 6 mandatory gates) ──────────────────────────────────────────────────────────────────────────
export function securityGate({ conc, launch, clusterShare, auth, manip, creator, exec }) {
  const fails = [], missing = [];
  if (!conc) missing.push('holders');
  else {
    if (conc.top10 > GATES.top10) fails.push('top 10 hold ' + pct(conc.top10));
    if (conc.largest > GATES.largest) fails.push('largest holder ' + pct(conc.largest));
    if (conc.dev == null) missing.push('dev holding'); else if (conc.dev > GATES.dev) fails.push('dev holds ' + pct(conc.dev));
  }
  if (!launch?.known) missing.push('bundle/sniper/insider (launch trades)');
  else {
    if (launch.bundle > GATES.bundle) fails.push('bundle ' + pct(launch.bundle));
    if (launch.sniper > GATES.sniper) fails.push('snipers ' + pct(launch.sniper));
    if (launch.insider > GATES.insider) fails.push('insiders ' + pct(launch.insider));
  }
  if (clusterShare == null) missing.push('wallet clusters'); else if (clusterShare > GATES.cluster) fails.push('connected cluster ' + pct(clusterShare));
  if (!auth || auth.status === 'HOLD') missing.push('token authorities'); else if (auth.status === 'REJECT') fails.push(...auth.fails);
  if (manip?.confirmed) fails.push('manipulation: ' + manip.flags.filter(f => f.confidence === 'high').map(f => f.kind).join(', '));
  if (creator?.label === 'confirmed_rugs') fails.push('creator has confirmed rugs');
  if (!exec || exec.status === 'HOLD') missing.push(...(exec?.missing || ['sell simulation'])); else if (exec.status === 'REJECT') fails.push(...exec.fails);
  return { status: fails.length ? 'REJECT' : missing.length ? 'HOLD' : 'PASS', fails, missing };
}
const pct = x => (x * 100).toFixed(1) + '%';

// ── Base58 (owners arrive as raw bytes from getProgramAccounts dataSlice) ─────────────────────────────────────────
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function base58(bytes) {
  let n = 0n; for (const b of bytes) n = n * 256n + BigInt(b);
  let s = ''; while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; s = '1' + s; }
  return s;
}
// getProgramAccounts with dataSlice {offset: 32, length: 40} -> [{ owner, amount }] (amount in token units, 6 decimals)
export function parseHolderSlices(accounts, decimals = 6) {
  const out = [];
  for (const a of accounts || []) {
    const d = a?.account?.data?.[0];
    if (!d) continue;
    let b; try { b = Uint8Array.from(atob(d), c => c.charCodeAt(0)); } catch { continue; }
    if (b.length < 40) continue;
    const amount = Number(new DataView(b.buffer).getBigUint64(32, true)) / 10 ** decimals;
    out.push({ owner: base58(b.slice(0, 32)), amount });
  }
  return out;
}
