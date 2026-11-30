// The HTTP side: the door's long-poll API, the /mcp endpoint, plus /status and /healthz. Auth is a bearer door key,
// checked as sha256 in constant time; the mind always comes from the key, never the URL.
import { createHash, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import type { MindState } from '../types.js';
import { ZERO_HASH, type DoorkeeperConfig } from './config.js';
import { handleRpc } from './mcp.js';
import { createOps, HttpError, type Abort, type ApiDeps } from './ops.js';

export type { ApiDeps } from './ops.js';

const MAX_BODY = 16 * 1024;

export function sha256hex(s: string): string { return createHash('sha256').update(s).digest('hex'); }

/** Which mind does this door key belong to? Compares against every hash, no early exit. */
export function authKey(config: DoorkeeperConfig, key: string | undefined): string | null {
  if (!key) return null;
  const given = Buffer.from(sha256hex(key), 'hex');
  let found: string | null = null;
  for (const [name, e] of Object.entries(config.minds)) {
    if (e.doorKeySha256 === ZERO_HASH) continue;
    const want = Buffer.from(e.doorKeySha256, 'hex');
    if (want.length === given.length && timingSafeEqual(want, given)) found = name;
  }
  return found;
}

export function authMind(config: DoorkeeperConfig, header: string | undefined): string | null {
  const m = /^Bearer\s+(\S+)$/i.exec(header ?? '');
  return m ? authKey(config, m[1]) : null;
}

const esc = (s: string) => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

export function createHandler(d: ApiDeps): http.RequestListener {
  const { config, store, hub } = d;
  const mkOps = createOps(d);
  const now = () => hub.now();
  const liveHolds = (s: MindState): MindState['holds'] =>
    Object.fromEntries(Object.entries(s.holds).filter(([, h]) => h.until === null || h.until > now()));

  const send = (res: http.ServerResponse, status: number, body: unknown, type = 'application/json') => {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    res.writeHead(status, { 'content-type': type + '; charset=utf-8', 'cache-control': 'no-store' });
    res.end(text);
  };

  const readJson = (req: http.IncomingMessage): Promise<any> => new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new HttpError(413, 'body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new HttpError(400, 'body is not valid JSON')); }
    });
    req.on('error', reject);
  });

  const abortOf = (res: http.ServerResponse): Abort => {
    let gone = false;
    res.on('close', () => { if (!res.writableEnded) gone = true; });
    return { gone: () => gone, onAbort: fn => res.on('close', fn) };
  };

  // MCP over Streamable HTTP: POST only, JSON replies. The key is a Bearer header or, for clients that
  // cannot set headers, the last path segment of /mcp/k/<key>. Nothing here logs the path.
  async function mcp(req: http.IncomingMessage, res: http.ServerResponse, pathKey: string | null) {
    if (req.method !== 'POST') { res.setHeader('allow', 'POST'); throw new HttpError(405, 'POST only'); }
    const mind = pathKey !== null ? authKey(config, pathKey) : authMind(config, req.headers.authorization);
    if (!mind) { res.setHeader('www-authenticate', 'Bearer'); throw new HttpError(401, 'bad or missing door key'); }
    let body: any;
    try { body = await readJson(req); }
    catch (e) {
      if (e instanceof HttpError && e.status === 400) return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
      throw e;
    }
    const ops = mkOps(mind);
    const abort = abortOf(res);
    const batch = Array.isArray(body);
    if (batch && !body.length) return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'empty batch' } });
    const replies = (await Promise.all((batch ? body : [body]).map((m: unknown) => handleRpc(m, ops, abort)))).filter(r => r !== null);
    if (abort.gone()) return;
    if (!replies.length) { res.writeHead(202, { 'cache-control': 'no-store' }); return res.end(); }
    return send(res, 200, batch ? replies : replies[0]);
  }

  async function route(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://doorkeeper');
    const path = url.pathname;
    const method = req.method ?? 'GET';

    if (path === '/healthz' && method === 'GET') return send(res, 200, { ok: true });
    if (path === '/status' && method === 'GET') return status(req, res);

    if (path === '/mcp') return mcp(req, res, null);
    if (path.startsWith('/mcp/k/')) {
      let key = path.slice('/mcp/k/'.length);
      try { key = decodeURIComponent(key); } catch { /* use as given */ }
      return mcp(req, res, key);
    }

    if (!path.startsWith('/v1/')) throw new HttpError(404, 'not found');
    const mind = authMind(config, req.headers.authorization);
    if (!mind) { res.setHeader('www-authenticate', 'Bearer'); throw new HttpError(401, 'bad or missing door key'); }
    const ops = mkOps(mind);

    if (path === '/v1/wait' && method === 'GET') {
      const tRaw = url.searchParams.get('timeout');
      const timeoutS = Math.min(30, Math.max(0, tRaw === null ? 25 : Number(tRaw) || 0));
      const r = await ops.wait(Number(url.searchParams.get('after') ?? '0'), timeoutS, abortOf(res));
      return r ? send(res, 200, r) : undefined;
    }

    if (path === '/v1/me' && method === 'GET') return send(res, 200, ops.me());

    if (path === '/v1/ack' && method === 'POST') {
      ops.ack((await readJson(req)).through);
      return send(res, 200, { ok: true });
    }

    if ((path === '/v1/hold' || path === '/v1/focus') && method === 'POST') {
      const b = await readJson(req);
      const holds = ops.hold({ reason: path === '/v1/focus' ? 'focus' : b.reason, on: b.on, minutes: b.minutes, digest: b.digest });
      return send(res, 200, { ok: true, holds });
    }

    if (path === '/v1/watch' && method === 'POST') return send(res, 200, { ok: true, watches: ops.watch(await readJson(req)) });
    if (path === '/v1/watch' && method === 'DELETE') return send(res, 200, { ok: true, watches: ops.unwatch(url.searchParams.get('key') ?? '') });

    if (path === '/v1/presence' && method === 'POST') { ops.presence(await readJson(req)); return send(res, 200, { ok: true }); }
    if (path === '/v1/presence' && method === 'DELETE') { ops.unpresence(url.searchParams.get('channel_id') ?? ''); return send(res, 200, { ok: true }); }

    if (path === '/v1/clear' && method === 'POST') return send(res, 200, { ok: true, dropped: ops.clear((await readJson(req)).before_ms) });

    throw new HttpError(405, 'no such route');
  }

  function statusData() {
    const t = now();
    const gateways: Record<string, unknown> = {};
    for (const g of hub.gatewayList()) {
      const s = g.status();
      gateways[g.mind] = { state: s.state, pingMs: s.ping, sinceMs: t - s.since };
    }
    for (const m of d.skipped) gateways[m] = { state: 'no-token' };
    const minds: Record<string, unknown> = {};
    for (const name of Object.keys(config.minds)) {
      const ack = store.getAck(name);
      minds[name] = {
        lastWakeAt: store.lastWakeAt(name),
        lastAckAt: ack?.at ?? null,
        ackedThrough: ack?.through ?? 0,
        queueDepth: store.queueDepth(name, t),
        longPollsWaiting: hub.waiters.count(name),
        holds: Object.keys(liveHolds(hub.state(name))).length,   // a count only: reasons are private to the mind (/v1/me)
      };
    }
    // channel IDs of private rooms never appear: counts only
    let policy: unknown = null;
    const p = d.policy();
    if (p) {
      const snap = p.snapshot();
      policy = Object.fromEntries(Object.entries(snap).map(([mind, s]) => [mind, {
        pending: s.pending,
        paused: s.paused.map(x => ({ channelId: hub.isPrivate(x.channelId) ? 'private' : x.channelId, held: x.held, until: x.until })),
      }]));
    }
    return { version: d.version, policy: d.policyName, uptimeSec: Math.floor((t - d.startedAt) / 1000), now: t, head: store.head(), gateways, minds, policySnapshot: policy };
  }

  function status(req: http.IncomingMessage, res: http.ServerResponse) {
    const data = statusData();
    if (!String(req.headers.accept ?? '').includes('text/html')) return send(res, 200, data);
    const rows = Object.entries(data.minds as Record<string, any>).map(([name, m]) => {
      const g = (data.gateways as any)[name] ?? {};
      const ago = (ts: number | null) => (ts ? `${Math.round((data.now - ts) / 1000)}s ago` : '-');
      return `<tr><td>${esc(name)}</td><td>${esc(String(g.state ?? '-'))}</td><td>${g.pingMs ?? '-'}</td><td>${m.queueDepth}</td><td>${ago(m.lastWakeAt)}</td><td>${ago(m.lastAckAt)}</td><td>${m.holds || '-'}</td></tr>`;
    }).join('');
    const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>doorkeeper</title>
<style>body{font:15px system-ui;margin:2rem;max-width:60rem}table{border-collapse:collapse}td,th{padding:.3rem .8rem;border-bottom:1px solid #8884;text-align:left}pre{background:#8881;padding:1rem;overflow:auto}</style>
<h1>doorkeeper ${esc(data.version)}</h1><p>up ${data.uptimeSec}s &middot; policy: ${esc(data.policy)} &middot; head seq ${data.head}</p>
<table><tr><th>mind</th><th>gateway</th><th>ping ms</th><th>queued</th><th>last wake</th><th>last ack</th><th>holds</th></tr>${rows}</table>
<h2>policy</h2><pre>${esc(JSON.stringify(data.policySnapshot, null, 2))}</pre>`;
    return send(res, 200, html, 'text/html');
  }

  return (req, res) => {
    route(req, res).catch(e => {
      if (res.headersSent) { res.end(); return; }
      if (e instanceof HttpError) return send(res, e.status, { error: e.message });
      d.log(`http error: ${e?.message ?? e}`);
      send(res, 500, { error: 'internal error' });
    });
  };
}

/** Bind the handler on every listen address; keep retrying an address that isn't up yet (e.g. a VPN address at boot). */
export function listenAll(handler: http.RequestListener, addrs: string[], port: number, log: (l: string) => void) {
  const servers: http.Server[] = [];
  let closed = false;
  for (const addr of addrs) {
    const srv = http.createServer(handler);
    srv.keepAliveTimeout = 65_000;
    const tryBind = () => {
      if (closed) return;
      srv.once('error', (e: any) => {
        log(`listen ${addr}:${port} failed (${e.code ?? e.message}); retrying in 5s`);
        setTimeout(tryBind, 5000);
      });
      srv.listen(port, addr, () => { srv.removeAllListeners('error'); log(`listening on ${addr}:${port}`); });
    };
    tryBind();
    servers.push(srv);
  }
  return { close() { closed = true; for (const s of servers) { s.closeAllConnections?.(); s.close(); } } };
}
