// Urgency, holds and quiet hours.
//   now:  a person's direct mention or reply, live. While a hold is on, only focusVip people's.
//         A mind with midTurn false never gets 'now'; its 'now' becomes 'idle'.
//   idle: everything else.
// Holds (state.holds): while any is unexpired, only a VIP's direct mention/reply and watched items
// get through; the rest is gathered into a digest.
// Quiet hours sit on top: only a person's direct mention or reply wakes; the rest waits for the end.

import type { HouseConfig, MindRules, MindState, MsgView, QuietHours, WakeKind } from '../types.ts';
import { minutesOfDay, parseHM } from './time.ts';

/** Is ts inside the quiet window? Handles a window that crosses midnight. from == to means no window. */
export function isQuiet(q: QuietHours | null, ts: number): boolean {
  if (!q) return false;
  const from = parseHM(q.from);
  const to = parseHM(q.to);
  if (from === to) return false;
  const c = minutesOfDay(ts, q.tz);
  return from < to ? c >= from && c < to : c >= from || c < to;
}

/**
 * When the window we are in ends (ms). Counted in wall-clock minutes, so on the two nights a year
 * the clocks change this can be an hour off; the caller re-checks isQuiet when its timer fires.
 */
export function quietEnd(q: QuietHours, ts: number): number {
  const c = minutesOfDay(ts, q.tz);
  let d = (parseHM(q.to) - c + 1440) % 1440;
  if (d === 0) d = 1440;
  return ts - (ts % 60000) + d * 60000;
}

/** Reasons of every hold that has not expired. */
export function activeHolds(state: MindState, now: number): string[] {
  return Object.entries(state.holds).filter(([, h]) => h.until === null || h.until > now).map(([k]) => k);
}
/** True while any unexpired hold says digest: false (no periodic digest until it lifts). */
export function digestPaused(state: MindState, now: number): boolean {
  return Object.values(state.holds).some(h => h.digest === false && (h.until === null || h.until > now));
}
/** When the digest pause ends: the last digest: false hold's end (Infinity if one is open-ended). */
export function digestPauseEnd(state: MindState, now: number): number {
  let end = 0;
  for (const h of Object.values(state.holds)) {
    if (h.digest !== false) continue;
    if (h.until === null) return Infinity;
    if (h.until > now) end = Math.max(end, h.until);
  }
  return end || Infinity;
}
/** When the last active hold ends, or null if one has no end (or none is active). */
export function holdEnd(state: MindState, now: number): number | null {
  let end = 0;
  for (const h of Object.values(state.holds)) {
    if (h.until === null) return null;
    if (h.until > now) end = Math.max(end, h.until);
  }
  return end || null;
}

/** 'now' / 'idle': send it. 'quiet': keep until quiet hours end. 'digest': gather it while a hold is on. */
export type Decision = 'now' | 'idle' | 'quiet' | 'digest';

export function decide(cfg: HouseConfig, rules: MindRules, state: MindState, m: MsgView, kinds: WakeKind[], now: number): Decision {
  const personDirect = !m.backfill && cfg.humans.includes(m.authorId) && (kinds.includes('mention') || kinds.includes('reply'));
  const held = activeHolds(state, now).length > 0;
  // A person's direct word is the one thing quiet hours let through, and the one thing a hold lets through (if VIP).
  if (personDirect && (!held || rules.focusVip.includes(m.authorId))) return rules.midTurn ? 'now' : 'idle';
  if (held && !kinds.includes('watched')) return 'digest';
  return isQuiet(rules.quiet, now) ? 'quiet' : 'idle';
}
