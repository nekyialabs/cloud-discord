import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../../src/core/store.js';
import type { Wake } from '../../src/types.js';

const wake = (mind: string, at: number, text = 't'): Wake => ({
  mind, urgency: 'now', guildId: 'g', channelId: 'c', kinds: ['mention'], messageIds: ['1'], text, createdAt: at,
});

test('wakes: ordered per mind, after filter, head survives deletes', () => {
  const s = new Store(':memory:');
  const a = s.addWake(wake('wren', 1000), null);
  s.addWake(wake('ash', 1001), null);
  const c = s.addWake(wake('wren', 1002), null);
  assert.deepEqual(s.wakesAfter('wren', 0, 10, 2000).map(w => w.seq), [a, c]);
  assert.deepEqual(s.wakesAfter('wren', a, 10, 2000).map(w => w.seq), [c]);
  assert.equal(s.wakesAfter('wren', 0, 10, 2000)[0].text, 't');
  s.sweep(10 ** 12, 10 ** 15);                        // nothing old enough
  assert.equal(s.head(), c);
  s.clearBefore('wren', 5000);
  assert.equal(s.wakesAfter('wren', 0, 10, 2000).length, 0);
  assert.equal(s.head(), 3);
});

test('private wakes expire and are swept; old wakes are swept after the max age', () => {
  const s = new Store(':memory:');
  const now = 10_000_000;
  s.addWake(wake('wren', now), now + 1000);          // private, expires at now+1000
  s.addWake(wake('wren', now), null);
  assert.equal(s.wakesAfter('wren', 0, 10, now + 500).length, 2);
  assert.equal(s.wakesAfter('wren', 0, 10, now + 1500).length, 1, 'expired private wake is invisible before the sweep');
  assert.equal(s.queueDepth('wren', now + 1500), 1);
  assert.equal(s.sweep(now + 1500), 1);
  s.addWake(wake('wren', now - 8 * 24 * 3600_000), null);
  assert.equal(s.sweep(now + 1500), 1, 'older than 7 days');
});

test('clearBefore only drops undelivered wakes', () => {
  const s = new Store(':memory:');
  const a = s.addWake(wake('wren', 100), null);
  s.addWake(wake('wren', 200), null);
  s.addWake(wake('wren', 900), null);
  s.ack('wren', a, 1);
  assert.equal(s.clearBefore('wren', 500), 1);       // seq 2 only; seq 1 was delivered, seq 3 is newer
  assert.equal(s.wakesAfter('wren', 0, 10, 1000).length, 2);
});

test('acks only move forward; cursors only move forward; state round-trips', () => {
  const s = new Store(':memory:');
  s.ack('wren', 5, 1); s.ack('wren', 3, 2);
  assert.equal(s.getAck('wren')!.through, 5);
  s.setCursor('c', '999', 1); s.setCursor('c', '1000', 2); s.setCursor('c', '998', 3);
  assert.equal(s.allCursors()['c'], '1000');         // numeric, not lexical
  s.saveState('wren', { holds: { focus: { until: null, since: 1 } }, watches: {}, presence: {}, warm: {} });
  assert.equal(s.loadState('wren').holds.focus.since, 1);
  assert.deepEqual(s.loadState('nobody').holds, {});
});
