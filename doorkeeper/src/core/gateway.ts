// What the hub needs from a Discord connection. The real one (discord-gateway.ts) wraps discord.js;
// tests inject a fake.
import type { MsgView, Snowflake } from '../types.js';

export interface SyncTarget {
  channelId: Snowflake;
  guildId: Snowflake;
  parentId: Snowflake | null;
  lastMessageId: Snowflake | null;
}

export interface GatewayHandlers {
  /** Logged in and in its guilds. Roles = every role the bot's member holds, per guild. */
  onReady(mind: string, info: { botUserId: Snowflake; botRoleIds: Record<Snowflake, Snowflake[]> }): void;
  /** The bot's own roles changed (GUILD_MEMBER_UPDATE for itself). */
  onRoles(mind: string, guildId: Snowflake, roleIds: Snowflake[]): void;
  onMessage(mind: string, view: MsgView): void;
  /** A new session was established (not a clean resume): REST gap-fill needed. */
  onResync(mind: string): void;
}

export interface GatewayStatus {
  state: 'starting' | 'ready' | 'disconnected' | 'error';
  ping: number | null;
  since: number;
}

export interface MindGateway {
  readonly mind: string;
  start(h: GatewayHandlers): Promise<void>;
  stop(): Promise<void>;
  status(): GatewayStatus;
  syncTargets(): Promise<SyncTarget[]>;
  /** Messages after `after`, any order; at most `limit`. */
  fetchAfter(channelId: Snowflake, after: Snowflake, limit: number): Promise<MsgView[]>;
  fetchRecent(channelId: Snowflake, limit: number): Promise<MsgView[]>;
  /** Can this bot view the channel (for a thread: parent's permissions plus the thread's)? Sync, from cache. */
  canSee(channelId: Snowflake): boolean;
}
