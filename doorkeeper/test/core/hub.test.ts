import test from 'node:test';
import assert from 'node:assert/strict';
import { Hub } from '../../src/core/hub.js';
import { Store } from '../../src/core/store.js';
import type { MsgView, PolicyEngine } from '../../src/types.js';
import { CH, FakeGateway, LANTERN_BOT, PRIV, sf, testConfig, view } from './helpers.js';

function setup() {
  const store = new Store(':memory:');
  const hub = new Hub({ config: testConfig(), store });
  const seen: MsgView[] = [];
  const own: Array<[string, string]> = [];
  const policy: PolicyEngine = {
    onMessage: m => { seen.push(m); },
    onOwnPost: (mind, m) => { own.push([mind, m.id]); },
    stateChanged() {},
    pendingMessages: () => [],
    snapshot: () => ({}),
  };
  hub.setPolicy(policy);
  return { store, hub, seen, own };
}

test('dedupe: a message seen by every bot reaches policy once', () => {
  const { hub, seen } = setup();
  const m = view({ id: sf(1) });
  hub.ingest('lantern', m); hub.ingest('pebble', { ...m }); hub.ingest('kettle', { ...m });
  assert.equal(seen.length, 1);
  hub.ingest('lantern', view({ id: sf(2) }));
  assert.equal(seen.length, 2);
});

test('dedupe survives through a fake gateway per mind', async () => {
  const { hub, seen } = setup();
  const a = new FakeGateway('lantern'), b = new FakeGateway('pebble');
  hub.addGateway(a); hub.addGateway(b);
  await hub.start();
  const m = view({ id: sf(10) });
  a.handlers.onMessage('lantern', m); b.handlers.onMessage('pebble', m);
  assert.equal(seen.length, 1);
});

test('own posts also reach onOwnPost, once; guild and excluded filters apply', () => {
  const { hub, seen, own } = setup();
  const m = view({ id: sf(1), authorId: LANTERN_BOT, authorIsBot: true });
  hub.ingest('lantern', m); hub.ingest('pebble', m);
  assert.deepEqual(own, [['lantern', sf(1)]]);
  hub.ingest('lantern', view({ guildId: '1000000000000000031' }));       // a guild no mind hears
  hub.ingest('lantern', view({ channelId: '1000000000000000050' }));     // an excluded channel
  hub.ingest('lantern', view({ channelId: '1', parentId: '1000000000000000050' }));   // its thread
  assert.equal(seen.length, 1);
});

test('edits pass once, only when content changed, only when recent', () => {
  const { hub, seen } = setup();
  const m = view({ id: sf(1), content: 'one' });
  hub.ingest('lantern', m);
  hub.ingest('lantern', { ...m, edited: true });                          // same text (embed unfurl): ignored
  hub.ingest('lantern', { ...m, edited: true, content: 'two' });
  hub.ingest('pebble', { ...m, edited: true, content: 'two' });          // second bot, same edit: ignored
  hub.ingest('lantern', { ...m, edited: true, content: 'old', ts: Date.now() - 11 * 60_000 });
  assert.deepEqual(seen.map(s => [s.content, s.edited]), [['one', false], ['two', true]]);
  assert.equal(hub.recent(CH, 5).length, 1, 'an edit replaces its message in the ring');
  assert.equal(hub.recent(CH, 5)[0].content, 'two');
});

test('ring keeps 50, oldest first, and recent(limit) takes the tail', () => {
  const { hub } = setup();
  for (let i = 1; i <= 60; i++) hub.ingest('lantern', view({ id: sf(i) }));
  const r = hub.recent(CH, 100);
  assert.equal(r.length, 50);
  assert.equal(r[0].id, sf(11));
  assert.deepEqual(hub.recent(CH, 3).map(m => m.id), [sf(58), sf(59), sf(60)]);
});

test('cold channel: last 10 fetched lazily once, merged under live messages', async () => {
  const { hub } = setup();
  const gw = new FakeGateway('lantern');
  gw.history.set(CH, Array.from({ length: 30 }, (_, i) => view({ id: sf(i + 1), channelId: CH })));
  hub.addGateway(gw);
  hub.ingest('lantern', view({ id: sf(31) }));
  await new Promise(r => setTimeout(r, 20));
  const r = hub.recent(CH, 50);
  assert.equal(r.length, 11);
  assert.deepEqual(r.map(m => m.id), [...Array.from({ length: 10 }, (_, i) => sf(i + 21)), sf(31)]);
  hub.recent(CH, 5);
  await new Promise(r => setTimeout(r, 10));
  assert.equal(hub.recent(CH, 50).length, 11, 'no second fetch');
});

