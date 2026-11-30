import { test } from 'node:test';
import assert from 'node:assert/strict';
import { harness, HOUR, MIN, PERSON, OTHER, SEC, T0 } from './harness.ts';
import { isQuiet } from '../../src/policy/urgency.ts';

const quietCfg = (cfg: ReturnType<typeof import('./harness.ts').baseConfig>) => {
  cfg.minds.lantern.quiet = { from: '23:30', to: '07:00', tz: 'Europe/London' };
};
const at = (h: number, m = 0) => Date.UTC(2026, 10, 25, h, m);

test('now: a person mentioning the mind, live, is delivered at once', () => {
  const h = harness();
  h.post({ mentionsUserIds: ['B_LANTERN'] });
  assert.equal(h.wakesFor('lantern')[0].urgency, 'now');
});

test('a bot mention is idle, not now', () => {
  const h = harness();
  h.botMention('pebble', 'lantern');
  h.advance(10 * SEC);
  assert.equal(h.wakesFor('lantern')[0].urgency, 'idle');
});

test('midTurn false: a person mentioning the mind is still only idle', () => {
  const h = harness(cfg => { cfg.minds.lantern.midTurn = false; });
  h.post({ mentionsUserIds: ['B_LANTERN'] });
  assert.equal(h.wakesFor('lantern').length, 0);
  h.advance(5 * SEC);
  assert.equal(h.wakesFor('lantern')[0].urgency, 'idle');
});

test('isQuiet handles a window across midnight', () => {
  const q = { from: '23:30', to: '07:00', tz: 'Europe/London' };
  assert.equal(isQuiet(q, at(23, 29)), false);
  assert.equal(isQuiet(q, at(23, 30)), true);
  assert.equal(isQuiet(q, Date.UTC(2026, 10, 26, 2, 0)), true);
  assert.equal(isQuiet(q, Date.UTC(2026, 10, 26, 6, 59)), true);
  assert.equal(isQuiet(q, Date.UTC(2026, 10, 26, 7, 0)), false);
  assert.equal(isQuiet(q, at(12, 0)), false);
  assert.equal(isQuiet(null, at(2, 0)), false);
});

test('isQuiet reads the clock in its own timezone', () => {
  // 22:45 UTC in June is 23:45 in London (BST): quiet. Same instant in winter is not.
  const q = { from: '23:30', to: '07:00', tz: 'Europe/London' };
  assert.equal(isQuiet(q, Date.UTC(2026, 5, 25, 22, 45)), true);
  assert.equal(isQuiet(q, Date.UTC(2026, 10, 25, 22, 45)), false);
});

test('quiet hours: a person still gets through as now; everything else waits and comes out at the end, per channel', () => {
  const h = harness(quietCfg);
  h.advanceTo(at(23, 45));
  h.botMention('pebble', 'lantern', { content: 'late bot in general' });
  h.botMention('pebble', 'lantern', { channelId: 'C2', channelName: 'workshop', content: 'late bot in workshop' });
  h.post({ content: 'someone up late', authorId: OTHER, authorName: 'Second Person' });   // plain, no mention
  h.advance(30 * SEC);
  assert.equal(h.wakesFor('lantern').length, 0);
  h.post({ mentionsUserIds: ['B_LANTERN'], content: 'Lantern, you up?' });
  assert.equal(h.wakesFor('lantern').length, 1);
  assert.equal(h.wakesFor('lantern')[0].urgency, 'now');
  assert.doesNotMatch(h.wakesFor('lantern')[0].text.split('For you:')[1], /late bot/);

  h.advanceTo(at(23, 59) + 59 * SEC);
  h.advanceTo(Date.UTC(2026, 10, 26, 6, 59, 59));
  assert.equal(h.wakesFor('lantern').length, 1, 'still quiet at 06:59');
  h.advanceTo(Date.UTC(2026, 10, 26, 7, 0, 1));
  const out = h.wakesFor('lantern').slice(1);
  assert.equal(out.length, 2, 'one wake per channel');
  assert.deepEqual(out.map(w => w.channelId).sort(), ['C1', 'C2']);
  assert.ok(out.every(w => w.urgency === 'idle'));
  assert.match(out.find(w => w.channelId === 'C1')!.text, /arrived during quiet hours|arrived during quiet hours/);
});

