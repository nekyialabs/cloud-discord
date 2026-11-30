// The hub: everything between the gateways and the policy. Dedupes messages across bots, keeps the
// context ring and the per-channel cursors, runs gap-fill, stores the wakes policy emits and wakes
// the long-polls waiting for them.
import type { ContextSource, MindRules, MindState, MsgView, PolicyEngine, Snowflake, Wake } from '../types.js';
import type { DoorkeeperConfig } from './config.js';
import type { GatewayHandlers, MindGateway } from './gateway.js';
import { snowflakeCmp } from './msgview.js';
import { Store } from './store.js';

const RING_SIZE = 50;
const COLD_FETCH = 10;
const EDIT_MAX_AGE_MS = 10 * 60_000;
const LRU_SIZE = 5000;
const GAP_PAGES = 3;

/** Remove expired entries in place; true if anything was removed. */
export function pruneState(s: MindState, now: number): boolean {
  let n = 0;
  for (const [k, h] of Object.entries(s.holds)) if (h.until !== null && h.until <= now) { delete s.holds[k]; n++; }
  for (const bag of [s.watches, s.presence, s.warm]) for (const [k, until] of Object.entries(bag)) if (until <= now) { delete bag[k]; n++; }
  return n > 0;
}

export class Lru {
  private set = new Set<string>();
  constructor(private cap: number) {}
  /** true if already present; otherwise adds it and returns false. */
  seen(key: string): boolean {
    if (this.set.has(key)) return true;
    this.set.add(key);
    if (this.set.size > this.cap) this.set.delete(this.set.values().next().value as string);
    return false;
  }
}

export class Waiters {
  private byMind = new Map<string, Set<() => void>>();
  /** Resolves true when notified, false on timeout or abort. */
  wait(mind: string, ms: number, aborted?: { onAbort(fn: () => void): void }): Promise<boolean> {
    return new Promise(resolve => {
      let set = this.byMind.get(mind);
      if (!set) this.byMind.set(mind, (set = new Set()));
      let done = false;
      const finish = (v: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        set!.delete(fn);
        resolve(v);
      };
      const fn = () => finish(true);
      const timer = setTimeout(() => finish(false), ms);
      set.add(fn);
      aborted?.onAbort(() => finish(false));
    });
  }
  notify(mind: string) {
    const set = this.byMind.get(mind);
    if (set) for (const fn of [...set]) fn();
  }
  count(mind: string) { return this.byMind.get(mind)?.size ?? 0; }
}

export interface HubOptions {
  config: DoorkeeperConfig;
  store: Store;
  now?: () => number;
  log?: (line: string) => void;
}

export class Hub implements ContextSource {
  readonly waiters = new Waiters();
  readonly rules: Record<string, MindRules> = {};
  /** Minds with no token: kept for door auth, invisible to policy. */
  readonly skipped = new Set<string>();
  private gateways = new Map<string, MindGateway>();
  private states = new Map<string, MindState>();
  private policy: PolicyEngine | null = null;
  private seen = new Lru(LRU_SIZE);
  private contentCache = new Map<string, string>();
  private ring = new Map<Snowflake, MsgView[]>();
  private coldFetched = new Set<Snowflake>();
  private parentOf = new Map<Snowflake, Snowflake>();
  private cursors: Record<Snowflake, Snowflake>;
  private pendingGap = new Set<Snowflake>();
  private deferredCursor = new Map<Snowflake, Snowflake>();
  private guilds = new Set<Snowflake>();
  readonly now: () => number;
  readonly log: (line: string) => void;
  private ready = new Set<string>();

  constructor(private o: HubOptions) {
    this.now = o.now ?? Date.now;
    this.log = o.log ?? (() => {});
    for (const [name, m] of Object.entries(o.config.minds)) {
      this.rules[name] = m.rules;
      for (const g of m.rules.guilds) this.guilds.add(g);
      this.states.set(name, o.store.loadState(name));
    }
    this.cursors = o.store.allCursors();
    this.markAllPending();   // live messages must not advance a cursor until gap-fill has looked at the channel
    // Until READY says otherwise, trust houseMembers for a bot's own ID (name matches the mind's).
    for (const [id, name] of Object.entries(o.config.house.houseMembers)) {
      const r = this.rules[name.toLowerCase()];
      if (r && !r.botUserId && !o.config.house.humans.includes(id)) r.botUserId = id;
    }
  }

  setPolicy(p: PolicyEngine) { this.policy = p; }
  mindNames() { return Object.keys(this.rules); }

