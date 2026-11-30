import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Hub } from '../../src/core/hub.js';
import { createHandler } from '../../src/core/server.js';
import { Store } from '../../src/core/store.js';
import type { Wake } from '../../src/types.js';
import { CH, LANTERN_KEY, PEBBLE_KEY, testConfig } from './helpers.js';

let server: http.Server, base: string, hub: Hub, store: Store;
const logs: string[] = [];

const wake = (mind: string, text: string): Wake =>
  ({ mind, urgency: 'now', guildId: 'g', channelId: CH, kinds: ['mention'], messageIds: ['1'], text, createdAt: Date.now() });

let rid = 0;
const rpc = async (method: string, params: unknown = {}, o: { key?: string | null; path?: string } = {}) => {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (o.key !== null && !o.path) headers.authorization = `Bearer ${o.key ?? LANTERN_KEY}`;
  const res = await fetch(base + (o.path ?? '/mcp'), { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: ++rid, method, params }) });
  const text = await res.text();
  let json: any = null; try { json = JSON.parse(text); } catch { /* empty */ }
  return { status: res.status, json, text };
};
const tool = (name: string, args: unknown = {}, o = {}) => rpc('tools/call', { name, arguments: args }, o);
const textOf = (r: { json: any }) => r.json.result.content[0].text as string;

before(async () => {
  store = new Store(':memory:');
  hub = new Hub({ config: testConfig(), store });
  server = http.createServer(createHandler({
    config: testConfig(), store, hub, policy: () => ({ onMessage() {}, onOwnPost() {}, stateChanged() {}, pendingMessages: () => [], snapshot: () => ({}) }),
    policyName: 'test', version: '9.9.9', startedAt: Date.now(), skipped: [], log: l => logs.push(l),
  }));
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server.closeAllConnections(); server.close(); });

test('initialize echoes the protocol version and names the server; initialized is a 202 with no body', async () => {
  const r = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'x', version: '1' } });
  assert.equal(r.status, 200);
  assert.equal(r.json.result.protocolVersion, '2025-03-26');
  assert.equal(r.json.result.serverInfo.name, 'doorkeeper');
  assert.deepEqual(r.json.result.capabilities, { tools: {} });
  assert.equal((await rpc('initialize', {})).json.result.protocolVersion, '2025-06-18');
  const res = await fetch(base + '/mcp', { method: 'POST', headers: { authorization: `Bearer ${LANTERN_KEY}` }, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
  assert.equal(res.status, 202);
  assert.equal(await res.text(), '');
  assert.deepEqual((await rpc('ping')).json.result, {});
});

test('tools/list names every door tool', async () => {
  const names = (await rpc('tools/list')).json.result.tools.map((t: any) => t.name);
  assert.deepEqual(names, ['door_wait', 'door_ack', 'door_hold', 'door_watch', 'door_unwatch', 'door_presence', 'door_me']);
});

test('door_wait returns a wake emitted while waiting, then next: <seq>', async () => {
  const p = tool('door_wait', { after: store.head(), timeout_s: 5 });
  await new Promise(r => setTimeout(r, 100));
  hub.emitWake(wake('lantern', 'first wake'));
  hub.emitWake(wake('pebble', 'not for lantern'));
  const r = await p;
  const lines = textOf(r).split('\n');
  assert.equal(lines[0], 'first wake');
  assert.match(lines[lines.length - 1], /^next: \d+$/);
  assert.ok(!textOf(r).includes('not for lantern'));
  const seq = Number(lines[lines.length - 1].slice(6));
  await tool('door_ack', { through: seq });
});

test('door_wait joins several wakes with ---', async () => {
  const after = store.head();
  hub.emitWake(wake('lantern', 'one')); hub.emitWake(wake('lantern', 'two'));
  const t = textOf(await tool('door_wait', { after, timeout_s: 1 }));
  assert.match(t, /^one\n---\ntwo\nnext: \d+$/);
});

test('door_wait without after continues from the acked cursor, and times out cleanly', async () => {
  const head = store.head();
  await tool('door_ack', { through: head });
  hub.emitWake(wake('lantern', 'after the ack'));
  const t = textOf(await tool('door_wait', { timeout_s: 1 }));
  assert.match(t, /^after the ack\nnext: \d+$/);
  assert.ok(!t.includes('one'));
  const quiet = textOf(await tool('door_wait', { after: store.head(), timeout_s: 0 }));
  assert.match(quiet, /^no new wakes\nnext: \d+$/);
});

test('the other tools share /v1 validation and report errors as isError', async () => {
  assert.equal((await tool('door_hold', { reason: 'with Person', on: true, minutes: 5 })).json.result.isError, undefined);
  const bad = await tool('door_hold', { reason: '', on: true });
  assert.equal(bad.json.result.isError, true);
  assert.match(textOf(bad), /reason must be/);
  assert.equal((await tool('door_watch', { key: 'nope', minutes: 5 })).json.result.isError, true);
  assert.equal((await tool('door_watch', { key: 'user:1000000000000000010', minutes: 5 })).json.result.isError, undefined);
  assert.equal((await tool('door_unwatch', { key: 'user:1000000000000000010' })).json.result.isError, undefined);
  assert.equal((await tool('door_presence', { channel_id: CH, minutes: 10 })).json.result.isError, undefined);
  assert.equal((await tool('door_presence', { channel_id: 'x', minutes: 10 })).json.result.isError, true);
  assert.equal((await tool('door_ack', { through: -1 })).json.result.isError, true);
  const me = JSON.parse(textOf(await tool('door_me')));
  assert.equal(me.mind, 'lantern');
  assert.ok(me.state.holds['with Person']);
  assert.ok(me.state.presence[CH]);
  assert.equal((await tool('door_hold', { reason: 'with Person', on: false })).json.result.isError, undefined);
});

test('auth: header, path form, wrong key 401, GET 405; the mind comes from the key', async () => {
  assert.equal((await rpc('ping', {}, { key: PEBBLE_KEY })).status, 200);
  const viaPath = await tool('door_me', {}, { path: `/mcp/k/${PEBBLE_KEY}` });
  assert.equal(viaPath.status, 200);
  assert.equal(JSON.parse(textOf(viaPath)).mind, 'pebble');
  assert.equal((await rpc('ping', {}, { key: 'nope' })).status, 401);
  assert.equal((await rpc('ping', {}, { key: null })).status, 401);
  assert.equal((await rpc('ping', {}, { path: '/mcp/k/nope' })).status, 401);
  assert.equal((await rpc('ping', {}, { path: '/mcp/k/' })).status, 401);
  assert.equal((await fetch(base + '/mcp', { headers: { authorization: `Bearer ${LANTERN_KEY}` } })).status, 405);
  assert.equal((await fetch(base + `/mcp/k/${LANTERN_KEY}`)).status, 405);
  assert.ok(!logs.some(l => l.includes(LANTERN_KEY) || l.includes(PEBBLE_KEY) || l.includes('/mcp/k/')));
});

test('unknown tool and method are JSON-RPC errors; bad JSON is a parse error', async () => {
  assert.equal((await tool('door_nope')).json.error.code, -32602);
  assert.equal((await rpc('nope/nope')).json.error.code, -32601);
  const res = await fetch(base + '/mcp', { method: 'POST', headers: { authorization: `Bearer ${LANTERN_KEY}` }, body: '{not json' });
  assert.equal(res.status, 400);
  assert.equal(((await res.json()) as any).error.code, -32700);
});
