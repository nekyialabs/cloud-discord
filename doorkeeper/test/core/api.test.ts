import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Hub } from '../../src/core/hub.js';
import { createHandler } from '../../src/core/server.js';
import { Store } from '../../src/core/store.js';
import type { Wake, WaitResponse } from '../../src/types.js';
import { CH, LANTERN_KEY, PRIV, PEBBLE_KEY, testConfig, FakeGateway } from './helpers.js';

let server: http.Server, base: string, hub: Hub, store: Store;
const auth = (key = LANTERN_KEY) => ({ authorization: `Bearer ${key}` });
const call = async (path: string, init: RequestInit & { key?: string | null } = {}) => {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (init.key !== null) Object.assign(headers, auth(init.key));
  const res = await fetch(base + path, { ...init, headers });
  const text = await res.text();
  let json: any = null; try { json = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, json, text };
};
const wake = (mind: string, channelId = CH, createdAt = Date.now()): Wake =>
  ({ mind, urgency: 'now', guildId: 'g', channelId, kinds: ['mention'], messageIds: ['1'], text: 'hello', createdAt });

before(async () => {
  store = new Store(':memory:');
  hub = new Hub({ config: testConfig(), store });
  hub.addGateway(Object.assign(new FakeGateway('lantern'), {}));
  server = http.createServer(createHandler({
    config: testConfig(), store, hub, policy: () => ({ onMessage() {}, onOwnPost() {}, stateChanged() {}, pendingMessages: () => [], snapshot: () => ({ lantern: { pending: 2, paused: [{ channelId: PRIV, held: 1, until: null }] } }) }),
    policyName: 'test', version: '9.9.9', startedAt: Date.now(), skipped: ['kettle'], log: () => {},
  }));
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server.closeAllConnections(); server.close(); });

test('auth: missing, wrong and zero keys are 401; the mind comes from the key', async () => {
  assert.equal((await call('/v1/me', { key: null })).status, 401);
  assert.equal((await call('/v1/me', { key: 'nope' })).status, 401);
  assert.equal((await call('/v1/me', { key: '' })).status, 401);
  assert.equal((await call('/v1/wait?timeout=0', { key: 'x'.repeat(64) })).status, 401);
  assert.equal((await call('/v1/me?mind=pebble')).json.mind, 'lantern');
  assert.equal((await call('/v1/me', { key: PEBBLE_KEY })).json.mind, 'pebble');
  assert.equal((await call('/healthz', { key: null })).status, 200);
});

test('long-poll: returns at once when wakes exist, per mind only', async () => {
  hub.emitWake(wake('lantern')); hub.emitWake(wake('pebble'));
  const t = Date.now();
  const r = await call('/v1/wait?after=0&timeout=5');
  assert.ok(Date.now() - t < 1000);
  const body = r.json as WaitResponse;
  assert.equal(body.wakes.length, 1);
  assert.equal(body.wakes[0].mind, 'lantern');
  assert.equal(body.next, body.wakes[0].seq);
  assert.deepEqual(body.holds, {});
  await call('/v1/ack', { method: 'POST', body: JSON.stringify({ through: body.next }) });
});

test('long-poll: holds the request, then wakes when one is emitted', async () => {
  const head = (await call('/v1/me')).json.head;
  const t = Date.now();
  const pending = call(`/v1/wait?after=${head}&timeout=10`);
  await new Promise(r => setTimeout(r, 150));
  hub.emitWake(wake('pebble'));            // another mind's wake does not release it
  await new Promise(r => setTimeout(r, 100));
  hub.emitWake(wake('lantern'));
  const r = await pending;
  const waited = Date.now() - t;
  assert.ok(waited >= 200 && waited < 3000, `waited ${waited}ms`);
  assert.equal((r.json as WaitResponse).wakes.length, 1);
});

test('long-poll: times out empty with next unchanged', async () => {
  const head = store.head();
  const t = Date.now();
  const r = await call(`/v1/wait?after=${head}&timeout=1`);
  assert.ok(Date.now() - t >= 900);
  assert.deepEqual([r.status, r.json.wakes.length, r.json.next], [200, 0, head]);
});

test('long-poll: an after beyond the head (replaced database) restarts from the head', async () => {
  const r = await call('/v1/wait?after=99999&timeout=0');
  assert.equal(r.json.next, store.head());
});