test('gap-fill: feeds oldest first as backfill, pages up to 3, advances the cursor', async () => {
  const { hub, store, seen } = setup();
  const gw = new FakeGateway('lantern');
  const all = Array.from({ length: 350 }, (_, i) => view({ id: sf(i + 100) }));
  gw.history.set(CH, all);
  hub.addGateway(gw);
  store.setCursor(CH, sf(99), 1);
  const hub2 = new Hub({ config: testConfig(), store });   // restart: loads the cursor
  const seen2: MsgView[] = [];
  hub2.setPolicy({ onMessage: m => { seen2.push(m); }, onOwnPost() {}, stateChanged() {}, pendingMessages: () => [], snapshot: () => ({}) });
  hub2.addGateway(gw);
  gw.targets = [{ channelId: CH, guildId: all[0].guildId, parentId: null, lastMessageId: sf(449) }];
  await hub2.start();
  const out = await hub2.resync('lantern');
  assert.equal(out.messages, 300, 'three pages of 100');
  assert.equal(gw.fetchCalls.length, 3);
  assert.deepEqual(gw.fetchCalls.map(c => c.after), [sf(99), sf(199), sf(299)]);
  assert.ok(seen2.every(m => m.backfill));
  assert.deepEqual(seen2.map(m => m.id), all.slice(0, 300).map(m => m.id), 'strictly oldest first');
  assert.equal(store.allCursors()[CH], sf(399));
  assert.equal(seen.length, 0);
});

test('gap-fill: first sight of a channel starts from now, never replays', async () => {
  const { hub, store, seen } = setup();
  const gw = new FakeGateway('lantern');
  gw.history.set(CH, [view({ id: sf(1) }), view({ id: sf(2) })]);
  gw.targets = [{ channelId: CH, guildId: view().guildId, parentId: null, lastMessageId: sf(2) }];
  hub.addGateway(gw);
  const out = await hub.resync('lantern');
  assert.equal(out.messages, 0);
  assert.equal(gw.fetchCalls.length, 0);
  assert.equal(store.allCursors()[CH], sf(2));
  assert.equal(seen.length, 0);
});

test('gap-fill: a channel that has not moved is not fetched; live message dedupes backfill', async () => {
  const { store, seen } = setup();
  store.setCursor(CH, sf(5), 1);
  store.setCursor('1000000000000000042', sf(7), 1);
  const hub = new Hub({ config: testConfig(), store });
  hub.setPolicy({ onMessage: m => { seen.push(m); }, onOwnPost() {}, stateChanged() {}, pendingMessages: () => [], snapshot: () => ({}) });
  const gw = new FakeGateway('lantern');
  gw.history.set(CH, [view({ id: sf(6) }), view({ id: sf(7) })]);
  gw.targets = [
    { channelId: CH, guildId: view().guildId, parentId: null, lastMessageId: sf(7) },
    { channelId: '1000000000000000042', guildId: view().guildId, parentId: null, lastMessageId: sf(7) },
  ];
  hub.addGateway(gw);
  hub.ingest('lantern', view({ id: sf(7) }));        // arrived live before the fill finished
  await hub.resync('lantern');
  assert.equal(gw.fetchCalls.length, 1);
  assert.deepEqual(seen.map(m => [m.id, m.backfill]), [[sf(7), false], [sf(6), true]]);
});

test('emitWake: private channel wakes get private_until, others do not; waiters are notified', async () => {
  const { hub, store } = setup();
  let notified = false;
  const p = hub.waiters.wait('lantern', 1000).then(v => { notified = v; });
  const w = { mind: 'lantern', urgency: 'now' as const, guildId: 'g', kinds: ['mention' as const], messageIds: ['1'], text: 'x', createdAt: 1_000_000 };
  hub.emitWake({ ...w, channelId: PRIV });
  hub.emitWake({ ...w, channelId: CH });
  hub.emitWake({ ...w, channelId: '' });                       // a digest spanning channels
  hub.emitWake({ ...w, mind: 'nobody', channelId: CH });
  await p;
  assert.equal(notified, true);
  assert.equal(store.wakesAfter('lantern', 0, 10, 1_000_000 + 23 * 3600_000).length, 3);
  assert.equal(store.wakesAfter('lantern', 0, 10, 1_000_000 + 25 * 3600_000).length, 2, 'nook wake gone after 24h');
});