test('quiet hours: a person who is not VIP while a hold is on is gathered, not woken', () => {
  const h = harness(quietCfg);
  h.state('lantern').holds.reading = { until: null, since: T0 };
  h.advanceTo(at(23, 45));
  h.post({ authorId: OTHER, mentionsUserIds: ['B_LANTERN'] });
  assert.equal(h.wakesFor('lantern').length, 0);
});

test('a hold: only a VIP person gets through as now; others are gathered', () => {
  const h = harness();
  h.state('lantern').holds['with-person'] = { until: null, since: T0 };
  h.post({ authorId: OTHER, authorName: 'Second Person', mentionsUserIds: ['B_LANTERN'], content: 'psst' });
  h.botMention('pebble', 'lantern', { content: 'a bot nudge' });
  h.advance(10 * SEC);
  assert.equal(h.wakesFor('lantern').length, 0);
  h.post({ authorId: PERSON, mentionsUserIds: ['B_LANTERN'], content: 'Lantern?' });
  assert.equal(h.wakesFor('lantern').length, 1);
  assert.equal(h.wakesFor('lantern')[0].urgency, 'now');
  assert.deepEqual(h.wakesFor('lantern')[0].kinds, ['mention']);
  assert.equal(h.engine.snapshot().lantern.pending, 2);
});

test('an expired hold holds nothing', () => {
  const h = harness();
  h.state('lantern').holds.old = { until: T0 - 1, since: T0 - HOUR };
  h.post({ authorId: OTHER, mentionsUserIds: ['B_LANTERN'] });
  assert.equal(h.wakesFor('lantern')[0].urgency, 'now');
});

test('a watched item passes a hold, as an ordinary idle wake', () => {
  const h = harness();
  h.state('lantern').holds.reading = { until: null, since: T0 };
  h.state('lantern').watches['channel:C2'] = T0 + 5 * HOUR;
  h.botMention('pebble', 'lantern', { channelId: 'C2', channelName: 'workshop', content: 'the build finished' });
  h.botMention('pebble', 'lantern', { channelId: 'C1', content: 'unrelated nudge' });
  h.advance(10 * SEC);
  const w = h.wakesFor('lantern');
  assert.equal(w.length, 1);
  assert.equal(w[0].channelId, 'C2');
  assert.ok(w[0].kinds.includes('watched'));
  assert.equal(w[0].urgency, 'idle');
});

test('digest cadence: one per digestEveryMin at most, measured from the first gathered message', () => {
  const h = harness();
  h.state('lantern').holds.reading = { until: null, since: T0 };
  h.botMention('pebble', 'lantern', { content: 'g1' });
  h.advance(10 * MIN);
  h.botMention('kettle', 'lantern', { content: 'g2' });
  h.advance(19 * MIN + 59 * SEC);
  assert.equal(h.wakesFor('lantern').length, 0);
  h.advance(2 * SEC);   // 30 min after the first
  const first = h.wakesFor('lantern');
  assert.equal(first.length, 1);
  assert.deepEqual(first[0].kinds, ['digest']);
  assert.equal(first[0].channelId, 'C1');
  assert.equal(first[0].urgency, 'idle');
  assert.match(first[0].text, /g1/);
  assert.match(first[0].text, /g2/);

  h.advance(5 * MIN);
  h.botMention('pebble', 'lantern', { content: 'g3' });
  h.advance(24 * MIN);   // 29 min after the first digest
  assert.equal(h.wakesFor('lantern').length, 1);
  h.advance(2 * MIN);
  assert.equal(h.wakesFor('lantern').length, 2);
  assert.match(h.wakesFor('lantern')[1].text, /g3/);
  assert.doesNotMatch(h.wakesFor('lantern')[1].text, /g1/);
});

