import test from 'node:test';
import assert from 'node:assert/strict';
import * as E from './engines.js';

const T0 = Date.UTC(2026, 11, 13, 18, 0, 0);
const W = i => 'W' + String(i).padStart(3, '0') + 'x'.repeat(40);
const tr = (i, side, t, tokens = 1000, usd = 100, block = null) => ({ sig: 'sig' + i + side + t, block: block ?? Math.floor(t / 400), t, wallet: W(i), side, usd, tokens });

function curveB64({ vTok, vSol, rTok, rSol, supply = 1e9, complete = false }) {
  const b = new Uint8Array(49), v = new DataView(b.buffer);
  [vTok * 1e6, vSol * 1e9, rTok * 1e6, rSol * 1e9, supply * 1e6].forEach((x, i) => v.setBigUint64(8 + i * 8, BigInt(Math.round(x)), true));
  b[48] = complete ? 1 : 0;
  return btoa(String.fromCharCode(...b));
}

test('curve decode: progress from real token reserves, complete flag, bad data', () => {
  const c = E.decodeCurve(curveB64({ vTok: 600_000_000, vSol: 53.65, rTok: 320_100_000, rSol: 23.65 }));
  assert.ok(Math.abs(c.progress - (1 - 320_100_000 / 793_100_000)) < 1e-9);
  assert.equal(E.stageOf({ curve: c }), 'new');
  assert.equal(E.stageOf({ curve: E.decodeCurve(curveB64({ vTok: 300e6, vSol: 107, rTok: 20e6, rSol: 77 })) }), 'finalStretch');
  assert.equal(E.stageOf({ curve: E.decodeCurve(curveB64({ vTok: 300e6, vSol: 107, rTok: 0, rSol: 0, complete: true })) }), 'graduated');
  assert.equal(E.stageOf({ curve: E.decodeCurve(curveB64({ vTok: 1.07e9, vSol: 30, rTok: 793.1e6, rSol: 0 })) }), 'early');
  assert.equal(E.decodeCurve('AAAA'), null);
  assert.equal(E.stageOf({ curve: null }), null, 'no verified state, no stage');
  assert.equal(E.stageOf({ curve: null, migrated: true }), 'graduated');
  // screening estimate agrees with the decoded curve at the same price
  assert.ok(Math.abs(E.curveFromPrice(c.priceSol) - c.progress) < 0.01);
});

test('discovery: page 6 thresholds, partial windows scaled and labelled, missing holds', () => {
  const ok = { stage: 'new', ageMin: 6, mcapUsd: 20_000, curve: 0.4, holders: 80, vol5m: 8_000, buyers5m: 30, buys5m: 60, sells5m: 40, windowSec: 300 };
  assert.equal(E.discovery(ok).status, 'PASS');
  assert.equal(E.discovery({ ...ok, buys5m: 90, sells5m: 10 }).status, 'REJECT', 'buy ratio 90% is above 80%');
  assert.equal(E.discovery({ ...ok, holders: null }).status, 'HOLD');
  const young = E.discovery({ ...ok, ageMin: 2.5, vol5m: 2_600, buyers5m: 10, windowSec: 150 });
  assert.equal(young.partial, true); assert.equal(young.scale, 2); assert.equal(young.status, 'PASS', '2,600 over 150 s = 5,200 per 5 min');
  assert.equal(E.discovery({ ...ok, windowSec: 30 }).status, 'HOLD', 'under a minute of trading is too thin');
  assert.equal(E.discovery({ ...ok, stage: 'graduated', ageMin: 30, mcapUsd: 80_000, holders: 300, vol5m: 40_000, buyers5m: 70, buys5m: 65, sells5m: 35, curve: null }).status, 'PASS');
  assert.equal(E.discovery({ ...ok, stage: 'early' }).status, 'HOLD');
});

test('concentration excludes verified curve/pool accounts and documents the denominator', () => {
  const holders = [{ owner: 'CURVE', amount: 600e6 }, { owner: 'DEV', amount: 4e6 }, ...Array.from({ length: 40 }, (_, i) => ({ owner: W(i), amount: 9e6 }))];
  const c = E.concentration(holders, { excluded: ['CURVE'], creator: 'DEV' });
  assert.equal(c.holders, 41); assert.equal(c.denom, 400e6);
  assert.ok(Math.abs(c.largest - 9e6 / 400e6) < 1e-12); assert.ok(Math.abs(c.top10 - 90e6 / 400e6) < 1e-12);
  assert.equal(c.dev, 0.01); assert.match(c.denominator, /minus verified curve/);
  const merged = E.concentration([{ owner: 'A', amount: 1 }, { owner: 'A', amount: 2 }], {}); assert.equal(merged.holders, 1, 'one owner with two accounts counts once');
  assert.equal(E.concentration(null), null);
});

