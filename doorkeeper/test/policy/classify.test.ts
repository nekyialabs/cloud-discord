import { test } from 'node:test';
import assert from 'node:assert/strict';
import { harness, HOUR, ROWAN, OTHER, SEC, T0 } from './harness.ts';

test('a user mention wakes that mind only, as a mention', () => {
  const h = harness();
  h.post({ mentionsUserIds: ['B_WREN'] });
  assert.equal(h.wakesFor('wren').length, 1);
  assert.deepEqual(h.wakesFor('wren')[0].kinds, ['mention']);
  assert.equal(h.wakesFor('ash').length + h.wakesFor('moss').length, 0);
});

test('a role mention counts, and so does any one of several roles the bot holds', () => {
  const h = harness(cfg => { cfg.minds.wren.botRoleIds = { G1: ['R_MANAGED', 'R_GROUP'] }; });
  h.post({ mentionsRoleIds: ['R_GROUP'] });
  assert.deepEqual(h.wakesFor('wren')[0].kinds, ['mention']);
});

test('a role from a different guild does not ring', () => {
  const h = harness(cfg => { cfg.minds.moss.botRoleIds = { G1: ['R_A'], G2: ['R_B'] }; });
  h.post({ guildId: 'G2', mentionsRoleIds: ['R_A'] });
  h.advance(60 * SEC);
  assert.equal(h.wakesFor('moss').length, 0);
});

test('a reply to the bot is a reply', () => {
  const h = harness();
  h.post({ replyToAuthorId: 'B_ASH', replyToMessageId: 'X1' });
  assert.deepEqual(h.wakesFor('ash')[0].kinds, ['reply']);
});

test('@everyone: primary guild only, never from a bot', () => {
  const h = harness();
  h.post({ guildId: 'G2', channelId: 'C9', mentionsEveryone: true });   // moss hears G2 but it is not its primary
  h.post({ authorId: 'B_ASH', authorIsBot: true, mentionsEveryone: true });
  h.advance(60 * SEC);
  assert.equal(h.emitted.length, 0);
  h.post({ mentionsEveryone: true });
  h.advance(60 * SEC);
  assert.deepEqual(h.wakesFor('wren')[0].kinds, ['everyone']);
});

test('a mind does not hear a guild it is not in', () => {
  const h = harness();
  h.post({ guildId: 'G2', channelId: 'C9', mentionsUserIds: ['B_WREN', 'B_MOSS'] });
  assert.equal(h.wakesFor('wren').length, 0);
  assert.equal(h.wakesFor('moss').length, 1);
});

test('presence and warm count only while their time is in the future', () => {
  const h = harness();
  h.state('wren').presence.C1 = T0 + HOUR;
  h.state('ash').warm.C1 = T0 + HOUR;
  h.state('moss').presence.C1 = T0 - 1;   // expired
  h.post({ content: 'just chatting' });
  h.advance(10 * SEC);
  assert.deepEqual(h.wakesFor('wren')[0].kinds, ['presence']);
  assert.deepEqual(h.wakesFor('ash')[0].kinds, ['warm']);
  assert.equal(h.wakesFor('moss').length, 0);
});

test('presence and warm follow a thread to its parent', () => {
  const h = harness();
  h.state('wren').presence.C1 = T0 + HOUR;
  h.post({ channelId: 'T1', channelName: 'a thread', parentId: 'C1', parentName: 'general' });
  h.advance(10 * SEC);
  assert.deepEqual(h.wakesFor('wren')[0].kinds, ['presence']);
});

test('several kinds are all kept, in priority order', () => {
  const h = harness();
  h.state('wren').presence.C1 = T0 + HOUR;
  h.state('wren').warm.C1 = T0 + HOUR;
  h.state('wren').watches['user:' + ROWAN] = T0 + HOUR;
  h.post({ mentionsUserIds: ['B_WREN'], replyToAuthorId: 'B_WREN', mentionsEveryone: true });
  assert.deepEqual(h.wakesFor('wren')[0].kinds, ['mention', 'reply', 'watched', 'everyone', 'presence', 'warm']);
});

test('an excluded channel, or a thread of one, produces nothing', () => {
  const h = harness();
  h.post({ channelId: 'C_RES', mentionsUserIds: ['B_WREN'] });
  h.post({ channelId: 'T_RES', parentId: 'C_RES', mentionsUserIds: ['B_WREN'] });
  h.advance(60 * SEC);
  assert.equal(h.emitted.length, 0);
});

test('a mind never wakes on its own bot', () => {
  const h = harness();
  h.own('wren', { mentionsUserIds: ['B_WREN'] });
  h.advance(60 * SEC);
  assert.equal(h.wakesFor('wren').length, 0);
});

test('a watch: msg matches a reply to that message; channel matches anything there; an expired one does not', () => {
  const h = harness();
  h.state('wren').watches['msg:X1'] = T0 + HOUR;
  h.state('ash').watches['channel:C1'] = T0 + HOUR;
  h.state('moss').watches['user:' + OTHER] = T0 - 1;
  h.post({ authorId: OTHER, replyToMessageId: 'X1' });
  h.advance(10 * SEC);
  assert.deepEqual(h.wakesFor('wren')[0].kinds, ['watched']);
  assert.deepEqual(h.wakesFor('ash')[0].kinds, ['watched']);
  assert.equal(h.wakesFor('moss').length, 0);
});

test('onOwnPost sets warm for warmThreadHours and saves state', () => {
  const h = harness();
  const before = h.saves();
  h.own('wren', { channelId: 'T7' });
  assert.equal(h.state('wren').warm.T7, T0 + 2 * HOUR);
  assert.equal(h.saves(), before + 1);
  h.post({ channelId: 'T7', authorId: ROWAN });
  h.advance(10 * SEC);
  assert.deepEqual(h.wakesFor('wren')[0].kinds, ['warm']);
});
