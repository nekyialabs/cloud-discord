import { test } from 'node:test';
import assert from 'node:assert/strict';
import { harness, HOUR, MIN, SEC, T0 } from './harness.ts';

// maxBotTurns 3 in 10 minutes, so the tests stay short. A trip happens when the 3rd turn arrives.
const small = (cfg: ReturnType<typeof import('./harness.ts').baseConfig>) => {
  cfg.minds.lantern.guard = { maxBotTurns: 3, windowMin: 10, hourCap: 30, pauseMin: 10 };
};

test('window rate: the turn past maxBotTurns is held and the channel pauses', () => {
  const h = harness(small);
  h.botMention('pebble', 'lantern', { content: 'one' });
  h.advance(5 * SEC);
  h.botMention('pebble', 'lantern', { content: 'two' });
  h.advance(5 * SEC);
  h.botMention('pebble', 'lantern', { content: 'three' });
  h.advance(5 * SEC);
  assert.equal(h.wakesFor('lantern').length, 3);
  h.botMention('pebble', 'lantern', { content: 'four' });
  h.botMention('kettle', 'lantern', { content: 'five' });
  h.advance(30 * SEC);
  assert.equal(h.wakesFor('lantern').length, 3, 'nothing more while paused');
  const snap = h.engine.snapshot().lantern.paused;
  assert.deepEqual(snap, [{ channelId: 'C1', held: 2, until: T0 + 15 * SEC + 10 * MIN }]);
});

test('turns spread over more than the window do not trip it', () => {
  const h = harness(small);
  for (let i = 0; i < 6; i++) { h.botMention('pebble', 'lantern', { content: `slow ${i}` }); h.advance(6 * MIN); }
  assert.equal(h.engine.snapshot().lantern.paused.length, 0);
  assert.equal(h.wakesFor('lantern').length, 6);
});

test('hour cap trips even when each window is quiet', () => {
  const h = harness(cfg => { cfg.minds.lantern.guard = { maxBotTurns: 100, windowMin: 10, hourCap: 5, pauseMin: 10 }; });
  for (let i = 0; i < 5; i++) { h.botMention('pebble', 'lantern', { content: `hourly ${i}` }); h.advance(9 * MIN); }
  assert.equal(h.engine.snapshot().lantern.paused.length, 0);
  h.botMention('pebble', 'lantern', { content: 'hourly 6' });
  assert.equal(h.engine.snapshot().lantern.paused.length, 1);
});

