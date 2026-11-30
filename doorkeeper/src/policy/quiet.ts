// Quiet hours: what is not a person's direct word is held per mind per channel and comes out, coalesced
// per channel, when the window ends. The end timer re-checks the clock when it fires, because the
// window end is computed in wall-clock minutes and a clock change can move it.

import type { MindRules, Snowflake } from '../types.ts';
import type { Item } from './coalesce.ts';
import { isQuiet, quietEnd } from './urgency.ts';

const KEEP = 200;   // messages kept per channel; the count keeps going past this

interface Held { items: Item[]; count: number }
interface Slot { channels: Map<Snowflake, Held>; timer: { cancel(): void } | null }

interface Env {
  now(): number;
  schedule(atMs: number, fn: () => void): { cancel(): void };
}

export function createQuietHold(env: Env, onRelease: (rules: MindRules, channelId: Snowflake, items: Item[], count: number) => void) {
  const slots = new Map<string, Slot>();

  function release(rules: MindRules): void {
    const slot = slots.get(rules.name);
    if (!slot || slot.channels.size === 0) return;
    if (isQuiet(rules.quiet, env.now())) { arm(rules, slot); return; }
    slot.timer?.cancel();
    slot.timer = null;
    const channels = slot.channels;
    slot.channels = new Map();
    for (const [channelId, h] of channels) onRelease(rules, channelId, h.items, h.count);
  }

  function arm(rules: MindRules, slot: Slot): void {
    slot.timer?.cancel();
    if (!rules.quiet) return;
    slot.timer = env.schedule(quietEnd(rules.quiet, env.now()), () => { slot.timer = null; release(rules); });
  }

  function hold(rules: MindRules, item: Item): void {
    let slot = slots.get(rules.name);
    if (!slot) { slot = { channels: new Map(), timer: null }; slots.set(rules.name, slot); }
    let h = slot.channels.get(item.m.channelId);
    if (!h) { h = { items: [], count: 0 }; slot.channels.set(item.m.channelId, h); }
    if (!h.items.some(x => x.m.id === item.m.id)) {
      h.items.push(item);
      h.count++;
      if (h.items.length > KEEP) h.items.shift();
    }
    if (!slot.timer) arm(rules, slot);
  }

  function count(mind: string): number {
    let n = 0;
    for (const h of slots.get(mind)?.channels.values() ?? []) n += h.count;
    return n;
  }

  function messages() {
    return [...slots.values()].flatMap(s => [...s.channels.values()].flatMap(h => h.items.map(i => i.m)));
  }

  return { hold, release, count, messages };
}
