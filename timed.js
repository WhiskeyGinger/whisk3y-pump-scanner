// A request with a time limit that ends when the answer is in (2027-01-01, Ultimate issue #231).
// AbortSignal.timeout(8000) keeps its timer running after the answer. A Durable Object with a running timer cannot hibernate, so a 0.3 s request
// was billed as 8 s. Here the body is read inside the limit and the timer is then cleared. Same limit, same errors, same answer.
const EMPTY = new Set([101, 204, 205, 304]);
export async function timed(go, ms) {
  const c = new AbortController(), t = setTimeout(() => c.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), ms);
  try {
    const r = await go(c.signal);
    if (!(r instanceof Response) || r.webSocket || r.bodyUsed) return r;   // test doubles and sockets pass through
    if (EMPTY.has(r.status) || !r.body) return r;
    const h = new Headers(r.headers); h.delete('content-encoding'); h.delete('content-length');   // the body is already decoded
    return new Response(await r.arrayBuffer(), { status: r.status, statusText: r.statusText, headers: h });
  } finally { clearTimeout(t); }
}
