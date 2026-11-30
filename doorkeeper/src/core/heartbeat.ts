// Optional heartbeat to a monitor (e.g. the cloud-discord worker): POST <url> with a bearer key, every everySec, but only while the
// doorkeeper is healthy. When it is not, it stays silent so the worker raises the alarm in Discord.
// The key is read from keyFile at each send (a rotation needs no restart) and is never logged.
import { readFileSync } from 'node:fs';
import type { GatewayStatus } from './gateway.js';
import type { HeartbeatConfig } from './config.js';

export const DOWN_LIMIT_MS = 5 * 60_000;

/** At least one gateway ready, and none (that has a token) not-ready for more than 5 minutes. */
export function isHealthy(statuses: Pick<GatewayStatus, 'state' | 'since'>[], nowMs: number): boolean {
  if (!statuses.some(s => s.state === 'ready')) return false;
  return !statuses.some(s => s.state !== 'ready' && nowMs - s.since > DOWN_LIMIT_MS);
}

export interface HeartbeatDeps {
  config: HeartbeatConfig | null;
  statuses: () => Pick<GatewayStatus, 'state' | 'since'>[];   // only gateways that exist (a mind with no token has none)
  log: (line: string) => void;
  fetch?: typeof fetch;
  now?: () => number;
  readKey?: (file: string) => string | null;
}

const readKeyFile = (file: string): string | null => {
  try { return readFileSync(file, 'utf8').trim() || null; } catch { return null; }
};

export function createHeartbeat(d: HeartbeatDeps) {
  const doFetch = d.fetch ?? fetch;
  const now = d.now ?? Date.now;
  const readKey = d.readKey ?? readKeyFile;
  let lastNote = '';
  // log a skip once per change, not every five minutes
  const note = (s: string) => { if (s !== lastNote) { lastNote = s; d.log(s); } };

  async function tick(): Promise<'sent' | 'unhealthy' | 'no-key' | 'failed' | 'off'> {
    const c = d.config;
    if (!c) return 'off';
    try {
      if (!isHealthy(d.statuses(), now())) { note('heartbeat skipped: not healthy (staying silent)'); return 'unhealthy'; }
      const key = readKey(c.keyFile);
      if (!key) { note('heartbeat skipped: no key at heartbeat.keyFile'); return 'no-key'; }
      const res = await doFetch(c.url, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}` },
        redirect: 'manual',                       // never forward the key to somewhere else
        signal: AbortSignal.timeout(10_000),
      });
      lastNote = '';
      d.log(`heartbeat ${c.name}: ${res.status}`);
      return res.status >= 200 && res.status < 300 ? 'sent' : 'failed';
    } catch (e: any) {
      lastNote = '';
      d.log(`heartbeat failed: ${e?.name ?? 'error'}`);   // the error text could carry the URL; keep the name only
      return 'failed';
    }
  }

  /** Start the timer. Returns a stopper. Does nothing (one log line) when heartbeat is not configured. */
  function start(): () => void {
    const c = d.config;
    if (!c) { d.log('heartbeat: not configured, skipping'); return () => {}; }
    const first = setTimeout(() => void tick(), Math.min(30, c.everySec) * 1000);
    const every = setInterval(() => void tick(), c.everySec * 1000);
    first.unref?.(); every.unref?.();
    d.log(`heartbeat: every ${c.everySec}s to ${new URL(c.url).origin} as ${c.name}`);
    return () => { clearTimeout(first); clearInterval(every); };
  }

  return { tick, start };
}