test('launch behaviour: bundles, snipers, insiders; unknown without launch coverage', () => {
  const t = [tr(1, 'buy', T0, 5e6, 50, 100), tr(2, 'buy', T0 + 100, 5e6, 50, 100), tr(3, 'buy', T0 + 3_000, 2e6, 20, 108), tr(4, 'buy', T0 + 60_000, 1e6, 10, 250)];
  const holders = [{ owner: W(1), amount: 5e6 }, { owner: W(2), amount: 5e6 }, { owner: W(3), amount: 2e6 }, { owner: W(4), amount: 1e6 }, { owner: 'GIFT', amount: 7e6 }, { owner: 'POOL', amount: 980e6 }];
  const conc = E.withOwners(E.concentration(holders, { excluded: ['POOL'] }), holders);
  const lb = E.launchBehaviour(t, conc, { excluded: ['POOL'], coversLaunch: true });
  assert.equal(lb.known, true);
  assert.ok(Math.abs(lb.bundle - 10e6 / 20e6) < 1e-12, 'W1 and W2 bought in the first block');
  assert.ok(Math.abs(lb.sniper - 12e6 / 20e6) < 1e-12, 'W1-W3 within 5 s');
  assert.ok(Math.abs(lb.insider - 7e6 / 20e6) < 1e-12, 'GIFT holds but never bought');
  assert.equal(E.launchBehaviour(t, conc, { coversLaunch: false }).known, false);
});

test('wallet graph: synchronized similar buys merge; unrelated exchange-funded wallets do not', () => {
  const sync = [tr(1, 'buy', T0, 1000, 10, 7), tr(2, 'buy', T0 + 1, 1010, 10, 7), tr(3, 'buy', T0 + 2, 5000, 50, 7)];
  const c = E.clusters(sync);
  assert.equal(c.groups.length, 1); assert.deepEqual(c.groups[0].sort(), [W(1), W(2)].sort());
  assert.equal(c.evidence[0].confidence, 'medium');
  // different blocks, no shared history: no cluster (exchange funding is never used as proof)
  assert.equal(E.clusters([tr(1, 'buy', T0, 1000, 10, 7), tr(2, 'buy', T0 + 5000, 1000, 10, 20)]).groups.length, 0);
  const hist = new Map([[[W(1), W(3)].sort().join('|'), 2]]);
  const c2 = E.clusters([tr(1, 'buy', T0, 1000, 10, 9), tr(3, 'buy', T0, 9000, 90, 9)], hist);
  assert.equal(c2.evidence[0].kind, 'repeated_same_block'); assert.equal(c2.evidence[0].confidence, 'high');
  assert.equal(E.coBuyPairs(sync).size, 3);
});

test('wallet quality: realized P&L, no future data, incomplete cost basis', () => {
  const fills = [];
  for (let k = 0; k < 3; k++) fills.push({ mint: 'm' + k, side: 'buy', tokens: 100, usd: 10, t: T0 + k * 10 }, { mint: 'm' + k, side: 'sell', tokens: 100, usd: 15, t: T0 + k * 10 + 5 });
  const q = E.walletQuality(fills, T0 + 1000);
  assert.equal(q.closed, 3); assert.equal(q.realized, 15); assert.equal(q.profitable, true);
  assert.equal(E.walletQuality(fills, T0 + 12).closed, 1, 'only fills before the alert time count');
  const inc = E.walletQuality([{ mint: 'x', side: 'sell', tokens: 50, usd: 5, t: T0 }], T0 + 1);
  assert.equal(inc.closed, 0); assert.equal(inc.incomplete, 1); assert.equal(inc.profitable, false);
  const loser = E.walletQuality([...fills.map(f => f.side === 'sell' ? { ...f, usd: 2 } : f)], T0 + 1000);
  assert.equal(loser.realized, -24); assert.equal(loser.profitable, false); assert.equal(loser.lossRate, 1);
});

