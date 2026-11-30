// The digest: while a hold is on, everything that would have woken a mind (and is not let through)
// is gathered here. One digest wake per mind, at most every digestEveryMin, and once when the last
// hold lifts or expires. Quiet hours still apply: a digest is not emitted inside quiet hours.
// The clock starts at the first gathered message (or at the last digest), and is reset when a hold
// lifts, so a hold a day later does not start with an overdue digest of one message.

import type { MindRules, MindState, Snowflake } from '../types.ts';
import type { Item } from './coalesce.ts';
import { activeHolds, digestPaused, digestPauseEnd, holdEnd, isQuiet, quietEnd } from './urgency.ts';

const KEEP = 30;   // full messages kept per channel; the count keeps going past this

export interface DigestGroup { channelId: Snowflake; items: Item[]; count: number }
export interface DigestInfo { lifted: boolean; reasons: string[] }

interface Slot {
  groups: Map<Snowflake, DigestGroup>;
  total: number;
  lastAt: number | null;
  firstAt: number | null;
  timer: { cancel(): void } | null;
}

interface Env {
  now(): number;
  schedule(atMs: number, fn: () => void): { cancel(): void };
  state(mind: string): MindState;
}

export function createDigest(env: Env, emit: (rules: MindRules, groups: DigestGroup[], info: DigestInfo) => void) {
  const slots = new Map<string, Slot>();

  function slotOf(mind: string): Slot {
    let s = slots.get(mind);
    if (!s) { s = { groups: new Map(), total: 0, lastAt: null, firstAt: null, timer: null }; slots.set(mind, s); }
    return s;
  }

  const dueOf = (rules: MindRules, s: Slot): number => (s.lastAt ?? s.firstAt ?? env.now()) + rules.digestEveryMin * 60000;

  function arm(rules: MindRules, s: Slot): void {
    s.timer?.cancel();
    s.timer = null;
    if (s.total === 0) return;
    const now = env.now();
    const st = env.state(rules.name);
    // A digest: false hold skips the periodic digest; the next look is when that pause ends, or
    // when every hold ends (an open-ended one is noticed by stateChanged when lifted, or by the next message)
    let at = digestPaused(st, now) ? Math.max(digestPauseEnd(st, now), dueOf(rules, s)) : dueOf(rules, s);
    const end = holdEnd(st, now);
    if (end !== null) at = Math.min(at, end);
    if (at === Infinity) return;
    if (rules.quiet && isQuiet(rules.quiet, now)) at = Math.max(at, quietEnd(rules.quiet, now));
    s.timer = env.schedule(at, () => { s.timer = null; check(rules); });
  }

  /** Emit if a digest is owed (hold lifted, or the interval has passed); otherwise make sure a timer is waiting. */
  function check(rules: MindRules): void {
    const s = slots.get(rules.name);
    if (!s || s.total === 0) return;
    const now = env.now();
    if (isQuiet(rules.quiet, now)) { arm(rules, s); return; }
    const reasons = activeHolds(env.state(rules.name), now);
    const lifted = reasons.length === 0;
    if (!lifted && (digestPaused(env.state(rules.name), now) || now < dueOf(rules, s))) { if (!s.timer) arm(rules, s); return; }
    s.timer?.cancel();
    s.timer = null;
    const groups = [...s.groups.values()];
    s.groups = new Map();
    s.total = 0;
    s.firstAt = null;
    s.lastAt = lifted ? null : now;
    emit(rules, groups, { lifted, reasons });
  }

  function add(rules: MindRules, item: Item): void {
    const s = slotOf(rules.name);
    let g = s.groups.get(item.m.channelId);
    if (!g) { g = { channelId: item.m.channelId, items: [], count: 0 }; s.groups.set(item.m.channelId, g); }
    if (g.items.some(x => x.m.id === item.m.id)) return;
    g.items.push(item);
    g.count++;
    if (g.items.length > KEEP) g.items.shift();
    s.total++;
    if (s.firstAt === null && s.lastAt === null) s.firstAt = env.now();
    arm(rules, s);
  }

  function count(mind: string): number {
    return slots.get(mind)?.total ?? 0;
  }

  function messages() {
    return [...slots.values()].flatMap(s => [...s.groups.values()].flatMap(g => g.items.map(i => i.m)));
  }

  return { add, check, count, messages };
}
