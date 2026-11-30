import test from 'node:test';
import assert from 'node:assert/strict';
import { createHeartbeat, isHealthy } from '../../src/core/heartbeat.js';
import { testConfig } from './helpers.js';

const cfg = { url: 'https://worker.example/heartbeat/doorkeeper', name: 'doorkeeper', keyFile: '/etc/doorkeeper/heartbeat.key', everySec: 300 };
const T = 10_000_000;

function rig(statuses: Array<{ state: any; since: number }>, key: string | null = 'secret-hb-key') {
  const calls: Array<{ url: string; init: any }> = [];
  const logs: string[] = [];
  const hb = createHeartbeat({
    config: cfg, statuses: () => statuses, log: l => logs.push(l), now: () => T,
    readKey: () => key,
    fetch: (async (url: any, init: any) => { calls.push({ url: String(url), init }); return new Response('ok', { status: 200 }); }) as typeof fetch,
  });
  return { hb, calls, logs };
}

test('healthy: sends the bearer key to the url and logs the status only', async () => {
  const { hb, calls, logs } = rig([{ state: 'ready', since: T - 1000 }]);
  assert.equal(await hb.tick(), 'sent');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, cfg.url);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.authorization, 'Bearer secret-hb-key');
  assert.ok(logs.some(l => l.includes('200')));
  assert.ok(!logs.some(l => l.includes('secret-hb-key')));
});

test('unhealthy: a gateway down for 6 minutes means no heartbeat', async () => {
  const { hb, calls } = rig([{ state: 'ready', since: T - 1000 }, { state: 'disconnected', since: T - 6 * 60_000 }]);
  assert.equal(await hb.tick(), 'unhealthy');
  assert.equal(calls.length, 0);
});

test('a gateway down for only 4 minutes is still healthy; none ready is not', () => {
  assert.equal(isHealthy([{ state: 'ready', since: 0 }, { state: 'error', since: T - 4 * 60_000 }], T), true);
  assert.equal(isHealthy([{ state: 'starting', since: T }], T), false);
  assert.equal(isHealthy([], T), false);
});

test('a missing key file skips with one log line, however often it ticks', async () => {
  const { hb, calls, logs } = rig([{ state: 'ready', since: T }], null);
  assert.equal(await hb.tick(), 'no-key');
  assert.equal(await hb.tick(), 'no-key');
  assert.equal(calls.length, 0);
  assert.equal(logs.length, 1);
});

test('a fetch error is caught and logged without the url or key', async () => {
  const logs: string[] = [];
  const hb = createHeartbeat({
    config: cfg, statuses: () => [{ state: 'ready', since: T }], log: l => logs.push(l), now: () => T, readKey: () => 'secret-hb-key',
    fetch: (async () => { throw new TypeError('connect failed https://worker.example secret-hb-key'); }) as typeof fetch,
  });
  assert.equal(await hb.tick(), 'failed');
  assert.ok(logs.length === 1 && !logs[0].includes('secret') && !logs[0].includes('worker.example'));
});

test('no heartbeat configured: tick does nothing and start logs one line', async () => {
  const logs: string[] = [];
  const hb = createHeartbeat({ config: null, statuses: () => [], log: l => logs.push(l) });
  assert.equal(await hb.tick(), 'off');
  hb.start()();
  assert.equal(logs.length, 1);
});

test('config: heartbeat is optional and validated', () => {
  assert.equal(testConfig().heartbeat, null);
  assert.equal(testConfig({ heartbeat: cfg }).heartbeat?.everySec, 300);
  assert.throws(() => testConfig({ heartbeat: { url: 'not a url', keyFile: '' } }), /heartbeat/);
});
