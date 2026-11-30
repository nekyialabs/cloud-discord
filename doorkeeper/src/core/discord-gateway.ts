// The real gateway: one discord.js Client per mind. Everything Discord-specific lives here;
// the hub only sees MsgViews. Never reacts, never types, never posts: it only listens.
import { ChannelType, Client, Events, GatewayIntentBits, Partials, PermissionFlagsBits } from 'discord.js';
import type { Snowflake, MsgView } from '../types.js';
import type { GatewayHandlers, GatewayStatus, MindGateway, SyncTarget } from './gateway.js';
import { buildMsgView, TALK_TYPES, type RawMessage } from './msgview.js';

const EDIT_MAX_AGE_MS = 10 * 60_000;
// Close codes after which discord.js will not reconnect by itself (auth failed, bad intents, ...).
const FATAL_CLOSE = new Set([4004, 4010, 4011, 4012, 4013, 4014]);

export class DiscordGateway implements MindGateway {
  private client!: Client;
  private st: GatewayStatus = { state: 'starting', ping: null, since: Date.now() };
  private handlers!: GatewayHandlers;
  private firstReady = true;
  private rebuilding = false;
  private stopped = false;
  private watchdog: NodeJS.Timeout | null = null;
  /** Backoff for login retries and rebuilds: 5 s doubling to 5 min, reset on a successful ready. */
  private backoffMs = 5000;

  constructor(
    readonly mind: string,
    private token: string,
    private guildIds: Snowflake[],
    private names: Record<Snowflake, string>,
    private log: (line: string) => void,
  ) {}

  status(): GatewayStatus {
    const ping = this.client?.ws.ping ?? -1;
    return { ...this.st, ping: this.st.state === 'ready' && ping >= 0 ? ping : null };
  }
  private set(state: GatewayStatus['state']) { if (this.st.state !== state) this.st = { state, ping: null, since: Date.now() }; }

  async start(h: GatewayHandlers): Promise<void> {
    this.handlers = h;
    void this.connect();
    // If we sit un-ready for 10 minutes, discord.js has probably given up: start over with a fresh client.
    this.watchdog = setInterval(() => {
      if (!this.stopped && !this.rebuilding && this.st.state !== 'ready' && Date.now() - this.st.since > 10 * 60_000) {
        void this.rebuild('not ready for 10 minutes');
      }
    }, 60_000);
    this.watchdog.unref?.();
  }

  /** Build a client and log in, retrying with backoff until it works (or we are stopped). */
  private async connect(): Promise<void> {
    while (!this.stopped) {
      this.firstReady = true;
      this.client = this.build();
      this.set('starting');
      try {
        await this.client.login(this.token);
        this.rebuilding = false;
        return;
      } catch (e: any) {
        this.set('error');
        this.log(`gateway ${this.mind}: login failed (${e?.code ?? e?.message ?? 'unknown'}); retrying in ${this.backoffMs / 1000}s`);
        try { await this.client.destroy(); } catch { /* already dead */ }
        await new Promise(r => setTimeout(r, this.backoffMs));
        this.backoffMs = Math.min(this.backoffMs * 2, 300_000);
      }
    }
  }

  /** Throw the client away and connect again after the backoff (discord.js gave up, or the token was invalidated). */
  private async rebuild(why: string): Promise<void> {
    if (this.rebuilding || this.stopped) return;
    this.rebuilding = true;
    this.set('error');
    this.log(`gateway ${this.mind}: rebuilding client (${why}) in ${this.backoffMs / 1000}s`);
    try { await this.client.destroy(); } catch { /* ignore */ }
    await new Promise(r => setTimeout(r, this.backoffMs));
    this.backoffMs = Math.min(this.backoffMs * 2, 300_000);
    await this.connect();
  }

  private build(): Client {
    const h = this.handlers;
    const c = new Client({
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.GuildMembers],
      partials: [Partials.Channel, Partials.Message, Partials.ThreadMember],
    });
    const current = () => this.client === c;   // events from a client we've already replaced are ignored

