// Classify: does this message concern this mind, and why. Pure: state and clock come in as arguments.

import type { HouseConfig, MindRules, MindState, MsgView, WakeKind } from '../types.ts';

/** Priority order: when several kinds apply, they are kept in this order. 'digest' is never classified, only emitted. */
export const KIND_ORDER: WakeKind[] = ['mention', 'reply', 'watched', 'everyone', 'presence', 'warm', 'digest'];

export type SkipReason = 'hidden' | 'guild' | 'excluded' | 'own';

/** Reasons a mind never looks at a message at all. 'own' goes to onOwnPost's warm logic instead. */
export function skipReason(cfg: HouseConfig, rules: MindRules, m: MsgView): SkipReason | null {
  // A mind whose bot cannot see the channel is never woken, watched for, warmed or digested by it.
  if (!m.visibleTo.includes(rules.name)) return 'hidden';
  if (!rules.guilds.includes(m.guildId)) return 'guild';
  if (cfg.excludeChannels.includes(m.channelId) || (m.parentId !== null && cfg.excludeChannels.includes(m.parentId))) return 'excluded';
  if (m.authorId === rules.botUserId) return 'own';
  return null;
}

/** The bot's user is mentioned, or any role it holds in this guild (a tagged role that includes the bot must ring). */
export function isMention(rules: MindRules, m: MsgView): boolean {
  if (rules.botUserId && m.mentionsUserIds.includes(rules.botUserId)) return true;
  const roles = rules.botRoleIds[m.guildId] ?? [];
  return roles.some(r => m.mentionsRoleIds.includes(r));
}
export function isReply(rules: MindRules, m: MsgView): boolean {
  return rules.botUserId !== '' && m.replyToAuthorId === rules.botUserId;
}
/** A direct address: a mention (user or role) or a reply to the bot. */
export function isDirect(rules: MindRules, m: MsgView): boolean {
  return isMention(rules, m) || isReply(rules, m);
}

/** True while a channel (or its parent) has an unexpired entry in the map. */
export function liveIn(map: Record<string, number>, m: MsgView, now: number): boolean {
  return (map[m.channelId] ?? 0) > now || (m.parentId !== null && (map[m.parentId] ?? 0) > now);
}

/** "Waiting for this": msg:<id> matches a reply to it, user:<id> any message from them, channel:<id> any message there. */
export function isWatched(state: MindState, m: MsgView, now: number): boolean {
  const live = (key: string) => (state.watches[key] ?? 0) > now;
  if (m.replyToMessageId !== null && live(`msg:${m.replyToMessageId}`)) return true;
  if (live(`user:${m.authorId}`)) return true;
  return live(`channel:${m.channelId}`) || (m.parentId !== null && live(`channel:${m.parentId}`));
}

/** The kinds that apply, in priority order. Empty means: no reason to wake (or skipped). */
export function classify(cfg: HouseConfig, rules: MindRules, state: MindState, m: MsgView, now: number): WakeKind[] {
  if (skipReason(cfg, rules, m)) return [];
  const has = new Set<WakeKind>();
  if (isMention(rules, m)) has.add('mention');
  if (isReply(rules, m)) has.add('reply');
  if (isWatched(state, m, now)) has.add('watched');
  if (m.mentionsEveryone && !m.authorIsBot && m.guildId === rules.guilds[0]) has.add('everyone');
  if (liveIn(state.presence, m, now)) has.add('presence');
  if (liveIn(state.warm, m, now)) has.add('warm');
  return KIND_ORDER.filter(k => has.has(k));
}
