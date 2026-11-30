import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMsgView, componentText, type RawMessage } from '../../src/core/msgview.js';

const raw = (over: Partial<RawMessage> = {}): RawMessage => ({
  id: '1', guildId: 'g', channelId: 'c', channelName: 'general', parentId: null, parentName: null, type: 0,
  content: '', author: { id: 'a', name: 'Person', bot: false },
  mentions: { users: [], roles: [], channels: [], everyone: false },
  replyToMessageId: null, replyToAuthorId: null, attachments: 0, createdTimestamp: 1000, edited: false, ...over,
});

test('mentions become names; ids stay in the id lists', () => {
  const v = buildMsgView(raw({
    content: 'hi <@10> and <@!11>, ping <@&20> in <#30>, also <@99>',
    mentions: { users: [{ id: '10', name: 'Lantern' }, { id: '11', name: 'Pebble' }], roles: [{ id: '20', name: 'house' }], channels: [{ id: '30', name: 'nook' }], everyone: false },
  }), { '99': 'Kettle' });
  assert.equal(v.content, 'hi @Lantern and @Pebble, ping @house in #nook, also @Kettle');
  assert.deepEqual(v.mentionsUserIds, ['10', '11']);
  assert.deepEqual(v.mentionsRoleIds, ['20']);
});

test('unknown ids are left alone', () => {
  assert.equal(buildMsgView(raw({ content: 'x <@5> y' })).content, 'x <@5> y');
});

test('component text is appended, with mentions resolved', () => {
  const comps = [{ type: 17, components: [
    { type: 10, content: 'Report for <@10>' },
    { type: 9, components: [{ type: 10, content: 'section text' }], accessory: { type: 2, label: 'Open', url: 'https://x.test' } },
    { type: 1, components: [{ type: 2, label: 'Go' }] },
    { type: 12, items: [1, 2] },
  ] }];
  assert.equal(componentText(comps),
    'Report for <@10>\nsection text\n[link: Open https://x.test]\n[button: Go]\n[gallery: 2 image(s)]');
  const v = buildMsgView(raw({ content: 'top', components: comps, mentions: { users: [{ id: '10', name: 'Lantern' }], roles: [], channels: [], everyone: false } }));
  assert.ok(v.content.startsWith('top\nReport for @Lantern\n'));
});

test('fields carry through: reply, thread, edited, attachments, everyone', () => {
  const v = buildMsgView(raw({
    channelId: 't', channelName: 'thread', parentId: 'p', parentName: 'workshop', attachments: 2, edited: true,
    replyToMessageId: '5', replyToAuthorId: '6', author: { id: 'b', name: 'Bot', bot: true },
    mentions: { users: [], roles: [], channels: [], everyone: true }, createdTimestamp: 42,
  }));
  assert.equal(v.parentId, 'p'); assert.equal(v.attachments, 2); assert.equal(v.edited, true);
  assert.equal(v.replyToAuthorId, '6'); assert.equal(v.authorIsBot, true); assert.equal(v.mentionsEveryone, true);
  assert.equal(v.ts, 42); assert.equal(v.backfill, false);
});

test('embeds and forwards show up as text', () => {
  const v = buildMsgView(raw({ embeds: [{ title: 'T', description: 'D' }], snapshots: [{ content: 'orig' }] }));
  assert.equal(v.content, '[embed] T: D\n[forwarded] orig');
});