  // ---- state (shared with policy; door endpoints mutate it in place then save)
  state(mind: string): MindState {
    let s = this.states.get(mind);
    if (!s) this.states.set(mind, (s = this.o.store.loadState(mind)));
    return s;
  }
  saveState(mind: string, s: MindState) {
    pruneState(s, this.now());
    this.states.set(mind, s);
    this.o.store.saveState(mind, s);
  }

  /** Drop expired holds, watches, presence and warm entries everywhere (10-min sweep). */
  pruneAllStates() {
    for (const [mind, s] of this.states) if (pruneState(s, this.now())) this.o.store.saveState(mind, s);
  }

  // ---- private rooms
  private privateHours(channelId: Snowflake): number | null {
    const pc = this.o.config.house.privateChannels;
    const direct = pc[channelId];
    if (direct) return direct.retentionHours;
    const parent = this.parentOf.get(channelId);
    return parent && pc[parent] ? pc[parent].retentionHours : null;
  }
  isPrivate(channelId: Snowflake): boolean { return this.privateHours(channelId) !== null; }

  private excluded(v: { channelId: Snowflake; parentId: Snowflake | null }): boolean {
    const ex = this.o.config.house.excludeChannels;
    return ex.includes(v.channelId) || (v.parentId !== null && ex.includes(v.parentId));
  }

  // ---- wakes out of policy
  emitWake = (wake: Wake) => {
    if (!this.rules[wake.mind]) { this.log(`wake dropped: unknown mind ${wake.mind}`); return; }
    const created = wake.createdAt || this.now();
    const hours = wake.channelId ? this.privateHours(wake.channelId) : null;
    const privateUntil = hours !== null ? created + hours * 3600_000 : null;
    const seq = this.o.store.addWake({ ...wake, createdAt: created }, privateUntil);
    this.waiters.notify(wake.mind);
    this.log(`wake seq=${seq} mind=${wake.mind} urgency=${wake.urgency} channel=${wake.channelId || '-'} kinds=${wake.kinds.join(',')} msgs=${wake.messageIds.length}${privateUntil ? ' private' : ''}`);
  };

  // ---- gateways
  addGateway(g: MindGateway) { this.gateways.set(g.mind, g); }
  gatewayList() { return [...this.gateways.values()]; }

  async start() {
    this.markAllPending();
    const handlers: GatewayHandlers = {
      onReady: (mind, info) => this.onReady(mind, info),
      onRoles: (mind, guildId, roleIds) => { this.rules[mind].botRoleIds[guildId] = roleIds; this.log(`roles mind=${mind} guild=${guildId} count=${roleIds.length}`); },
      onMessage: (mind, v) => this.ingest(mind, v),
      onResync: mind => { void this.resync(mind); },
    };
    await Promise.all([...this.gateways.values()].map(g =>
      g.start(handlers).catch(e => this.log(`gateway ${g.mind} failed to start: ${e?.message ?? e}`))));
  }

  async stop() { await Promise.all([...this.gateways.values()].map(g => g.stop().catch(() => {}))); }

  private onReady(mind: string, info: { botUserId: Snowflake; botRoleIds: Record<Snowflake, Snowflake[]> }) {
    const r = this.rules[mind];
    if (r.botUserId && r.botUserId !== info.botUserId) this.log(`mind=${mind} botUserId differs from houseMembers guess; using gateway value`);
    r.botUserId = info.botUserId;
    r.botRoleIds = info.botRoleIds;
    this.ready.add(mind);
    this.log(`ready mind=${mind} guilds=${Object.keys(info.botRoleIds).length}`);
    void this.resync(mind);
  }

  // ---- message intake
  /** One message in. Safe to call from every gateway; each message reaches policy once. */
  ingest(source: string, v: MsgView) {
    if (!this.guilds.has(v.guildId) || this.excluded(v)) return;
    if (v.edited) {
      if (this.now() - v.ts > EDIT_MAX_AGE_MS) return;
      if (this.contentCache.get(v.id) === v.content) return;   // another bot already passed this edit, or no real change
      this.remember(v);
    } else {
      if (this.seen.seen(v.id)) return;
      this.remember(v);
    }
    if (v.parentId) this.parentOf.set(v.channelId, v.parentId);
    v = { ...v, visibleTo: this.visibleTo(v.channelId) };
    this.push(v);
    this.advanceCursor(v.channelId, v.id);
    this.ensureWarm(v.channelId);
    this.log(`msg id=${v.id} channel=${v.channelId} bot=${v.authorIsBot ? 1 : 0}${v.edited ? ' edited' : ''}${v.backfill ? ' backfill' : ''} via=${source}`);
    if (!this.policy) return;
    try {
      this.policy.onMessage(v);
      if (!v.edited) {
        for (const r of Object.values(this.rules)) {
          if (!this.skipped.has(r.name) && r.botUserId && r.botUserId === v.authorId) this.policy.onOwnPost(r.name, v);
        }
      }
    } catch (e: any) { this.log(`policy error on msg=${v.id}: ${e?.message ?? e}`); }
  }

