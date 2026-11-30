// Coalescing, per mind per channel: collect classified messages and emit one wake a short quiet
// period after the last one, but never later than maxWaitMs after the first.
//   a 'now' message flushes the channel's pending wake at once, as 'now', with whatever idle
//   messages were gathered; backfill is never 'now', so it always lands in the one idle wake.
//   @everyone waits this mind's everyoneDelayMs, measured from the message, and overrides maxWait,
//   so a later mind renders its wake after the earlier minds have answered.
// Only the injected clock and scheduler are used.

import type { MindRules, MsgView, Snowflake, Urgency, WakeKind } from '../types.ts';

export interface Item { m: MsgView; kinds: WakeKind[]; now: boolean }

export interface Batch {
  items: Item[];
  heldBot: number;               // bot messages held by the guard that this wake carries
  heldSince: number | null;      // time of the last person's message before the pause
  quietHeld: number;             // messages held through quiet hours
}

interface Pending extends Batch {
  first: number;
  last: number;
  everyoneAt: number;
  timer: { cancel(): void } | null;
}

interface Env {
  now(): number;
  schedule(atMs: number, fn: () => void): { cancel(): void };
}

export function createCoalescer(env: Env, onFlush: (rules: MindRules, channelId: Snowflake, batch: Batch, urgency: Urgency) => void) {
  const pend = new Map<string, Pending>();

  function get(rules: MindRules, channelId: Snowflake): Pending {
    const k = `${rules.name}|${channelId}`;
    let p = pend.get(k);
    if (!p) {
      const now = env.now();
      p = { items: [], heldBot: 0, heldSince: null, quietHeld: 0, first: now, last: now, everyoneAt: 0, timer: null };
      pend.set(k, p);
    }
    return p;
  }

  function insert(p: Pending, item: Item): void {
    const i = p.items.findIndex(x => x.m.id === item.m.id);   // an edit replaces the earlier copy
    if (i < 0) { p.items.push(item); return; }
    const kinds = [...new Set([...p.items[i].kinds, ...item.kinds])] as WakeKind[];
    p.items[i] = { m: item.m, kinds, now: item.now || p.items[i].now };
  }

  function flush(rules: MindRules, channelId: Snowflake, urgency: Urgency): void {
    const k = `${rules.name}|${channelId}`;
    const p = pend.get(k);
    if (!p) return;
    p.timer?.cancel();
    pend.delete(k);
    p.items.sort((a, b) => a.m.ts - b.m.ts);   // stable, so ties keep arrival order
    onFlush(rules, channelId, p, urgency);
  }

  function arm(rules: MindRules, channelId: Snowflake, p: Pending): void {
    p.timer?.cancel();
    const due = Math.max(Math.min(p.last + rules.coalesceMs, p.first + rules.maxWaitMs), p.everyoneAt);
    p.timer = env.schedule(due, () => { if (pend.get(`${rules.name}|${channelId}`) === p) flush(rules, channelId, 'idle'); });
  }

  function add(rules: MindRules, item: Item): void {
    const channelId = item.m.channelId;
    const p = get(rules, channelId);
    const now = env.now();
    insert(p, item);
    p.last = now;
    if (item.now && !item.m.backfill) { flush(rules, channelId, 'now'); return; }
    if (item.kinds.includes('everyone') && rules.everyoneDelayMs > 0) p.everyoneAt = Math.max(p.everyoneAt, now + rules.everyoneDelayMs);
    arm(rules, channelId, p);
  }

  /** Messages that were held (guard pause, quiet hours) come back. 'flush' emits now, 'arm' waits the usual quiet period. */
  function merge(rules: MindRules, channelId: Snowflake, items: Item[], extra: { heldBot?: number; heldSince?: number | null; quietHeld?: number }, mode: 'arm' | 'flush'): void {
    const p = get(rules, channelId);
    for (const it of items) insert(p, { m: it.m, kinds: it.kinds, now: false });
    p.heldBot += extra.heldBot ?? 0;
    if (extra.heldSince !== undefined) p.heldSince = extra.heldSince;
    p.quietHeld += extra.quietHeld ?? 0;
    p.last = env.now();
    if (mode === 'flush') flush(rules, channelId, 'idle');
    else arm(rules, channelId, p);
  }

  function pendingCount(mind: string): number {
    let n = 0;
    for (const [k, p] of pend) if (k.startsWith(`${mind}|`)) n += p.items.length;
    return n;
  }

  function messages(): MsgView[] {
    return [...pend.values()].flatMap(p => p.items.map(i => i.m));
  }

  return { add, merge, pendingCount, messages };
}