    c.once(Events.ClientReady, async () => {
      if (!current()) return;
      this.set('ready');
      this.backoffMs = 5000;
      const botUserId = c.user!.id;
      const botRoleIds: Record<Snowflake, Snowflake[]> = {};
      for (const gid of this.guildIds) {
        const guild = c.guilds.cache.get(gid);
        if (!guild) { this.log(`gateway ${this.mind}: not in guild ${gid}`); continue; }
        try {
          const me = await guild.members.fetchMe();
          botRoleIds[gid] = [...me.roles.cache.keys()].filter(id => id !== gid);   // drop @everyone (its id is the guild id)
        } catch (e: any) { botRoleIds[gid] = []; this.log(`gateway ${this.mind}: cannot fetch own member in ${gid}: ${e?.message ?? e}`); }
      }
      h.onReady(this.mind, { botUserId, botRoleIds });
    });

    // Every identify fires shardReady; the first is the initial login, later ones are NOT clean resumes.
    c.on(Events.ShardReady, () => {
      if (!current()) return;
      if (this.firstReady) { this.firstReady = false; return; }
      this.set('ready');
      this.log(`gateway ${this.mind}: new session`);
      setTimeout(() => h.onResync(this.mind), 5000);   // let GUILD_CREATE refill the caches first
    });
    c.on(Events.ShardResume, () => { if (current()) { this.set('ready'); this.log(`gateway ${this.mind}: resumed`); } });
    c.on(Events.ShardDisconnect, (ev: any) => {
      if (!current()) return;
      this.set('disconnected');
      this.log(`gateway ${this.mind}: disconnected code=${ev?.code ?? '?'}`);
      if (FATAL_CLOSE.has(ev?.code)) void this.rebuild(`fatal close ${ev.code}`);
    });
    c.on(Events.ShardReconnecting, () => { if (current()) this.set('disconnected'); });
    c.on(Events.Invalidated, () => { if (current()) void this.rebuild('session invalidated'); });
    c.on(Events.ShardError, e => { if (current()) this.log(`gateway ${this.mind}: shard error ${e?.message ?? e}`); });
    c.on(Events.Error, e => { if (current()) this.log(`gateway ${this.mind}: client error ${e?.message ?? e}`); });

    c.on(Events.GuildMemberUpdate, (_old, now) => {
      if (!current() || now.id !== c.user?.id || !this.guildIds.includes(now.guild.id)) return;
      h.onRoles(this.mind, now.guild.id, [...now.roles.cache.keys()].filter(id => id !== now.guild.id));
    });

    c.on(Events.MessageCreate, msg => {
      if (!current()) return;
      try {
        if (!msg.guildId || !TALK_TYPES.has(msg.type as number)) return;
        h.onMessage(this.mind, this.view(msg, false));
      } catch (e: any) { this.log(`gateway ${this.mind}: create handler: ${e?.message ?? e}`); }
    });