  /** Minds whose bot can see the channel right now. Every connected bot is asked, whichever saw the message first. */
  private visibleTo(channelId: Snowflake): string[] {
    const out: string[] = [];
    for (const g of this.gateways.values()) {
      if (this.skipped.has(g.mind) || g.status().state !== 'ready') continue;
      try { if (g.canSee(channelId)) out.push(g.mind); } catch { /* treat as not visible */ }
    }
    return out;
  }

  private remember(v: MsgView) {
    this.contentCache.delete(v.id);
    this.contentCache.set(v.id, v.content);
    if (this.contentCache.size > LRU_SIZE) this.contentCache.delete(this.contentCache.keys().next().value as string);
  }

  // ---- cursors
  private markAllPending() { for (const c of Object.keys(this.cursors)) this.pendingGap.add(c); }

  private advanceCursor(channelId: Snowflake, id: Snowflake) {
    if (this.pendingGap.has(channelId)) {
      const d = this.deferredCursor.get(channelId);
      if (!d || snowflakeCmp(id, d) > 0) this.deferredCursor.set(channelId, id);
      return;
    }
    this.setCursor(channelId, id);
  }
  private setCursor(channelId: Snowflake, id: Snowflake) {
    const c = this.cursors[channelId];
    if (c && snowflakeCmp(id, c) <= 0) return;
    this.cursors[channelId] = id;
    this.o.store.setCursor(channelId, id, this.now());
  }
  cursorOf(channelId: Snowflake) { return this.cursors[channelId] ?? null; }
  private finishGap(channelId: Snowflake) {
    this.pendingGap.delete(channelId);
    const d = this.deferredCursor.get(channelId);
    if (d) { this.deferredCursor.delete(channelId); this.setCursor(channelId, d); }
  }

  // ---- gap-fill
  private gapRunning = new Set<string>();
  private gapRerun = new Set<string>();
  private retrying = new Set<string>();
  retryMs = 60_000;
  private retryLater(mind: string) {
    if (this.retrying.has(mind)) return;
    this.retrying.add(mind);
    const t = setTimeout(() => { this.retrying.delete(mind); void this.resync(mind); }, this.retryMs);
    t.unref?.();
  }

  /** REST catch-up for one mind's guilds. Safe to call repeatedly. */
  async resync(mind: string): Promise<{ channels: number; messages: number }> {
    const gw = this.gateways.get(mind);
    const out = { channels: 0, messages: 0 };
    if (!gw) return out;
    if (this.gapRunning.has(mind)) { this.gapRerun.add(mind); return out; }   // run again once this one is done
    this.gapRunning.add(mind);
    const failed = new Set<Snowflake>();
    try {
      // After a re-identify, live messages might race the fill: hold cursor advance on known channels.
      this.markAllPending();
      const targets = await gw.syncTargets();
      for (const t of targets) {
        if (this.excluded(t)) { this.finishGap(t.channelId); continue; }
        if (t.parentId) this.parentOf.set(t.channelId, t.parentId);
        const cur = this.cursors[t.channelId];
        if (!cur) {
          // First sight: start from now, never replay history.
          if (t.lastMessageId) this.setCursor(t.channelId, t.lastMessageId);
          this.finishGap(t.channelId);
          continue;
        }
        if (t.lastMessageId && snowflakeCmp(t.lastMessageId, cur) <= 0) { this.finishGap(t.channelId); continue; }
        try {
          const n = await this.gapFillChannel(gw, t.channelId, cur);
          out.channels++; out.messages += n;
        } catch (e: any) {
          // Leave the channel pending: its cursor must not move past messages we failed to fetch.
          this.log(`gap-fill failed channel=${t.channelId}: ${e?.message ?? e}`);
          failed.add(t.channelId);
          continue;
        }
        this.finishGap(t.channelId);
      }
      // Anything still pending belongs to channels no target mentioned; release them.
      for (const c of [...this.pendingGap]) if (!failed.has(c)) this.finishGap(c);
      this.log(`gap-fill mind=${mind} channels=${out.channels} messages=${out.messages}${failed.size ? ` failed=${failed.size}` : ''}`);
      if (failed.size) this.gapRerun.add(mind), this.retryLater(mind);
    } catch (e: any) {
      this.log(`gap-fill mind=${mind} aborted: ${e?.message ?? e}`);
      this.retryLater(mind);
    } finally { this.gapRunning.delete(mind); }
    if (this.gapRerun.delete(mind) && !this.retrying.has(mind)) await this.resync(mind);
    return out;
  }

