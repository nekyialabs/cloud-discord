import test from 'node:test';
import assert from 'node:assert/strict';
import { Hub, pruneState } from '../../src/core/hub.js';
import { Store, emptyState } from '../../src/core/store.js';
import type { MsgView, PolicyEngine } from '../../src/types.js';
import { CH, FakeGateway, PRIV, sf, testConfig, view } from './helpers.js';

const policyOf = (seen: MsgView[], pending: () => MsgView[] = () => []): PolicyEngine => ({
  onMessage: m => { seen.push(m); }, onOwnPost() {}, stateChanged() {}, pendingMessages: pending, snapshot: () => ({}),
});

test('visibility: visibleTo lists every connected mind whose bot can see the channel, whoever saw it first', () => {
  const hub = new Hub({ config: testConfig(), store: new Store(':memory:') });
  const seen: MsgView[] = [];
  hub.setPolicy(policyOf(seen));
  const lantern = new FakeGateway('lantern'), pebble = new FakeGateway('pebble');
  pebble.sees = new Set([CH]);
  lantern.sees = new Set([CH, PRIV]);
  hub.addGateway(lantern); hub.addGateway(pebble);
  hub.ingest('lantern', view({ id: sf(1), channelId: CH }));
  hub.ingest('lantern', view({ id: sf(2), channelId: PRIV }));          // nook: pebble's bot is not in the room
  assert.deepEqual(seen[0].visibleTo.sort(), ['lantern', 'pebble']);
  assert.deepEqual(seen[1].visibleTo, ['lantern']);
  pebble.state = 'disconnected';
  hub.ingest('pebble', view({ id: sf(3), channelId: CH }));
  assert.deepEqual(seen[2].visibleTo, ['lantern'], 'a bot that is down is not counted');
  assert.deepEqual(hub.recent(CH, 5).at(-1)!.visibleTo, ['lantern']);
});

test('carryover: pending messages are saved (replacing the last save) and replayed as backfill, once', () => {
  const store = new Store(':memory:');
  const pending = [view({ id: sf(1), visibleTo: ['lantern'] }), view({ id: sf(2), channelId: PRIV, visibleTo: ['lantern'] })];
  const hub = new Hub({ config: testConfig(), store });
  hub.setPolicy(policyOf([], () => pending));
  assert.equal(hub.saveCarryover(), 2);
  pending.pop();
  assert.equal(hub.saveCarryover(), 1, 'replaced, not appended');

  const seen: MsgView[] = [];
  const hub2 = new Hub({ config: testConfig(), store });
  hub2.setPolicy(policyOf(seen));
  assert.equal(hub2.replayCarryover(), 1);
  assert.equal(seen[0].id, sf(1)); assert.equal(seen[0].backfill, true); assert.deepEqual(seen[0].visibleTo, ['lantern']);
  assert.equal(hub2.replayCarryover(), 0, 'table cleared');
  hub2.ingest('lantern', view({ id: sf(1) }));
  assert.equal(seen.length, 1, 'replayed ids are known, so a gap-fill duplicate is ignored');
});

test('carryover: private-channel rows follow the private retention', () => {
  const store = new Store(':memory:');
  const old = view({ id: sf(5), channelId: PRIV, ts: Date.now() - 25 * 3600_000 });
  const hub = new Hub({ config: testConfig(), store });
  hub.setPolicy(policyOf([], () => [old, view({ id: sf(6), ts: Date.now() - 25 * 3600_000 })]));
  hub.saveCarryover();
  const seen: MsgView[] = [];
  const hub2 = new Hub({ config: testConfig(), store });
  hub2.setPolicy(policyOf(seen));
  hub2.replayCarryover();
  assert.deepEqual(seen.map(m => m.id), [sf(6)], 'the 25 h old nook message expired; the ordinary one is kept');
});

test('gap-fill: a failed fetch leaves the cursor alone and a retry fills it', async () => {
  const store = new Store(':memory:');
  store.setCursor(CH, sf(5), 1);
  const hub = new Hub({ config: testConfig(), store });
  hub.retryMs = 10 ** 7;
  const seen: MsgView[] = [];
  hub.setPolicy(policyOf(seen));
  const gw = new FakeGateway('lantern');
  gw.history.set(CH, [view({ id: sf(6) }), view({ id: sf(7) })]);
  gw.targets = [{ channelId: CH, guildId: view().guildId, parentId: null, lastMessageId: sf(7) }];
  hub.addGateway(gw);
  gw.failFetch = true;
  await hub.resync('lantern');
  assert.equal(store.allCursors()[CH], sf(5));
  hub.ingest('lantern', view({ id: sf(9) }));                            // live message while the gap is unfilled
  assert.equal(store.allCursors()[CH], sf(5), 'live traffic does not skip over the hole');
  gw.failFetch = false;
  await hub.resync('lantern');
  assert.deepEqual(seen.map(m => m.id), [sf(9), sf(6), sf(7)]);
  assert.equal(store.allCursors()[CH], sf(9));
});

test('gap-fill: a resync requested while one runs is rerun afterwards, not dropped', async () => {
  const store = new Store(':memory:');
  store.setCursor(CH, sf(5), 1);
  const hub = new Hub({ config: testConfig(), store });
  hub.setPolicy(policyOf([]));
  const gw = new FakeGateway('lantern');
  let calls = 0;
  gw.syncTargets = async () => { calls++; await new Promise(r => setTimeout(r, 20)); return []; };
  hub.addGateway(gw);
  const first = hub.resync('lantern');
  await hub.resync('lantern');          // arrives mid-run
  await first;
  await new Promise(r => setTimeout(r, 80));
  assert.equal(calls, 2);
});

test('state pruning: expired holds, watches, presence and warm go; live and open-ended stay', () => {
  const s = emptyState();
  s.holds = { old: { until: 100, since: 1 }, open: { until: null, since: 1 }, live: { until: 900, since: 1 } };
  s.watches = { 'msg:1': 100, 'user:2': 900 };
  s.presence = { a: 50, b: 999 };
  s.warm = { c: 99, d: 5000 };
  assert.equal(pruneState(s, 500), true);
  assert.deepEqual(Object.keys(s.holds).sort(), ['live', 'open']);
  assert.deepEqual(Object.keys(s.watches), ['user:2']);
  assert.deepEqual(Object.keys(s.presence), ['b']);
  assert.deepEqual(Object.keys(s.warm), ['d']);
  assert.equal(pruneState(s, 500), false);
});

test('state pruning happens on saveState and in pruneAllStates', () => {
  const store = new Store(':memory:');
  const hub = new Hub({ config: testConfig(), store, now: () => 1000 });
  const s = hub.state('lantern');
  s.holds.gone = { until: 10, since: 1 };
  hub.saveState('lantern', s);
  assert.deepEqual(store.loadState('lantern').holds, {});
  hub.state('pebble').presence.x = 5;
  hub.pruneAllStates();
  assert.deepEqual(store.loadState('pebble').presence, {});
});
