import { test } from 'node:test';
import assert from 'node:assert/strict';
import { harness, HOUR, MIN, PERSON, SEC, T0 } from './harness.ts';
import type { HouseConfig } from '../../src/types.ts';

const quietCfg = (cfg: HouseConfig) => { cfg.minds.lantern.quiet = { from: '23:30', to: '07:00', tz: 'Europe/London' }; };
const at = (h: number, m = 0, s = 0) => Date.UTC(2026, 10, 25, h, m, s);

test('a mind not in visibleTo is never woken: mention, role, @everyone, watch, presence, warm', () => {
  const h = harness();
  const st = h.state('lantern');
  st.watches['user:' + PERSON] = T0 + HOUR;
  st.presence.CP = T0 + HOUR;
  st.warm.CP = T0 + HOUR;
  h.post({ channelId: 'CP', channelName: 'nook', visibleTo: ['pebble'], mentionsUserIds: ['B_LANTERN', 'B_PEBBLE'], mentionsRoleIds: ['R_LANTERN'], mentionsEveryone: true, content: 'nook secret' });
  h.advance(60 * SEC);
  assert.equal(h.wakesFor('lantern').length, 0);
  assert.equal(h.wakesFor('kettle').length, 0);
  assert.equal(h.wakesFor('pebble').length, 1);
  assert.equal(h.engine.snapshot().lantern.pending, 0);
  assert.deepEqual(h.engine.pendingMessages().map(m => m.id), []);
});

test('a hidden message is not gathered into a hold digest', () => {
  const h = harness();
  h.state('lantern').holds.reading = { until: T0 + 5 * MIN, since: T0 };
  h.state('lantern').watches['user:' + PERSON] = T0 + HOUR;
  h.post({ channelId: 'CP', visibleTo: ['pebble'], content: 'nook secret' });
  h.advance(6 * MIN);
  assert.equal(h.wakesFor('lantern').length, 0);
});

test('context never includes a message the mind could not see, nor another channel', () => {
  const h = harness(undefined, { leakyContext: true });
  h.post({ channelId: 'CP', visibleTo: ['pebble'], authorId: 'B_KETTLE', authorName: 'Kettle', authorIsBot: true, content: 'hidden from lantern' });
  h.post({ channelId: 'C1', visibleTo: ['pebble'], authorId: 'B_KETTLE', authorName: 'Kettle', authorIsBot: true, content: 'same channel, hidden' });
  h.post({ channelId: 'C1', authorId: 'B_KETTLE', authorName: 'Kettle', authorIsBot: true, content: 'visible context' });
  h.post({ mentionsUserIds: ['B_LANTERN'], content: 'question' });
  const t = h.wakesFor('lantern')[0].text;
  assert.match(t, /visible context/);
  assert.doesNotMatch(t, /hidden/);
});

test('a hidden bot post does not count toward a mind guard', () => {
  const h = harness(cfg => { cfg.minds.lantern.guard = { maxBotTurns: 2, windowMin: 10, hourCap: 30, pauseMin: 10 }; });
  for (let i = 0; i < 6; i++) h.post({ visibleTo: ['pebble'], authorId: 'B_KETTLE', authorIsBot: true, content: `x${i}` });
  assert.equal(h.engine.snapshot().lantern.paused.length, 0);
});

test('pendingMessages lists everything held, once each, and nothing emitted', () => {
  const h = harness(cfg => { cfg.minds.lantern.guard = { maxBotTurns: 2, windowMin: 10, hourCap: 30, pauseMin: 10 }; });
  h.botMention('pebble', 'lantern', { content: 'a' });
  h.botMention('pebble', 'lantern', { content: 'b' });
  h.botMention('pebble', 'lantern', { content: 'c' });   // trips: held by guard
  h.state('pebble').holds.reading = { until: null, since: T0 };
  h.botMention('kettle', 'pebble', { content: 'd' });   // gathered for a digest
  const ids = h.engine.pendingMessages().map(m => m.content).sort();
  assert.deepEqual(ids, ['a', 'b', 'c', 'd']);
  h.advance(10 * SEC);
  assert.deepEqual(h.engine.pendingMessages().map(m => m.content).sort(), ['c', 'd']);
});

test('restart: a quiet-held message replayed into a fresh engine is still held, and wakes at the quiet end', () => {
  const a = harness(quietCfg);
  a.advanceTo(at(23, 45));
  a.botMention('pebble', 'lantern', { content: 'held through the night' });
  a.post({ mentionsUserIds: ['B_LANTERN'], content: 'Person mention, emitted now' });   // emitted, so not pending
  const pending = a.engine.pendingMessages();
  assert.deepEqual(pending.map(m => m.content), ['held through the night']);

  const b = harness(quietCfg);
  b.advanceTo(at(23, 50));
  for (const m of pending) b.engine.onMessage({ ...m, backfill: true });
  b.advanceTo(at(23, 59));
  assert.equal(b.wakesFor('lantern').length, 0);
  b.advanceTo(Date.UTC(2026, 10, 26, 6, 59, 0));
  assert.equal(b.wakesFor('lantern').length, 0);
  b.advanceTo(Date.UTC(2026, 10, 26, 7, 0, 5));
  const w = b.wakesFor('lantern');
  assert.equal(w.length, 1);
  assert.equal(w[0].urgency, 'idle');
  assert.match(w[0].text, /held through the night/);
});

test('restart: a backfilled Person mention is never now, and a held digest item goes back into the digest', () => {
  const a = harness();
  a.state('lantern').holds.reading = { until: null, since: T0 };
  a.botMention('pebble', 'lantern', { content: 'digest me' });
  const pending = a.engine.pendingMessages();

  const b = harness();
  b.state('lantern').holds.reading = { until: null, since: T0 };
  for (const m of pending) b.engine.onMessage({ ...m, backfill: true });
  b.post({ authorId: PERSON, backfill: true, mentionsUserIds: ['B_PEBBLE'], content: 'for pebble' });
  b.advance(10 * SEC);
  assert.equal(b.wakesFor('lantern').length, 0, 'still held');
  assert.equal(b.engine.snapshot().lantern.pending, 1);
  assert.equal(b.wakesFor('pebble')[0].urgency, 'idle');
  b.advance(31 * MIN);
  assert.deepEqual(b.wakesFor('lantern')[0].kinds, ['digest']);
});

test('a guard pause that ends inside quiet hours does not emit until the quiet end', () => {
  const h = harness(cfg => {
    quietCfg(cfg);
    cfg.minds.lantern.guard = { maxBotTurns: 3, windowMin: 10, hourCap: 30, pauseMin: 10 };
  });
  h.advanceTo(at(23, 25));
  for (let i = 0; i < 5; i++) h.botMention('pebble', 'lantern', { content: `n${i}` });
  h.advance(10 * SEC);
  assert.equal(h.wakesFor('lantern').length, 1, 'first three woke before quiet began');
  h.advanceTo(at(23, 40));   // pause ended at 23:35, inside quiet hours
  assert.equal(h.engine.snapshot().lantern.paused.length, 0);
  assert.equal(h.wakesFor('lantern').length, 1);
  h.advanceTo(Date.UTC(2026, 10, 26, 7, 0, 5));
  assert.equal(h.wakesFor('lantern').length, 2);
  assert.match(h.wakesFor('lantern')[1].text, /n3/);
});

test('the engine exposes exactly the PolicyEngine methods', () => {
  const h = harness();
  assert.deepEqual(Object.keys(h.engine).sort(), ['onMessage', 'onOwnPost', 'pendingMessages', 'snapshot', 'stateChanged']);
});