test('wallet signal: three independent profitable wallets, clusters count once, fresh share required', () => {
  const ledger = new Map();
  const good = w => { const f = []; for (let k = 0; k < 3; k++) f.push({ mint: w + k, side: 'buy', tokens: 1, usd: 1, t: T0 - 1e6 + k }, { mint: w + k, side: 'sell', tokens: 1, usd: 2, t: T0 - 1e6 + k + 1 }); ledger.set(w, f); };
  [1, 2, 3].forEach(i => good(W(i)));
  const now = T0 + 120_000;
  const buys = [tr(1, 'buy', T0 + 10_000), tr(2, 'buy', T0 + 20_000), tr(3, 'buy', T0 + 30_000)];
  assert.equal(E.walletSignal(buys, now, ledger, [], { freshShare: 0.05 }).status, 'PASS');
  assert.equal(E.walletSignal(buys, now, ledger, [[W(1), W(2)]], { freshShare: 0.05 }).status, 'FAIL', 'W1+W2 are one entity: only 2 independent');
  assert.equal(E.walletSignal(buys, now, ledger, [], {}).status, 'HOLD', 'fresh-wallet share unknown');
  assert.equal(E.walletSignal(buys, now, ledger, [], { freshShare: 0.2 }).status, 'FAIL');
  assert.equal(E.walletSignal([tr(1, 'buy', now + 5000), ...buys.slice(1)], now, ledger, [], { freshShare: 0 }).independentProfitable, 2, 'a later trade is never used');
});

test('momentum compares equal windows, not totals; breakout needs buyer growth', () => {
  const now = T0 + 600_000;
  const t = [...Array.from({ length: 3 }, (_, i) => tr(i, 'buy', now - 400_000 + i)), ...Array.from({ length: 8 }, (_, i) => tr(10 + i, 'buy', now - 50_000 + i * 1000)), tr(30, 'sell', now - 10_000, 1000, 40)];
  const m = E.momentum(t, now, 100, 120, 10_000, 11_000);
  assert.equal(m['1m'].buyers, 8); assert.equal(m['1m'].priorBuyers, 0); assert.equal(m['5m'].buyers, 8); assert.equal(m['5m'].priorBuyers, 3);
  assert.equal(m['1m'].netUsd, 760); assert.equal(m.holderGrowth, 20); assert.equal(m.liquidityChange, 0.1); assert.equal(m.breakoutConfirmed, true);
  assert.equal(E.momentum(t, now, 120, 110).breakoutConfirmed, false, 'holders shrinking: no confirmed breakout');
});

test('manipulation: wash round trips, repeated sizes, dev and insider dumping, liquidity bleed', () => {
  const wash = []; for (let i = 0; i < 6; i++) wash.push(tr(1, 'buy', T0 + i * 100_000, 777, 5), tr(1, 'sell', T0 + i * 100_000 + 20_000, 777, 5));
  const m = E.manipulation(wash);
  assert.ok(m.flags.some(f => f.kind === 'round_trips' && f.confidence === 'high')); assert.ok(m.flags.some(f => f.kind === 'repeated_sizes')); assert.equal(m.confirmed, true);
  assert.equal(E.manipulation([tr(1, 'buy', T0), tr(2, 'sell', T0 + 5)], { devWallet: W(2) }).flags[0].kind, 'dev_selling');
  assert.ok(E.manipulation([tr(3, 'sell', T0)], { insiders: [W(3)], prevLiq: 100, liq: 60 }).flags.map(f => f.kind).includes('liquidity_decline'));
  const clean = E.manipulation([tr(1, 'buy', T0, 1234), tr(2, 'buy', T0 + 9, 4321), tr(3, 'sell', T0 + 99, 999)]);
  assert.equal(clean.flags.length, 0); assert.equal(clean.confirmed, false);
});

test('creator reputation: new creators unknown, never safe', () => {
  assert.equal(E.creatorRep(null).label, 'unknown'); assert.equal(E.creatorRep({ launches: 1, graduated: 1, rugs: 0 }).label, 'unknown');
  assert.equal(E.creatorRep({ launches: 6, graduated: 2, rugs: 0 }).label, 'proven');
  assert.equal(E.creatorRep({ launches: 12, graduated: 0, rugs: 0 }).label, 'serial_no_graduations');
  assert.equal(E.creatorRep({ launches: 3, graduated: 1, rugs: 1 }).label, 'confirmed_rugs');
});

