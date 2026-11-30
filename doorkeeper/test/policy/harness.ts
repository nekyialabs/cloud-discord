// Test harness: a fake clock, a fake scheduler, a fake context source and a small house.
// Time starts at 12:00 GMT on 25 Nov 2026 (London is on GMT then, so wall time = UTC).

import { createPolicy } from '../../src/policy/index.ts';
import type { HouseConfig, MindRules, MindState, MsgView, Wake } from '../../src/types.ts';

export const T0 = Date.UTC(2026, 10, 25, 12, 0, 0);
export const SEC = 1000;
export const MIN = 60 * SEC;
export const HOUR = 60 * MIN;

export const PERSON = 'U_PERSON';
export const OTHER = 'U_OTHER';       // a second person, not a focus VIP
export const OUTSIDER = 'U_OUT';      // not in houseMembers

export function rules(name: string, over: Partial<MindRules> = {}): MindRules {
  return {
    name,
    botUserId: `B_${name.toUpperCase()}`,
    botRoleIds: { G1: [`R_${name.toUpperCase()}`] },
    midTurn: true,
    quiet: null,
    focusVip: [PERSON],
    digestEveryMin: 30,
    guard: { maxBotTurns: 8, windowMin: 10, hourCap: 30, pauseMin: 10 },
    coalesceMs: 4000,
    maxWaitMs: 15000,
    everyoneDelayMs: 0,
    warmThreadHours: 2,
    contextLines: 8,
    guilds: ['G1'],
    ...over,
  };
}

export function baseConfig(): HouseConfig {
  return {
    houseMembers: { [PERSON]: 'Person', [OTHER]: 'Second Person', B_LANTERN: 'Lantern', B_PEBBLE: 'Pebble', B_KETTLE: 'Kettle' },
    humans: [PERSON, OTHER],
    excludeChannels: ['C_RES'],
    guardOverrides: {},
    privateChannels: {},
    minds: {
      lantern: rules('lantern'),
      pebble: rules('pebble', { everyoneDelayMs: 20000 }),
      kettle: rules('kettle', { everyoneDelayMs: 40000, guilds: ['G1', 'G2'] }),
    },
  };
}

interface Timer { at: number; fn: () => void; cancelled: boolean; seq: number }

export function harness(tweak?: (cfg: HouseConfig) => void, opts: { leakyContext?: boolean } = {}) {
  const cfg = baseConfig();
  tweak?.(cfg);
  let now = T0;
  let seq = 0;
  let nextId = 1;
  const timers: Timer[] = [];
  const emitted: Wake[] = [];
  const logs: string[] = [];
  const log: MsgView[] = [];
  const states = new Map<string, MindState>();
  let saves = 0;

  const state = (mind: string): MindState => {
    let s = states.get(mind);
    if (!s) { s = { holds: {}, watches: {}, presence: {}, warm: {} }; states.set(mind, s); }
    return s;
  };

  const engine = createPolicy(cfg, {
    now: () => now,
    emit: w => emitted.push(w),
    schedule: (at, fn) => {
      const t: Timer = { at, fn, cancelled: false, seq: seq++ };
      timers.push(t);
      return { cancel: () => { t.cancelled = true; } };
    },
    context: { recent: (channelId, limit) => (opts.leakyContext ? log : log.filter(m => m.channelId === channelId)).slice(-limit) },
    state,
    saveState: (mind, s) => { saves++; states.set(mind, s); },
    log: line => logs.push(line),
  });

  function advance(ms: number): void {
    const target = now + ms;
    for (;;) {
      const due = timers.filter(t => !t.cancelled && t.at <= target).sort((a, b) => a.at - b.at || a.seq - b.seq)[0];
      if (!due) break;
      due.cancelled = true;
      now = Math.max(now, due.at);
      due.fn();
    }
    now = target;
  }

  /** Jump to a wall-clock time (ms since epoch), running timers on the way. */
  function advanceTo(ts: number): void {
    advance(ts - now);
  }

  function make(p: Partial<MsgView>): MsgView {
    const id = p.id ?? `M${nextId++}`;
    return {
      id, guildId: 'G1', channelId: 'C1', channelName: 'general', parentId: null, parentName: null,
      authorId: PERSON, authorName: 'Person', authorIsBot: false, content: `message ${id}`,
      mentionsUserIds: [], mentionsRoleIds: [], mentionsEveryone: false,
      replyToMessageId: null, replyToAuthorId: null, attachments: 0, ts: now, edited: false, backfill: false,
      visibleTo: Object.keys(cfg.minds),
      ...p,
    };
  }

  function post(p: Partial<MsgView>): MsgView {
    const m = make(p);
    log.push(m);
    engine.onMessage(m);
    return m;
  }

  /** A mind's own bot posts: core passes it to onOwnPost and onMessage. */
  function own(mind: string, p: Partial<MsgView> = {}): MsgView {
    const m = make({ authorId: cfg.minds[mind].botUserId, authorName: mind[0].toUpperCase() + mind.slice(1), authorIsBot: true, ...p });
    log.push(m);
    engine.onOwnPost(mind, m);
    engine.onMessage(m);
    return m;
  }

  /** A bot posts that mentions `target` (a mind name). */
  function botMention(author: string, target: string, p: Partial<MsgView> = {}): MsgView {
    return post({
      authorId: `B_${author.toUpperCase()}`, authorName: author[0].toUpperCase() + author.slice(1), authorIsBot: true,
      mentionsUserIds: [`B_${target.toUpperCase()}`], ...p,
    });
  }

  const wakesFor = (mind: string) => emitted.filter(w => w.mind === mind);

  return {
    cfg, engine, emitted, logs, log, state, advance, advanceTo, post, own, botMention, wakesFor,
    now: () => now,
    saves: () => saves,
  };
}