test('a person lifts the pause, and one wake says how many were held', () => {
  const h = harness(small);
  for (let i = 0; i < 5; i++) { h.botMention("pebble", "lantern", { content: `bot ${i}` }); h.advance(5 * SEC); }
  const before = h.wakesFor('lantern').length;
  assert.equal(before, 3);
  h.post({ content: 'morning all' });   // Person, mentions nobody
  assert.equal(h.engine.snapshot().lantern.paused.length, 0);
  h.advance(5 * SEC);
  const wakes = h.wakesFor('lantern');
  assert.equal(wakes.length, before + 1);
  assert.match(wakes[before].text, /2 bot messages were held while this channel was paused \(no person since 12:00\)/);
  assert.match(wakes[before].text, /Recent in #general:/);
});

test('cool-off lifts the pause by itself, and held messages come back as one wake', () => {
  const h = harness(small);
  for (let i = 0; i < 5; i++) h.botMention('pebble', 'lantern', { content: `bot ${i}` });
  h.advance(9 * MIN);
  assert.equal(h.wakesFor('lantern').length, 1);
  h.advance(2 * MIN);   // pause (10 min) ends; then the usual quiet period
  const wakes = h.wakesFor('lantern');
  assert.equal(wakes.length, 2);
  assert.match(wakes[1].text, /2 bot messages were held/);
  assert.equal(h.engine.snapshot().lantern.paused.length, 0);
});

test('turns during a pause are not counted, so the window can clear', () => {
  const h = harness(small);
  for (let i = 0; i < 4; i++) h.botMention('pebble', 'lantern', { content: `a ${i}` });
  for (let i = 0; i < 20; i++) { h.advance(20 * SEC); h.botMention('pebble', 'lantern', { content: `held ${i}` }); }
  h.advance(10 * MIN);
  // The pause ended at 10 min; the next turn is the first of a new count and passes.
  const n = h.wakesFor('lantern').length;
  h.botMention('pebble', 'lantern', { content: 'fresh' });
  h.advance(10 * SEC);
  assert.equal(h.wakesFor('lantern').length, n + 1);
});

test('a null override means no guard in that channel', () => {
  const h = harness(cfg => { small(cfg); cfg.guardOverrides.C1 = { maxBotTurns: null }; });
  for (let i = 0; i < 20; i++) { h.botMention('pebble', 'lantern', { content: `free ${i}` }); h.advance(10 * SEC); }
  assert.equal(h.engine.snapshot().lantern.paused.length, 0);
  assert.equal(h.wakesFor('lantern').length, 20);
});

test('a numeric override replaces maxBotTurns in that channel', () => {
  const h = harness(cfg => { small(cfg); cfg.guardOverrides.C1 = { maxBotTurns: 2 }; });
  h.botMention('pebble', 'lantern', { content: 'one' });
  h.botMention('pebble', 'lantern', { content: 'two' });
  h.botMention('pebble', 'lantern', { content: 'three' });
  assert.equal(h.engine.snapshot().lantern.paused.length, 1);
});

test('a trip in a presence room with no override ends presence, saves, and the next wake says so', () => {
  const h = harness(small);
  h.state('lantern').presence.C1 = T0 + 3 * HOUR;
  const saves = h.saves();
  for (let i = 0; i < 4; i++) h.botMention('pebble', 'lantern', { content: `p ${i}` });
  assert.equal(h.state('lantern').presence.C1, undefined);
  assert.ok(h.saves() > saves);
  h.post({ content: 'hello' });
  h.advance(5 * SEC);
  const last = h.wakesFor('lantern').at(-1)!;
  assert.match(last.text, /Your presence in this channel has ended/);
});

test('with an override, a trip leaves presence alone', () => {
  const h = harness(cfg => { small(cfg); cfg.guardOverrides.C1 = { maxBotTurns: 3 }; });
  h.state('lantern').presence.C1 = T0 + 3 * HOUR;
  for (let i = 0; i < 4; i++) h.botMention('pebble', 'lantern', { content: `p ${i}` });
  assert.equal(h.engine.snapshot().lantern.paused.length, 1);
  assert.equal(h.state('lantern').presence.C1, T0 + 3 * HOUR);
});

test('a watched bot message passes a paused channel and is not counted as held', () => {
  const h = harness(small);
  for (let i = 0; i < 4; i++) h.botMention('pebble', 'lantern', { content: `x ${i}` });
  h.state('lantern').watches['msg:W1'] = T0 + HOUR;
  h.post({ authorId: 'B_KETTLE', authorName: 'Kettle', authorIsBot: true, replyToMessageId: 'W1', content: 'the answer you wanted' });
  h.advance(5 * SEC);
  const w = h.wakesFor('lantern').at(-1)!;
  assert.ok(w.kinds.includes('watched'));
  assert.match(w.text, /the answer you wanted/);
  assert.equal(h.engine.snapshot().lantern.paused[0].held, 1);   // only the tripping turn
});

test('people are never guarded', () => {
  const h = harness(small);
  for (let i = 0; i < 10; i++) { h.post({ mentionsUserIds: ['B_LANTERN'], content: `hi ${i}` }); h.advance(SEC); }
  assert.equal(h.wakesFor('lantern').length, 10);
  assert.equal(h.engine.snapshot().lantern.paused.length, 0);
});

test('onOwnPost and onMessage together count a post once', () => {
  const h = harness(small);
  h.own('pebble', { content: 'a' });
  h.own('pebble', { content: 'b' });
  assert.equal(h.engine.snapshot().lantern.paused.length, 0);   // 3 turns, not 6
  h.own('pebble', { content: 'c' });
  assert.equal(h.engine.snapshot().lantern.paused.length, 0);
  h.own('pebble', { content: 'd' });
  assert.equal(h.engine.snapshot().lantern.paused.length, 1);
});

test('echo: the same bot repeating its text is dropped, logged without the text; other bots and people are not', () => {
  const h = harness();
  h.botMention('pebble', 'lantern', { content: 'Hello there, friend!' });
  h.botMention('pebble', 'lantern', { content: 'hello there   friend' });   // same once normalised
  h.botMention('kettle', 'lantern', { content: 'Hello there, friend!' });  // another bot: not an echo
  h.advance(10 * SEC);
  const w = h.wakesFor('lantern');
  assert.equal(w.length, 1);
  assert.equal(w[0].messageIds.length, 2);
  assert.ok(h.logs.some(l => l.includes('echo dropped')));
  assert.ok(!h.logs.some(l => /hello/i.test(l)));
});

test('echo only looks at the last 3 of that bot', () => {
  const h = harness(cfg => { cfg.guardOverrides.C1 = { maxBotTurns: null }; });
  for (const t of ['alpha', 'bravo', 'charlie', 'delta']) h.botMention('pebble', 'lantern', { content: t });
  h.botMention('pebble', 'lantern', { content: 'alpha' });   // alpha is no longer in the last 3
  h.advance(10 * SEC);
  assert.equal(h.wakesFor('lantern')[0].messageIds.length, 5);
});

test('echo still applies in a channel with no guard', () => {
  const h = harness(cfg => { cfg.guardOverrides.C1 = { maxBotTurns: null }; });
  h.botMention('pebble', 'lantern', { content: 'same' });
  h.botMention('pebble', 'lantern', { content: 'same' });
  h.advance(10 * SEC);
  assert.equal(h.wakesFor('lantern')[0].messageIds.length, 1);
});