test('hold, focus alias, watch, presence, clear', async () => {
  const post = (p: string, b: unknown) => call(p, { method: 'POST', body: JSON.stringify(b) });
  let r = await post('/v1/hold', { reason: 'with Person', on: true, minutes: 30 });
  assert.equal(r.status, 200);
  assert.ok(r.json.holds['with Person'].until > Date.now());
  await post('/v1/focus', { on: true });
  assert.equal(hub.state('lantern').holds['focus'].until, null);
  assert.deepEqual(Object.keys((await call('/v1/wait?timeout=0')).json.holds).sort(), ['focus', 'with Person']);
  await post('/v1/hold', { reason: 'with Person', on: false });
  await post('/v1/focus', { on: false });
  assert.deepEqual(hub.state('lantern').holds, {});
  assert.equal((await post('/v1/hold', { reason: '', on: true })).status, 400);
  assert.equal((await post('/v1/hold', { reason: 'x', on: 'yes' })).status, 400);
  r = await post('/v1/hold', { reason: 'overnight', on: true, digest: false });
  assert.equal(hub.state('lantern').holds['overnight'].digest, false);
  r = await post('/v1/hold', { reason: 'plain', on: true, digest: true });
  assert.equal('digest' in hub.state('lantern').holds['plain'], false);
  assert.equal((await post('/v1/hold', { reason: 'x', on: true, digest: 'no' })).status, 400);
  await post('/v1/hold', { reason: 'overnight', on: false });
  await post('/v1/hold', { reason: 'plain', on: false });

  assert.equal((await post('/v1/watch', { key: 'msg:1000000000000000049', minutes: 60 })).status, 200);
  assert.equal((await post('/v1/watch', { key: 'thing:1', minutes: 60 })).status, 400);
  assert.equal((await post('/v1/watch', { key: 'user:1000000000000000049' })).status, 400);
  assert.ok(hub.state('lantern').watches['msg:1000000000000000049'] > Date.now());
  await call('/v1/watch?key=msg:1000000000000000049', { method: 'DELETE' });
  assert.deepEqual(hub.state('lantern').watches, {});

  assert.equal((await post('/v1/presence', { channel_id: CH, minutes: 20 })).status, 200);
  assert.ok(hub.state('lantern').presence[CH] > Date.now());
  await call(`/v1/presence?channel_id=${CH}`, { method: 'DELETE' });
  assert.deepEqual(hub.state('lantern').presence, {});
  assert.equal(store.loadState('lantern').presence[CH], undefined, 'state was saved');

  store.ack('lantern', store.head(), Date.now());
  const head = store.head();
  hub.emitWake(wake('lantern', CH, 1000));
  hub.emitWake(wake('lantern', CH, Date.now() + 10_000));
  const c = await post('/v1/clear', { before_ms: Date.now() });
  assert.equal(c.json.dropped, 1);
  assert.equal((await call(`/v1/wait?after=${head}&timeout=0`)).json.wakes.length, 1);
});

test('/status: no auth, no message text, private channels masked; html on request', async () => {
  hub.emitWake({ ...wake('lantern', PRIV), text: 'SECRET-NOOK-TEXT' });
  const r = await call('/status', { key: null });
  assert.equal(r.status, 200);
  assert.equal(r.json.version, '9.9.9');
  assert.equal(r.json.gateways.lantern.state, 'ready');
  assert.equal(r.json.gateways.kettle.state, 'no-token');
  assert.equal(r.json.policySnapshot.lantern.paused[0].channelId, 'private');
  assert.ok(!r.text.includes('SECRET-NOOK-TEXT') && !r.text.includes(PRIV));
  const html = await fetch(base + '/status', { headers: { accept: 'text/html' } });
  assert.match(html.headers.get('content-type')!, /text\/html/);
  assert.ok((await html.text()).includes('<table>'));
});

test('/status shows a hold count only; reasons stay behind the key; poisonous keys are 400', async () => {
  const post = (p: string, b: unknown) => call(p, { method: 'POST', body: JSON.stringify(b) });
  await post('/v1/hold', { reason: 'private-reason-xyz', on: true, minutes: 10 });
  const s = await call('/status', { key: null });
  assert.equal(s.json.minds.lantern.holds, 1);
  assert.ok(!s.text.includes('private-reason-xyz'));
  const html = await (await fetch(base + '/status', { headers: { accept: 'text/html' } })).text();
  assert.ok(!html.includes('private-reason-xyz'));
  assert.ok(Object.keys((await call('/v1/me')).json.state.holds).includes('private-reason-xyz'));
  for (const reason of ['__proto__', '__x', 'constructor', 'prototype']) {
    assert.equal((await post('/v1/hold', { reason, on: true })).status, 400, reason);
  }
  assert.equal(({} as any).polluted, undefined);
  await post('/v1/hold', { reason: 'private-reason-xyz', on: false });
});
