// Holds the PumpPortal socket in the minute worker instead of in the Durable Object (2027-01-01, Ultimate issue #231).
// An outgoing socket keeps a Durable Object awake, and that is billed around the clock. A Worker is billed for CPU time only, so waiting here is free.
// The object is reached over one hibernatable socket: it gets every message at once, in order, and sleeps in between.
// PumpPortal allows ONE connection at a time: the object decides who may dial, and the next worker dials only after the old connection was closed.
// Messages to the object: 'm' + PumpPortal's own text, 'h' = still here, 'j' + JSON {t: up | fail | lost | end}. From the object: 'go', 'go:300' (wait first), 'stop'.
export const HOST = Object.freeze({ maxMs: 14 * 60000, handMs: 12.5 * 60000, standbyMs: 100000, beatMs: 8000, handshakeMs: 20000 });
export const FEED_URL = 'https://pumpportal.fun/api/data';
export function failTag(err) {   // never passes on a URL, a key or an answer text
  const m = String(err?.message ?? '');
  return /timeout|timed out/i.test(m) ? 'timeout' : /abort/i.test(m) ? 'aborted' : /network|connection|socket|fetch|disconnected/i.test(m) ? 'network' : /not supported|unsupported/i.test(m) ? 'unsupported' : 'exception';
}
// One dial. A handshake that is answered too late is closed again, so it never stays open next to another one.
export async function dial(env, { fetcher = fetch, ms = HOST.handshakeMs } = {}) {
  const suffix = env.PUMPPORTAL_API_KEY ? '?api-key=' + encodeURIComponent(env.PUMPPORTAL_API_KEY) : '';
  const p = fetcher((env.PUMPPORTAL_URL || FEED_URL) + suffix, { headers: { Upgrade: 'websocket' }, redirect: 'manual' });
  let late = false, timer;
  p.then(x => { if (late && x.webSocket) { try { x.webSocket.accept(); x.webSocket.close(1000, 'Too late'); } catch {} } }, () => {});
  return Promise.race([p, new Promise((_, no) => { timer = setTimeout(() => { late = true; no(new Error('timeout')); }, ms); })]).finally(() => clearTimeout(timer));
}
export async function runFeed(env, stub, { fetcher = fetch, limits = HOST, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  if (env.FEED_HOST !== 'worker') return 'off';
  const r = await stub.fetch('https://internal/feed-host', { headers: { Upgrade: 'websocket' } }), ws = r.webSocket;
  if (!ws) { await r.body?.cancel?.().catch(() => {}); return 'busy'; }
  return new Promise(resolve => {
    let pp = null, done = false, dialling = false, sent = Date.now();
    const send = x => { try { ws.send(x); sent = Date.now(); return true; } catch { return false; } };
    const finish = (say, why) => {
      if (done) return; done = true; for (const t of timers) clearTimeout(t); clearInterval(beat);
      if (pp) { const old = pp; pp = null; try { old.close(1000, 'Done'); } catch {} }   // PumpPortal first: the next dial comes after this
      if (say) send('j' + JSON.stringify(say));
      try { ws.close(1000, 'Done'); } catch {}
      resolve(why);
    };
    const timers = [setTimeout(() => finish({ t: 'end' }, 'limit'), limits.maxMs), setTimeout(() => { if (!dialling) finish(null, 'not_needed'); }, limits.standbyMs)];
    const beat = setInterval(() => { if (Date.now() - sent >= limits.beatMs && !send('h')) finish(null, 'object_lost'); }, Math.max(10, limits.beatMs / 4));
    const start = async wait => {
      if (dialling || done) return; dialling = true;
      if (wait) await sleep(wait);
      if (done) return;
      try {
        const a = await dial(env, { fetcher, ms: limits.handshakeMs }), s = a.webSocket;
        if (!s || a.status !== 101) { await a.body?.cancel?.().catch(() => {}); return finish({ t: 'fail', status: a.status, tag: 'upgrade_http_' + a.status }, 'refused'); }
        if (done) { try { s.accept(); s.close(1000, 'Done'); } catch {} return; }
        pp = s;
        s.addEventListener('message', ev => { if (pp !== s) return; if (!send('m' + (typeof ev.data === 'string' ? ev.data : new TextDecoder().decode(ev.data)))) finish(null, 'object_lost'); });
        const lost = ev => { if (pp !== s) return; pp = null; try { s.close(); } catch {} finish({ t: 'lost', code: Number.isInteger(ev?.code) ? ev.code : null }, 'lost'); };
        s.addEventListener('close', lost); s.addEventListener('error', lost);
        s.accept();
        send('j{"t":"up"}');
        s.send(JSON.stringify({ method: 'subscribeNewToken' })); s.send(JSON.stringify({ method: 'subscribeMigration' }));
      } catch (e) { finish({ t: 'fail', status: null, tag: (pp ? 'subscribing_' : 'handshake_') + failTag(e) }, 'failed'); }
    };
    ws.addEventListener('message', ev => { const m = String(ev.data); if (m === 'stop') finish({ t: 'end' }, 'handed_over'); else if (m.startsWith('go')) start(Number(m.slice(3)) || 0); });
    ws.addEventListener('close', () => finish(null, 'object_closed')); ws.addEventListener('error', () => finish(null, 'object_closed'));
    ws.accept();
  });
}
