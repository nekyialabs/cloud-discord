// doorkeeper entry point: config -> store -> hub -> policy -> gateways -> HTTP.
import { existsSync, readFileSync } from 'node:fs';
import type { HouseConfig, PolicyDeps, PolicyEngine } from './types.js';
import { ConfigError, loadConfig } from './core/config.js';
import { DiscordGateway } from './core/discord-gateway.js';
import { createHeartbeat } from './core/heartbeat.js';
import { Hub } from './core/hub.js';
import { createHandler, listenAll } from './core/server.js';
import { Store } from './core/store.js';

const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);

function version(): string {
  try { return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version; } catch { return 'unknown'; }
}

type PolicyFactory = (house: HouseConfig, deps: PolicyDeps) => PolicyEngine;

/** The real policy if it has landed, else the mention-only stub. Any other load error is fatal. */
async function loadPolicyFactory(): Promise<{ create: PolicyFactory; name: string }> {
  const spec = './policy/index.js';
  try {
    const mod: any = await import(spec);
    if (typeof mod.createPolicy !== 'function') throw new Error('./policy/index.js has no createPolicy export');
    return { create: mod.createPolicy, name: 'policy' };
  } catch (e: any) {
    if (e?.code === 'ERR_MODULE_NOT_FOUND' && /Cannot find module '[^']*policy[\\/]index\.js'/.test(String(e.message))) {
      const stub = await import('./core/policy-stub.js');
      return { create: stub.createPolicy, name: 'stub (mentions only)' };
    }
    throw e;
  }
}

function readToken(file: string): string | null {
  if (!existsSync(file)) return null;
  const t = readFileSync(file, 'utf8').trim();
  return t || null;
}

async function main() {
  let config;
  try { config = loadConfig(); }
  catch (e) {
    if (e instanceof ConfigError) { console.error(e.message); process.exit(1); }
    throw e;
  }

  // Minds without a token file are skipped (no gateway, no policy rules), not fatal.
  const skipped: string[] = [];
  const tokens: Record<string, string> = {};
  for (const [name, m] of Object.entries(config.minds)) {
    const t = readToken(m.tokenFile);
    if (t) tokens[name] = t;
    else { skipped.push(name); log(`mind=${name} skipped: no token at configured tokenFile`); }
  }

  const store = new Store(config.dbPath);
  const hub = new Hub({ config, store, log });
  for (const n of skipped) hub.skipped.add(n);

  const house: HouseConfig = {
    ...config.house,
    minds: Object.fromEntries(Object.entries(hub.rules).filter(([n]) => !skipped.includes(n))),
  };

  // Pending policy timers, so shutdown could cancel them; each leaves the set when it fires or is
  // cancelled, or a long-running service would keep every timer it ever made
  const timers = new Set<{ cancel(): void }>();
  const deps: PolicyDeps = {
    now: () => Date.now(),
    emit: hub.emitWake,
    schedule(atMs, fn) {
      const h = { cancel: () => { clearTimeout(t); timers.delete(h); } };
      const t = setTimeout(() => {
        timers.delete(h);
        try { fn(); } catch (e: any) { log(`policy timer callback threw: ${e?.stack ?? e}`); }
      }, Math.min(2 ** 31 - 1, Math.max(0, atMs - Date.now())));
      timers.add(h);
      return h;
    },
    context: hub,
    state: m => hub.state(m),
    saveState: (m, s) => hub.saveState(m, s),
    log: line => log(`policy ${line}`),
  };
  const { create, name: policyName } = await loadPolicyFactory();
  const policy = create(house, deps);
  hub.setPolicy(policy);
  hub.replayCarryover();   // held messages from before the restart, before any gateway connects
  log(`policy: ${policyName}; minds=${Object.keys(house.minds).join(',') || '(none)'}`);

  const names = config.house.houseMembers;
  for (const [name, token] of Object.entries(tokens)) {
    hub.addGateway(new DiscordGateway(name, token, config.minds[name].rules.guilds, names, log));
  }

  const startedAt = Date.now();
  const handler = createHandler({ config, store, hub, policy: () => policy, policyName, version: version(), startedAt, skipped, log });
  const http = listenAll(handler, config.listen, config.port, log);

  const stopHeartbeat = createHeartbeat({
    config: config.heartbeat,
    statuses: () => hub.gatewayList().map(g => g.status()),
    log,
  }).start();

  const sweep = () => {
    try { hub.pruneAllStates(); const n = store.sweep(Date.now()); if (n) log(`sweep removed=${n}`); } catch (e: any) { log(`sweep failed: ${e?.message ?? e}`); }
  };
  sweep();
  const sweeper = setInterval(sweep, 10 * 60_000);

  const carrySaver = setInterval(() => hub.saveCarryover(), 60_000);
  void hub.start();
  log(`doorkeeper ${version()} up`);

  let stopping = false;
  const shutdown = async (sig: string) => {
    if (stopping) return;
    stopping = true;
    log(`${sig}: shutting down`);
    clearInterval(sweeper);
    clearInterval(carrySaver);
    stopHeartbeat();
    http.close();
    hub.saveCarryover();
    await hub.stop();
    store.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('uncaughtException', e => {
    log(`uncaughtException: ${(e as any)?.stack ?? e}`);
    try { hub.saveCarryover(); } catch { /* best effort */ }
    process.exit(1);   // systemd restarts us
  });
  process.on('unhandledRejection', e => log(`unhandledRejection: ${(e as any)?.message ?? e}`));
}

main().catch(e => { console.error(e); process.exit(1); });