test('authorities and execution', () => {
  assert.equal(E.authorities({ program: E.TOKEN_PROGRAM, info: { mintAuthority: null, freezeAuthority: null } }).status, 'PASS');
  assert.equal(E.authorities({ program: E.TOKEN_PROGRAM, info: { mintAuthority: 'X', freezeAuthority: null } }).status, 'REJECT');
  assert.equal(E.authorities({ program: E.TOKEN_2022, info: { extensions: [{ extension: 'transferHook' }] } }).status, 'REJECT');
  assert.equal(E.authorities({ program: E.TOKEN_2022, info: { extensions: [{ extension: 'metadataPointer' }] } }).status, 'PASS');
  // The real on-chain address, written out: comparing the constant with itself hid a wrong address (2026-12-28).
  const real2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
  assert.deepEqual(E.authorities({ program: real2022, info: { mintAuthority: null, freezeAuthority: null, extensions: [{ extension: 'metadataPointer' }] } }), { status: 'PASS', fails: [], program: 'token-2022' });
  assert.deepEqual(E.authorities({ program: 'SomeOtherProgram', info: {} }).fails, ['unknown token program']);
  assert.equal(E.authorities(null).status, 'HOLD');
  const q = { outAmount: '32287', priceImpactPct: '0.013', routePlan: [{ swapInfo: { label: 'Pump.fun' } }] };   // probe sample 2026-12-13
  assert.equal(E.execution(q, 'new', 2000).status, 'PASS');
  assert.equal(E.execution(q, 'graduated', 2000).status, 'REJECT', 'a graduated coin should not route through the curve');
  assert.equal(E.execution(q, 'new', 15_000).status, 'HOLD', 'quote older than 10 s');
  assert.equal(E.execution(null, 'new', 0).status, 'HOLD');
});

test('security gate: confirmed failure rejects, missing input holds, never a false pass', () => {
  const conc = { top10: 0.15, largest: 0.02, dev: 0.01 };
  const launch = { known: true, bundle: 0.01, sniper: 0.02, insider: 0.01 };
  const auth = { status: 'PASS' }, exec = { status: 'PASS' }, manip = { confirmed: false, flags: [] };
  const all = { conc, launch, clusterShare: 0.03, auth, manip, creator: { label: 'unknown' }, exec };
  assert.equal(E.securityGate(all).status, 'PASS');
  for (const k of ['conc', 'launch', 'clusterShare', 'auth', 'exec']) assert.equal(E.securityGate({ ...all, [k]: null }).status, 'HOLD', k + ' missing must hold');
  assert.equal(E.securityGate({ ...all, conc: { ...conc, dev: null } }).status, 'HOLD');
  assert.equal(E.securityGate({ ...all, conc: { ...conc, largest: 0.05 } }).status, 'REJECT');
  assert.equal(E.securityGate({ ...all, clusterShare: 0.09 }).status, 'REJECT');
  assert.equal(E.securityGate({ ...all, launch: null, conc: { ...conc, top10: 0.5 } }).status, 'REJECT', 'a confirmed failure wins over missing data');
  assert.equal(E.securityGate({ ...all, creator: { label: 'confirmed_rugs' } }).status, 'REJECT');
});

test('trades from GeckoTerminal (probe sample shape) and holder slices', () => {
  const rows = [{ attributes: { block_number: 481111025, block_timestamp: '2026-12-13T18:37:54Z', tx_hash: 'h1', tx_from_address: 'A4yN', kind: 'buy', from_token_amount: '0.000331743', to_token_amount: '10145.906791', volume_in_usd: '0.0192', is_anomalous: false } },
    { attributes: { block_number: 481110881, block_timestamp: '2026-12-13T18:37:23Z', tx_hash: 'h2', tx_from_address: 'A4yN', kind: 'sell', from_token_amount: '9133.511432', to_token_amount: '0.000298639', volume_in_usd: '0.0173' } },
    { attributes: { kind: 'weird' } }];
  const t = E.normTrades(rows, 'M');
  assert.equal(t.length, 2); assert.equal(t[0].side, 'sell', 'oldest first'); assert.equal(t[1].tokens, 10145.906791); assert.equal(t[1].sol, 0.000331743);
  const bytes = new Uint8Array(40); bytes[31] = 1; new DataView(bytes.buffer).setBigUint64(32, 2_500_000n, true);
  const h = E.parseHolderSlices([{ account: { data: [btoa(String.fromCharCode(...bytes)), 'base64'] } }]);
  assert.equal(h[0].amount, 2.5); assert.equal(h[0].owner, '1111111111111111111111111111111' + '2');
  assert.equal(E.base58(new Uint8Array([0, 0, 1])), '112');
});
