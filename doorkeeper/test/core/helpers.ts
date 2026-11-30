import { parseConfig, type DoorkeeperConfig } from '../../src/core/config.js';
import { sha256hex } from '../../src/core/server.js';
import type { GatewayHandlers, GatewayStatus, MindGateway, SyncTarget } from '../../src/core/gateway.js';
import type { MsgView, Snowflake } from '../../src/types.js';

export const GUILD = '1000000000000000040';
export const CH = '1000000000000000041';
export const PRIV = '1000000000000000090';
export const LANTERN_BOT = '1000000000000000020';
export const PERSON = '1000000000000000010';
export const LANTERN_KEY = 'lantern-test-key';
export const PEBBLE_KEY = 'pebble-test-key';

export function testConfig(over: Record<string, any> = {}): DoorkeeperConfig {
  return parseConfig({
    listen: ['127.0.0.1'],
    port: 8780,
    dbPath: ':memory:',
    house: {
      houseMembers: { [PERSON]: 'Person', [LANTERN_BOT]: 'Lantern', '1000000000000000060': 'Pebble' },
      humans: [PERSON],
      excludeChannels: ['1000000000000000050'],
      guardOverrides: { [PRIV]: { maxBotTurns: null } },
      privateChannels: { [PRIV]: { retentionHours: 24 } },
    },
    minds: {
      lantern: { tokenFile: '/nope/lantern', doorKeySha256: sha256hex(LANTERN_KEY), guilds: [GUILD] },
      pebble: { tokenFile: '/nope/pebble', doorKeySha256: sha256hex(PEBBLE_KEY), guilds: [GUILD], midTurn: false },
    },
    ...over,
  });
}

let n = 0;
/** Snowflake-shaped, increasing. */
export const sf = (i: number) => String(1600000000000000000n + BigInt(i));

export function view(over: Partial<MsgView> = {}): MsgView {
  const id = over.id ?? sf(++n);
  return {
    id, guildId: GUILD, channelId: CH, channelName: 'general', parentId: null, parentName: null,
    authorId: PERSON, authorName: 'Person', authorIsBot: false, content: 'hello',
    mentionsUserIds: [], mentionsRoleIds: [], mentionsEveryone: false,
    replyToMessageId: null, replyToAuthorId: null, attachments: 0,
    ts: Date.now(), edited: false, visibleTo: [], backfill: false, ...over,
  };
}

export class FakeGateway implements MindGateway {
  handlers!: GatewayHandlers;
  targets: SyncTarget[] = [];
  history = new Map<Snowflake, MsgView[]>();
  fetchCalls: Array<{ channelId: string; after: string; limit: number }> = [];
  state: GatewayStatus['state'] = 'ready';
  /** channels this bot can see; null = all */
  sees: Set<string> | null = null;
  failFetch = false;
  canSee(channelId: string) { return this.sees === null || this.sees.has(channelId); }
  constructor(readonly mind: string) {}
  async start(h: GatewayHandlers) { this.handlers = h; }
  async stop() {}
  status(): GatewayStatus { return { state: this.state, ping: 12, since: Date.now() }; }
  async syncTargets() { return this.targets; }
  async fetchAfter(channelId: string, after: string, limit: number) {
    this.fetchCalls.push({ channelId, after, limit });
    if (this.failFetch) throw new Error('boom');
    const all = (this.history.get(channelId) ?? []).filter(v => BigInt(v.id) > BigInt(after));
    // Discord returns newest-first; give it to the hub shuffled that way
    return all.slice(0, limit).reverse();
  }
  async fetchRecent(channelId: string, limit: number) {
    return (this.history.get(channelId) ?? []).slice(-limit).reverse();
  }
}
