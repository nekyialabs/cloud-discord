// Turning a raw message into a MsgView. The raw shape is deliberately plain (no discord.js classes)
// so it can be built from the gateway adapter and from tests alike.
import type { MsgView, Snowflake } from '../types.js';

export interface RawMessage {
  id: Snowflake;
  guildId: Snowflake;
  channelId: Snowflake;
  channelName: string;
  parentId: Snowflake | null;
  parentName: string | null;
  type: number;                          // 0 default, 19 reply are the only talk types
  content: string;
  author: { id: Snowflake; name: string; bot: boolean };
  mentions: {
    users: Array<{ id: Snowflake; name: string }>;
    roles: Array<{ id: Snowflake; name: string }>;
    channels: Array<{ id: Snowflake; name: string }>;
    everyone: boolean;
  };
  components?: any[];                    // raw component JSON (type numbers as in the API)
  embeds?: Array<{ title?: string | null; description?: string | null }>;
  snapshots?: Array<{ content?: string; components?: any[] }>;   // forwarded messages
  replyToMessageId: Snowflake | null;
  replyToAuthorId: Snowflake | null;
  attachments: number;
  createdTimestamp: number;
  edited: boolean;
}

export const TALK_TYPES = new Set([0, 19]);

/** Text carried by v2 components (ported from src/discord.ts componentText). */
export function componentText(components: any[] | undefined): string {
  const parts: string[] = [];
  const walk = (list: any[] | undefined) => {
    for (const c of list ?? []) {
      switch (c.type) {
        case 10: if (c.content) parts.push(c.content); break;
        case 9: walk(c.components); walk(c.accessory ? [c.accessory] : []); break;
        case 17: case 1: walk(c.components); break;
        case 11: parts.push('[thumbnail]'); break;
        case 12: parts.push(`[gallery: ${c.items?.length ?? 0} image(s)]`); break;
        case 13: parts.push(`[file: ${c.file?.url ?? ''}]`); break;
        case 2: if (c.label) parts.push(c.url ? `[link: ${c.label} ${c.url}]` : `[button: ${c.label}]`); break;
      }
    }
  };
  walk(components);
  return parts.join('\n');
}

/** <@id>, <@!id>, <@&id>, <#id> -> @Name, @Role, #channel. Unknown IDs are left as-is (or named from `fallback`). */
export function resolveMentions(text: string, m: RawMessage['mentions'], fallback: Record<Snowflake, string> = {}): string {
  const users = new Map(m.users.map(u => [u.id, u.name]));
  const roles = new Map(m.roles.map(r => [r.id, r.name]));
  const chans = new Map(m.channels.map(c => [c.id, c.name]));
  return text
    .replace(/<@!?(\d+)>/g, (tag, id) => { const n = users.get(id) ?? fallback[id]; return n ? `@${n}` : tag; })
    .replace(/<@&(\d+)>/g, (tag, id) => { const n = roles.get(id); return n ? `@${n}` : tag; })
    .replace(/<#(\d+)>/g, (tag, id) => { const n = chans.get(id); return n ? `#${n}` : tag; });
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + '…' : s);

export function buildMsgView(raw: RawMessage, names: Record<Snowflake, string> = {}): MsgView {
  const parts: string[] = [];
  const base = resolveMentions(raw.content ?? '', raw.mentions, names);
  if (base) parts.push(base);
  const comp = componentText(raw.components);
  if (comp) parts.push(resolveMentions(comp, raw.mentions, names));
  for (const e of raw.embeds ?? []) {
    const t = [e.title, e.description].filter(Boolean).join(': ');
    if (t) parts.push(`[embed] ${clip(resolveMentions(t, raw.mentions, names), 500)}`);
  }
  for (const s of raw.snapshots ?? []) {
    const t = [s.content, componentText(s.components)].filter(Boolean).join('\n');
    parts.push(`[forwarded] ${clip(resolveMentions(t || '[no text]', raw.mentions, names), 500)}`);
  }
  return {
    id: raw.id,
    guildId: raw.guildId,
    channelId: raw.channelId,
    channelName: raw.channelName,
    parentId: raw.parentId,
    parentName: raw.parentName,
    authorId: raw.author.id,
    authorName: raw.author.name,
    authorIsBot: raw.author.bot,
    content: parts.join('\n'),
    mentionsUserIds: raw.mentions.users.map(u => u.id),
    mentionsRoleIds: raw.mentions.roles.map(r => r.id),
    mentionsEveryone: raw.mentions.everyone,
    replyToMessageId: raw.replyToMessageId,
    replyToAuthorId: raw.replyToAuthorId,
    attachments: raw.attachments,
    ts: raw.createdTimestamp,
    edited: raw.edited,
    visibleTo: [],
    backfill: false,
  };
}

/** Compare two snowflakes numerically. */
export function snowflakeCmp(a: Snowflake, b: Snowflake): number {
  if (a.length !== b.length) return a.length < b.length ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}