  /** Page forward from `cursor` (up to 3 pages of 100), feeding messages oldest first as backfill. */
  async gapFillChannel(gw: MindGateway, channelId: Snowflake, cursor: Snowflake): Promise<number> {
    let after = cursor;
    let total = 0;
    for (let page = 0; page < GAP_PAGES; page++) {
      const batch = (await gw.fetchAfter(channelId, after, 100)).slice().sort((a, b) => snowflakeCmp(a.id, b.id));
      if (!batch.length) break;
      for (const v of batch) { this.ingest(gw.mind, { ...v, backfill: true, edited: false }); total++; }
      after = batch[batch.length - 1].id;
      if (batch.length < 100) break;
    }
    // Even if every message was a duplicate or filtered, the cursor moves past what we paged through.
    if (snowflakeCmp(after, cursor) > 0) this.advanceCursor(channelId, after);
    return total;
  }

  // ---- context ring
  private push(v: MsgView) {
    let list = this.ring.get(v.channelId);
    if (!list) this.ring.set(v.channelId, (list = []));
    const i = list.findIndex(m => m.id === v.id);
    if (i >= 0) { list[i] = v; return; }
    list.push(v);
    // keep id order even if a backfilled message lands late
    if (list.length > 1 && snowflakeCmp(list[list.length - 2].id, v.id) > 0) list.sort((a, b) => snowflakeCmp(a.id, b.id));
    if (list.length > RING_SIZE) list.splice(0, list.length - RING_SIZE);
  }

  recent(channelId: Snowflake, limit: number): MsgView[] {
    this.ensureWarm(channelId);
    const list = this.ring.get(channelId) ?? [];
    return limit >= list.length ? list.slice() : list.slice(list.length - limit);
  }

  /** Lazily fetch the last few messages of a channel we've never seen, once. */
  ensureWarm(channelId: Snowflake) {
    if (this.coldFetched.has(channelId)) return;
    this.coldFetched.add(channelId);
    void this.fetchCold(channelId);
  }
  private async fetchCold(channelId: Snowflake) {
    for (const gw of this.gateways.values()) {
      if (gw.status().state !== 'ready') continue;
      try {
        const got = await gw.fetchRecent(channelId, COLD_FETCH);
        if (!got.length && !this.ring.get(channelId)) continue;
        const have = new Set((this.ring.get(channelId) ?? []).map(m => m.id));
        for (const v of got) { if (v.parentId) this.parentOf.set(v.channelId, v.parentId); if (!have.has(v.id)) this.push({ ...v, backfill: true }); }
        return;
      } catch { /* this bot can't see it; try the next */ }
    }
  }

  // ---- carryover across restarts
  /** Save every message the policy is still holding (replaces the previous save). */
  saveCarryover(): number {
    if (!this.policy) return 0;
    try {
      const msgs = this.policy.pendingMessages();
      this.o.store.replaceCarryover(msgs.map(m => {
        const h = this.privateHours(m.channelId);
        return { json: JSON.stringify(m), privateUntil: h !== null ? m.ts + h * 3600_000 : null };
      }));
      return msgs.length;
    } catch (e: any) { this.log(`carryover save failed: ${e?.message ?? e}`); return 0; }
  }
  /** Feed the saved messages back to policy as backfill, then clear the table. Call before gateways connect. */
  replayCarryover(): number {
    if (!this.policy) return 0;
    let n = 0;
    for (const json of this.o.store.takeCarryover(this.now())) {
      try {
        const m = JSON.parse(json) as MsgView;
        this.seen.seen(m.id);
        this.push(m);
        this.policy.onMessage({ ...m, backfill: true });
        n++;
      } catch (e: any) { this.log(`carryover replay failed: ${e?.message ?? e}`); }
    }
    if (n) this.log(`carryover replayed=${n}`);
    return n;
  }

  // ---- door-side helpers
  readyMinds() { return [...this.ready]; }
}
