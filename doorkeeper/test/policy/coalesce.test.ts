import { test } from 'node:test';
import assert from 'node:assert/strict';
import { harness, PERSON, SEC, T0 } from './harness.ts';

const free = (cfg: ReturnType<typeof import('./harness.ts').baseConfig>) => { cfg.guardOverrides.C1 = { maxBotTurns: null }; };

test('a burst becomes one wake, coalesceMs after the last message', () => {
  const h = harness(free);
  for (let i = 0; i < 5; i++) { h.botMention('pebble', 'lantern', { content: `burst ${i}` }); h.advance(SEC); }
  assert.equal(h.wakesFor('lantern').length, 0);
  h.advance(3 * SEC);
  const w = h.wakesFor('lantern');
  assert.equal(w.length, 1);
  assert.equal(w[0].messageIds.length, 5);
  assert.equal(w[0].createdAt, T0 + 4 * SEC + 4 * SEC);
});

test('maxWaitMs caps the wait while messages keep arriving', () => {
  const h = harness(free);
  for (let i = 0; i < 8; i++) { h.botMention('pebble', 'lantern', { content: `steady ${i}` }); h.advance(3 * SEC); }
  const w = h.wakesFor('lantern');
  assert.equal(w[0].createdAt, T0 + 15 * SEC);
  assert.equal(w[0].messageIds.length, 5);   // posted at 0, 3, 6, 9, 12
});

test('a now message flushes the pending wake at once, carrying the idle ones', () => {
  const h = harness(free);
  h.botMention('pebble', 'lantern', { content: 'idle one' });
  h.advance(2 * SEC);
  h.post({ authorId: PERSON, mentionsUserIds: ['B_LANTERN'], content: 'Lantern!' });
  const w = h.wakesFor('lantern');
  assert.equal(w.length, 1);
  assert.equal(w[0].urgency, 'now');
  assert.equal(w[0].messageIds.length, 2);
  assert.equal(w[0].createdAt, T0 + 2 * SEC);
  h.advance(60 * SEC);
  assert.equal(h.wakesFor('lantern').length, 1, 'the timer was cancelled');
});

test('backfill is never now, and a channel gap-fill becomes one idle wake', () => {
  const h = harness(free);
  for (let i = 0; i < 3; i++) h.post({ authorId: PERSON, mentionsUserIds: ['B_LANTERN'], backfill: true, content: `missed ${i}` });
  assert.equal(h.wakesFor('lantern').length, 0);
  h.advance(5 * SEC);
  const w = h.wakesFor('lantern');
  assert.equal(w.length, 1);
  assert.equal(w[0].urgency, 'idle');
  assert.equal(w[0].messageIds.length, 3);
});

test('different channels coalesce separately', () => {
  const h = harness(cfg => { free(cfg); cfg.guardOverrides.C2 = { maxBotTurns: null }; });
  h.botMention('pebble', 'lantern', { content: 'a' });
  h.botMention('pebble', 'lantern', { channelId: 'C2', channelName: 'workshop', content: 'b' });
  h.advance(5 * SEC);
  assert.equal(h.wakesFor('lantern').length, 2);
});

test('@everyone stagger: a later mind renders after the earlier one has answered, and sees the answer', () => {
  const h = harness();
  h.post({ content: 'Big announcement for everyone', mentionsEveryone: true });
  h.advance(10 * SEC);
  assert.equal(h.wakesFor('lantern').length, 1, 'lantern has no delay beyond coalescing');
  assert.equal(h.wakesFor('pebble').length, 0);
  h.own('lantern', { content: 'Lantern here, congratulations!', replyToMessageId: 'M1', replyToAuthorId: PERSON });
  h.advance(15 * SEC);   // t = 25s: pebble's 20s delay has passed
  const s = h.wakesFor('pebble');
  assert.equal(s.length, 1);
  assert.equal(s[0].createdAt, T0 + 20 * SEC);
  assert.match(s[0].text, /Lantern \(bot\): Lantern here, congratulations!/);
  assert.equal(h.wakesFor('kettle').length, 0);
  h.advance(20 * SEC);   // t = 45s
  assert.equal(h.wakesFor('kettle').length, 1);
  assert.match(h.wakesFor('kettle')[0].text, /Lantern here, congratulations!/);
  assert.equal(h.wakesFor('lantern').length, 1, 'lantern is not woken by its own reply');
});