    c.on(Events.MessageUpdate, async (_old, upd) => {
      if (!current()) return;
      try {
        let msg: any = upd;
        if (msg.partial) msg = await msg.fetch();
        if (!msg.guildId || !TALK_TYPES.has(msg.type as number) || !msg.editedTimestamp) return;
        if (Date.now() - msg.createdTimestamp > EDIT_MAX_AGE_MS) return;
        if (_old && !_old.partial && _old.content === msg.content) return;   // embed unfurl etc., not a text edit
        h.onMessage(this.mind, this.view(msg, true));
      } catch (e: any) { this.log(`gateway ${this.mind}: update handler: ${e?.message ?? e}`); }
    });
    return c;
  }

  async stop() {
    this.stopped = true;
    if (this.watchdog) clearInterval(this.watchdog);
    this.set('disconnected');
    await this.client?.destroy();
  }

  canSee(channelId: Snowflake): boolean {
    const ch: any = this.client?.channels.cache.get(channelId);
    const me = ch?.guild?.members?.me;
    if (!ch || !me) return false;
    const perms = ch.permissionsFor(me);   // for a thread: the parent's permissions
    if (!perms?.has(PermissionFlagsBits.ViewChannel)) return false;
    if (ch.type === ChannelType.PrivateThread) return !!ch.members?.cache?.has(me.id) || perms.has(PermissionFlagsBits.ManageThreads);
    return true;
  }

  /** Flatten a discord.js Message (or fetched message) into a MsgView. */
  private view(msg: any, edited: boolean): MsgView {
    const ch = msg.channel;
    const isThread = typeof ch?.isThread === 'function' && ch.isThread();
    const members = msg.mentions?.members;
    const userName = (u: any) => members?.get(u.id)?.displayName ?? u.globalName ?? u.username;
    let comps: any[] = [];
    try { comps = (msg.components ?? []).map((x: any) => (typeof x.toJSON === 'function' ? x.toJSON() : x)); } catch { /* ignore */ }
    const raw: RawMessage = {
      id: msg.id,
      guildId: msg.guildId,
      channelId: msg.channelId,
      channelName: ch?.name ?? '',
      parentId: isThread ? (ch.parentId ?? null) : null,
      parentName: isThread ? (ch.parent?.name ?? null) : null,
      type: msg.type,
      content: msg.content ?? '',
      author: { id: msg.author.id, name: msg.author.globalName || msg.author.username, bot: !!msg.author.bot },
      mentions: {
        users: [...(msg.mentions?.users?.values() ?? [])].map((u: any) => ({ id: u.id, name: userName(u) })),
        roles: [...(msg.mentions?.roles?.values() ?? [])].map((r: any) => ({ id: r.id, name: r.name })),
        channels: [...(msg.mentions?.channels?.values() ?? [])].map((x: any) => ({ id: x.id, name: x.name })),
        everyone: !!msg.mentions?.everyone,
      },
      components: comps,
      embeds: (msg.embeds ?? []).map((e: any) => ({ title: e.title, description: e.description })),
      snapshots: [...(msg.messageSnapshots?.values?.() ?? [])].map((s: any) => ({ content: s.content, components: [] })),
      replyToMessageId: msg.reference?.messageId ?? null,
      replyToAuthorId: msg.mentions?.repliedUser?.id ?? null,
      attachments: msg.attachments?.size ?? 0,
      createdTimestamp: msg.createdTimestamp,
      edited,
    };
    return buildMsgView(raw, this.names);
  }

  async syncTargets(): Promise<SyncTarget[]> {
    const out: SyncTarget[] = [];
    for (const gid of this.guildIds) {
      const guild = this.client.guilds.cache.get(gid);
      if (!guild) continue;
      for (const ch of guild.channels.cache.values()) {
        if ((ch.type === ChannelType.GuildText || ch.type === ChannelType.GuildAnnouncement) && ch.viewable) {
          out.push({ channelId: ch.id, guildId: gid, parentId: null, lastMessageId: ch.lastMessageId ?? null });
        }
      }
      try {
        const active = await guild.channels.fetchActiveThreads();
        for (const t of active.threads.values()) {
          out.push({ channelId: t.id, guildId: gid, parentId: t.parentId ?? null, lastMessageId: t.lastMessageId ?? null });
        }
      } catch (e: any) { this.log(`gateway ${this.mind}: active threads in ${gid}: ${e?.message ?? e}`); }
    }
    return out;
  }

  private async messagesOf(channelId: Snowflake): Promise<any> {
    const ch: any = await this.client.channels.fetch(channelId);
    if (!ch || !ch.messages) throw new Error('not a text channel');
    return ch.messages;
  }

  async fetchAfter(channelId: Snowflake, after: Snowflake, limit: number): Promise<MsgView[]> {
    const mgr = await this.messagesOf(channelId);
    const got = await mgr.fetch({ after, limit });
    return [...got.values()].filter((m: any) => TALK_TYPES.has(m.type)).map((m: any) => this.view(m, false));
  }

  async fetchRecent(channelId: Snowflake, limit: number): Promise<MsgView[]> {
    const mgr = await this.messagesOf(channelId);
    const got = await mgr.fetch({ limit });
    return [...got.values()].filter((m: any) => TALK_TYPES.has(m.type)).map((m: any) => this.view(m, false));
  }
}