test('digest on release: it comes out when the last hold expires, grouped by channel', () => {
  const h = harness();
  h.state('lantern').holds.reading = { until: T0 + 10 * MIN, since: T0 };
  h.botMention('pebble', 'lantern', { content: 'in general' });
  h.botMention('pebble', 'lantern', { channelId: 'C2', channelName: 'workshop', content: 'in workshop' });
  h.advance(9 * MIN);
  assert.equal(h.wakesFor('lantern').length, 0);
  h.advance(2 * MIN);
  const w = h.wakesFor('lantern');
  assert.equal(w.length, 1);
  assert.equal(w[0].channelId, '', 'spans channels');
  assert.deepEqual(w[0].kinds, ['digest']);
  assert.match(w[0].text, /hold has lifted/);
  assert.match(w[0].text, /#general \(1\):/);
  assert.match(w[0].text, /#workshop \(1\):/);
});

test('digest on release: a hold lifted early is noticed by stateChanged, or by the next message', () => {
  const h = harness();
  h.state('lantern').holds.reading = { until: null, since: T0 };
  h.botMention('pebble', 'lantern', { content: 'waiting' });
  h.advance(MIN);
  delete h.state('lantern').holds.reading;
  h.engine.stateChanged('lantern');
  assert.equal(h.wakesFor('lantern').length, 1);
  assert.deepEqual(h.wakesFor('lantern')[0].kinds, ['digest']);

  const h2 = harness();
  h2.state('lantern').holds.reading = { until: null, since: T0 };
  h2.botMention('pebble', 'lantern', { content: 'waiting' });
  delete h2.state('lantern').holds.reading;
  h2.post({ content: 'anything' });
  assert.equal(h2.wakesFor('lantern').length, 1);
});

test('two holds: the digest waits for the last one', () => {
  const h = harness();
  h.state('lantern').holds.a = { until: T0 + 5 * MIN, since: T0 };
  h.state('lantern').holds.b = { until: T0 + 20 * MIN, since: T0 };
  h.botMention('pebble', 'lantern', { content: 'g' });
  h.advance(10 * MIN);
  assert.equal(h.wakesFor('lantern').length, 0);
  h.advance(11 * MIN);
  assert.equal(h.wakesFor('lantern').length, 1);
});

test('digest: false: no periodic digest while that hold is on, one when it lifts', () => {
  const h = harness();
  h.state('lantern').holds.overnight = { until: T0 + 120 * MIN, since: T0, digest: false };
  h.botMention('pebble', 'lantern', { content: 'd1' });
  h.advance(45 * MIN);
  h.botMention('kettle', 'lantern', { content: 'd2' });
  h.advance(70 * MIN);   // 115 min in: three digest intervals passed, none sent
  assert.equal(h.wakesFor('lantern').length, 0);
  h.advance(6 * MIN);    // the hold expired
  const w = h.wakesFor('lantern');
  assert.equal(w.length, 1);
  assert.deepEqual(w[0].kinds, ['digest']);
  assert.match(w[0].text, /d1/);
  assert.match(w[0].text, /d2/);
});

test('digest: false, open-ended: lifted early, the digest comes at stateChanged', () => {
  const h = harness();
  h.state('lantern').holds.hush = { until: null, since: T0, digest: false };
  h.botMention('pebble', 'lantern', { content: 'shh' });
  h.advance(90 * MIN);
  assert.equal(h.wakesFor('lantern').length, 0);
  delete h.state('lantern').holds.hush;
  h.engine.stateChanged('lantern');
  assert.equal(h.wakesFor('lantern').length, 1);
  assert.match(h.wakesFor('lantern')[0].text, /shh/);
});

test('digest: false next to an ordinary hold: periodic digests resume once the no-digest hold ends', () => {
  const h = harness();
  h.state('lantern').holds.overnight = { until: T0 + 40 * MIN, since: T0, digest: false };
  h.state('lantern').holds.reading = { until: null, since: T0 };
  h.botMention('pebble', 'lantern', { content: 'g' });
  h.advance(35 * MIN);
  assert.equal(h.wakesFor('lantern').length, 0, 'overnight hold still on');
  h.advance(6 * MIN);    // overnight hold expired; reading still holds, and 30 min have passed since the first
  assert.equal(h.wakesFor('lantern').length, 1);
  assert.deepEqual(h.wakesFor('lantern')[0].kinds, ['digest']);
});

test('digest: false does not stop Person: a VIP direct mention still gets through', () => {
  const h = harness();
  h.state('lantern').holds.overnight = { until: null, since: T0, digest: false };
  h.post({ authorId: PERSON, mentionsUserIds: ['B_LANTERN'], content: 'come here' });
  h.advance(5 * SEC);
  assert.equal(h.wakesFor('lantern').length, 1);
  assert.notDeepEqual(h.wakesFor('lantern')[0].kinds, ['digest']);
});
