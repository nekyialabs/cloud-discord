// The door's operations, shared by the /v1 HTTP handlers and the /mcp tools. Validation lives here
// once; callers only parse their own wire format and turn HttpError into a status or a tool error.
import type { MindState, PolicyEngine, WaitResponse } from '../types.js';
import type { DoorkeeperConfig } from './config.js';
import type { Hub } from './hub.js';
import type { Store } from './store.js';

export interface ApiDeps {
  config: DoorkeeperConfig;
  store: Store;
  hub: Hub;
  policy: () => PolicyEngine | null;
  policyName: string;
  version: string;
  startedAt: number;
  skipped: string[];               // minds without a token file
  log: (line: string) => void;
}

export class HttpError extends Error { constructor(public status: number, msg: string) { super(msg); } }

const WAKE_PAGE = 50;
const SF = /^\d{15,25}$/;
const REASON = /^[A-Za-z0-9 _.:-]{1,64}$/;
const BAD_KEYS = new Set(['constructor', 'prototype', 'proto', 'toString', 'valueOf', 'hasOwnProperty']);
const badKey = (k: string) => k.startsWith('__') || BAD_KEYS.has(k);
const WATCH_KEY = /^(msg|user|channel):\d{15,25}$/;
const MAX_MINUTES = 60 * 24 * 30;

/** How a long-poll learns the caller went away. */
export interface Abort { gone(): boolean; onAbort(fn: () => void): void }

export function createOps(d: ApiDeps) {
  const { store, hub } = d;
  const now = () => hub.now();

  const liveHolds = (s: MindState): MindState['holds'] => {
    const t = now();
    return Object.fromEntries(Object.entries(s.holds).filter(([, h]) => h.until === null || h.until > t));
  };

  const minutes = (v: unknown, required: boolean): number | null => {
    if (v === undefined || v === null) { if (required) throw new HttpError(400, 'minutes is required'); return null; }
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || v > MAX_MINUTES) throw new HttpError(400, `minutes must be a number between 0 and ${MAX_MINUTES}`);
    return v;
  };

  /** Long-poll. Returns null when the caller went away. */
  async function wait(mind: string, afterIn: number, timeoutS: number, abort: Abort): Promise<WaitResponse | null> {
    let after = Number.isFinite(afterIn) && afterIn >= 0 ? Math.floor(afterIn) : 0;
    const head = store.head();
    if (after > head) after = head;   // door is ahead of us (database was replaced): start over from the head
    const deadline = now() + timeoutS * 1000;
    for (;;) {
      const wakes = store.wakesAfter(mind, after, WAKE_PAGE, now());
      const left = deadline - now();
      if (wakes.length || left <= 0 || abort.gone()) {
        if (abort.gone()) return null;
        return {
          wakes,
          next: wakes.length ? wakes[wakes.length - 1].seq : after,
          holds: liveHolds(hub.state(mind)),
        };
      }
      await hub.waiters.wait(mind, left, abort);
    }
  }

  return (mind: string) => {
    const state = hub.state(mind);
    // After a hold, watch or presence change, tell the policy at once, so a lifted hold releases its
    // digest now rather than at the next message.
    const save = () => {
      hub.saveState(mind, state);
      (d.policy() as { stateChanged?: (m: string) => void }).stateChanged?.(mind);
    };
    return {
      wait: (after: number, timeoutS: number, abort: Abort) => wait(mind, after, timeoutS, abort),
      ackedThrough: () => store.getAck(mind)?.through ?? 0,

      me() {
        const t = now();
        return {
          mind,
          rules: hub.rules[mind],
          state: { ...hub.state(mind), holds: liveHolds(hub.state(mind)) },
          ack: store.getAck(mind),
          queueDepth: store.queueDepth(mind, t),
          head: store.head(),
          hasGateway: !d.skipped.includes(mind),
        };
      },

      ack(through: unknown) {
        if (!Number.isInteger(through) || (through as number) < 0) throw new HttpError(400, 'through must be a non-negative integer');
        store.ack(mind, Math.min(through as number, store.head()), now());
      },

      hold(b: { reason?: unknown; on?: unknown; minutes?: unknown; digest?: unknown }) {
        const reason = b.reason;
        if (typeof reason !== 'string' || !REASON.test(reason) || badKey(reason)) throw new HttpError(400, 'reason must be 1-64 letters, digits, space or _.:-');
        if (typeof b.on !== 'boolean') throw new HttpError(400, 'on must be true or false');
        if (b.digest !== undefined && typeof b.digest !== 'boolean') throw new HttpError(400, 'digest must be true or false');
        if (b.on) {
          const min = minutes(b.minutes, false);
          const t = now();
          state.holds[reason] = { until: min ? t + min * 60_000 : null, since: t, ...(b.digest === false ? { digest: false as const } : {}) };
        } else delete state.holds[reason];
        save();
        d.log(`hold mind=${mind} reason=${reason} on=${b.on ? 1 : 0}`);
        return liveHolds(state);
      },

      watch(b: { key?: unknown; minutes?: unknown }) {
        if (typeof b.key !== 'string' || !WATCH_KEY.test(b.key) || badKey(b.key)) throw new HttpError(400, 'key must be msg:<id>, user:<id> or channel:<id>');
        state.watches[b.key] = now() + minutes(b.minutes, true)! * 60_000;
        save();
        return state.watches;
      },
      unwatch(key: unknown) {
        if (typeof key !== 'string' || !WATCH_KEY.test(key)) throw new HttpError(400, 'key must be msg:<id>, user:<id> or channel:<id>');
        delete state.watches[key];
        save();
        return state.watches;
      },

      presence(b: { channel_id?: unknown; minutes?: unknown }) {
        if (typeof b.channel_id !== 'string' || !SF.test(b.channel_id)) throw new HttpError(400, 'channel_id must be a Discord ID');
        state.presence[b.channel_id] = now() + minutes(b.minutes, true)! * 60_000;
        save();
      },
      unpresence(id: unknown) {
        if (typeof id !== 'string' || !SF.test(id)) throw new HttpError(400, 'channel_id must be a Discord ID');
        delete state.presence[id];
        save();
      },

      clear(beforeMs: unknown) {
        if (typeof beforeMs !== 'number' || !Number.isFinite(beforeMs)) throw new HttpError(400, 'before_ms must be a number (ms since epoch)');
        const n = store.clearBefore(mind, beforeMs);
        d.log(`clear mind=${mind} dropped=${n}`);
        return n;
      },
    };
  };
}

export type Ops = ReturnType<ReturnType<typeof createOps>>;
