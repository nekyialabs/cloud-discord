// Conversation guard, per mind per channel, as a rate ("since the last person" would pause a
// bots-only room).
//   Trip when bot turns in the last windowMin go past maxBotTurns, or bot turns in the last 60 min
//   go past hourCap (so 8 means 8 wake and the 9th is held). A tripped channel is paused for pauseMin; a person's message lifts it.
//   The turn that trips is itself held. Turns that arrive while paused are not counted (so the
//   window can clear), only held.
// Held, never dropped: wake-worthy bot messages arriving while paused are kept (the latest few in
// full, plus a running count) and come back as one wake, with the count, when the pause ends.

import type { MindRules, MsgView, Snowflake } from '../types.ts';
import type { Item } from './coalesce.ts';

const MIN = 60000;
const KEEP_HELD = 50;     // full messages kept per paused channel; the count keeps going past this
const KEEP_SEEN = 100;

export type Verdict = 'pass' | 'paused';

export interface Released { items: Item[]; count: number; since: number | null }

interface GState {
  mind: string;
  channelId: Snowflake;
  turns: number[];
  paused: boolean;
  pausedUntil: number | null;
  timer: { cancel(): void } | null;
  held: Item[];
  heldCount: number;
  lastPersonTs: number | null;
  seen: Map<string, Verdict>;
}

interface Env {
  now(): number;
  schedule(atMs: number, fn: () => void): { cancel(): void };
  log(line: string): void;
}

export function createGuard(
  env: Env,
  onRelease: (mind: string, channelId: Snowflake, r: Released) => void,
  onTrip: (mind: string, m: MsgView) => void,
) {
  const states = new Map<string, GState>();

  function get(mind: string, channelId: Snowflake): GState {
    const k = `${mind}|${channelId}`;
    let st = states.get(k);
    if (!st) {
      st = { mind, channelId, turns: [], paused: false, pausedUntil: null, timer: null, held: [], heldCount: 0, lastPersonTs: null, seen: new Map() };
      states.set(k, st);
    }
    return st;
  }

  function resume(st: GState, why: string): void {
    st.timer?.cancel();
    st.timer = null;
    st.paused = false;
    st.pausedUntil = null;
    st.turns = [];
    const r: Released = { items: st.held, count: st.heldCount, since: st.lastPersonTs };
    st.held = [];
    st.heldCount = 0;
    env.log(`[guard] resumed mind=${st.mind} channel=${st.channelId} by=${why} held=${r.count}`);
    if (r.count > 0) onRelease(st.mind, st.channelId, r);
  }

  /**
   * Record one bot turn and say whether the channel is (now) paused. Idempotent per message id, so
   * onOwnPost and onMessage can both report the same post without counting it twice.
   * maxTurns null = no guard in this channel. countIt false (an edit) checks without counting.
   */
  function count(rules: MindRules, m: MsgView, maxTurns: number | null, countIt: boolean): Verdict {
    if (maxTurns === null) return 'pass';
    const st = get(rules.name, m.channelId);
    const now = env.now();
    if (st.paused && st.pausedUntil !== null && now >= st.pausedUntil) resume(st, 'cool-off');
    const seen = st.seen.get(m.id);
    if (seen) return seen;
    let v: Verdict = 'pass';
    if (st.paused) {
      v = 'paused';
    } else if (countIt) {
      st.turns = st.turns.filter(t => t > now - 60 * MIN);
      st.turns.push(now);
      const inWindow = st.turns.filter(t => t > now - rules.guard.windowMin * MIN).length;
      if (inWindow > maxTurns || st.turns.length > rules.guard.hourCap) {
        st.paused = true;
        st.pausedUntil = now + rules.guard.pauseMin * MIN;
        const mine = st;
        mine.timer = env.schedule(st.pausedUntil, () => { if (mine.paused) resume(mine, 'cool-off'); });
        env.log(`[guard] paused mind=${rules.name} channel=${m.channelId} turns10=${inWindow} turns60=${st.turns.length}`);
        v = 'paused';
        onTrip(rules.name, m);
      }
    }
    st.seen.set(m.id, v);
    if (st.seen.size > KEEP_SEEN) st.seen.delete(st.seen.keys().next().value as string);
    return v;
  }

  /** Keep a wake-worthy message that arrived while paused. */
  function hold(mind: string, channelId: Snowflake, item: Item): void {
    const st = get(mind, channelId);
    if (st.held.some(h => h.m.id === item.m.id)) return;
    st.heldCount++;
    st.held.push(item);
    if (st.held.length > KEEP_HELD) st.held.shift();
  }

  /** A person spoke here: the count starts over and any pause lifts. */
  function personSpoke(mind: string, channelId: Snowflake, ts: number): void {
    const st = get(mind, channelId);
    st.lastPersonTs = ts;
    if (st.paused) resume(st, 'person');
    else st.turns = [];
  }

  function pausedList(mind: string): Array<{ channelId: Snowflake; held: number; until: number | null }> {
    const out: Array<{ channelId: Snowflake; held: number; until: number | null }> = [];
    for (const st of states.values()) {
      if (st.mind === mind && st.paused) out.push({ channelId: st.channelId, held: st.heldCount, until: st.pausedUntil });
    }
    return out;
  }

  function messages(): MsgView[] {
    return [...states.values()].flatMap(st => st.held.map(i => i.m));
  }

  return { count, hold, personSpoke, pausedList, messages };
}
