// The policy engine: classify each message per mind, guard bot traffic, hold or digest what a hold
// or quiet hours keep back, coalesce the rest into one wake per channel, render, emit.
// Only the injected clock, scheduler and state are used (see PolicyDeps).
//
// Where bot turns are counted: guard.count is idempotent per message id and is called from BOTH
// onMessage (every mind that is not the author) and onOwnPost (every mind other than the poster).
// Core passes an own post to both, so whichever comes first counts it and the second finds it
// already counted. Echo verdicts are cached by id the same way.

import type { HouseConfig, MindRules, MsgView, PolicyDeps, PolicyEngine, Snowflake, Wake } from '../types.ts';
import { classify, KIND_ORDER, skipReason, liveIn } from './classify.ts';
import { createCoalescer } from './coalesce.ts';
import type { Batch, Item } from './coalesce.ts';
import { createDigest } from './digest.ts';
import { createGuard } from './guard.ts';
import { createQuietHold } from './quiet.ts';
import { renderDigest, renderWake } from './render.ts';
import { decide } from './urgency.ts';

const HOUR = 3_600_000;
const ECHO_KEEP = 3;
const VERDICTS_KEEP = 300;

export function createPolicy(cfg: HouseConfig, deps: PolicyDeps): PolicyEngine {
  const minds = Object.values(cfg.minds);
  const humans = new Set(cfg.humans);
  const notes = new Map<string, string[]>();            // mind|channel -> notes for that channel's next wake
  const echoHistory = new Map<string, Array<{ id: string; norm: string }>>();   // channel|author -> last texts
  const echoVerdicts = new Map<string, boolean>();

  const byName = (name: string): MindRules => cfg.minds[name];

  function noteFor(mind: string, channelId: Snowflake, text: string): void {
    const k = `${mind}|${channelId}`;
    notes.set(k, [...(notes.get(k) ?? []), text]);
  }
  function takeNotes(mind: string, channelId: Snowflake): string[] {
    const k = `${mind}|${channelId}`;
    const n = notes.get(k) ?? [];
    notes.delete(k);
    return n;
  }

  function emitWake(w: Wake): void {
    deps.log(`[policy] wake mind=${w.mind} channel=${w.channelId || '-'} urgency=${w.urgency} kinds=${w.kinds.join('+')} msgs=${w.messageIds.length}`);
    deps.emit(w);
  }

  // ---- the three places a message can end up -------------------------------------------------

  const coalescer = createCoalescer(deps, (rules, channelId, batch: Batch, urgency) => {
    const kinds = KIND_ORDER.filter(k => batch.items.some(i => i.kinds.includes(k)));
    const now = deps.now();
    emitWake({
      mind: rules.name,
      urgency,
      guildId: batch.items[batch.items.length - 1].m.guildId,
      channelId,
      kinds,
      messageIds: batch.items.map(i => i.m.id),
      text: renderWake({
        cfg, rules, context: deps.context, now,
        items: batch.items, heldBot: batch.heldBot, heldSince: batch.heldSince, quietHeld: batch.quietHeld,
        notes: takeNotes(rules.name, channelId),
      }),
      createdAt: now,
    });
  });

  const digest = createDigest(deps, (rules, groups, info) => {
    const now = deps.now();
    const items = groups.flatMap(g => g.items).sort((a, b) => a.m.ts - b.m.ts);
    emitWake({
      mind: rules.name,
      urgency: 'idle',
      guildId: items[items.length - 1].m.guildId,
      channelId: groups.length === 1 ? groups[0].channelId : '',
      kinds: ['digest'],
      messageIds: items.map(i => i.m.id),
      text: renderDigest({ cfg, rules, now, groups, lifted: info.lifted, reasons: info.reasons }),
      createdAt: now,
    });
  });

  /** Items coming back from a guard pause or quiet hours go through the hold gate again. */
  function comeBack(rules: MindRules, channelId: Snowflake, items: Item[], extra: { heldBot?: number; heldSince?: number | null; quietHeld?: number }, mode: 'arm' | 'flush'): void {
    // Released items meet the same gates as fresh ones (holds, quiet hours), and are never 'now'.
    const state = deps.state(rules.name);
    const now = deps.now();
    const pass: Item[] = [];
    for (const it of items) {
      const d = decide(cfg, rules, state, it.m, it.kinds, now);
      if (d === 'digest') digest.add(rules, it);
      else if (d === 'quiet') quiet.hold(rules, it);
      else pass.push(it);
    }
    if (pass.length > 0) coalescer.merge(rules, channelId, pass, extra, mode);
  }

  const quiet = createQuietHold(deps, (rules, channelId, items, count) => {
    comeBack(rules, channelId, items, { quietHeld: count }, 'flush');
  });

  const guard = createGuard(
    deps,
    (mind, channelId, r) => comeBack(byName(mind), channelId, r.items, { heldBot: r.count, heldSince: r.since }, 'arm'),
    (mind, m) => {
      // A presence room with no override: a trip ends the mind's presence there (and the mind is told in its next wake).
      if (cfg.guardOverrides[m.channelId] || (m.parentId !== null && cfg.guardOverrides[m.parentId])) return;
      const state = deps.state(mind);
      if (!liveIn(state.presence, m, deps.now())) return;
      delete state.presence[m.channelId];
      if (m.parentId !== null) delete state.presence[m.parentId];
      deps.saveState(mind, state);
      noteFor(mind, m.channelId, 'Your presence in this channel has ended: bot traffic here tripped the conversation guard. Ask to be present again if you still want to be');
      deps.log(`[guard] presence ended mind=${mind} channel=${m.channelId}`);
    },
  );

  // ---- echo check: the only drop --------------------------------------------------------------

  function normalise(text: string): string {
    return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  }

  /** A bot message whose text matches one of the same bot's last 3 in the channel. Once per message id. */
  function isEcho(m: MsgView): boolean {
    if (!m.authorIsBot || m.edited) return false;
    const cached = echoVerdicts.get(m.id);
    if (cached !== undefined) return cached;
    const norm = normalise(m.content);
    const k = `${m.channelId}|${m.authorId}`;
    const hist = echoHistory.get(k) ?? [];
    const echo = norm !== '' && hist.some(h => h.norm === norm && h.id !== m.id);
    hist.push({ id: m.id, norm });
    if (hist.length > ECHO_KEEP) hist.shift();
    echoHistory.set(k, hist);
    echoVerdicts.set(m.id, echo);
    if (echoVerdicts.size > VERDICTS_KEEP) echoVerdicts.delete(echoVerdicts.keys().next().value as string);
    if (echo) deps.log(`[policy] echo dropped channel=${m.channelId} author=${m.authorId} message=${m.id}`);
    return echo;
  }

  // ---- per-mind handling ----------------------------------------------------------------------

  function guardLimit(rules: MindRules, m: MsgView): number | null {
    const ov = cfg.guardOverrides[m.channelId] ?? (m.parentId !== null ? cfg.guardOverrides[m.parentId] : undefined);
    return ov ? ov.maxBotTurns : rules.guard.maxBotTurns;
  }

  function handle(rules: MindRules, m: MsgView): void {
    if (skipReason(cfg, rules, m)) return;
    const now = deps.now();
    const state = deps.state(rules.name);

    // Lazy checks: a hold may have lifted, quiet hours may have ended, since this mind last heard anything.
    digest.check(rules);
    quiet.release(rules);

    if (humans.has(m.authorId)) guard.personSpoke(rules.name, m.channelId, m.ts);

    const kinds = classify(cfg, rules, state, m, now);
    const item: Item | null = kinds.length ? { m, kinds, now: false } : null;

    // The guard. A watched message is outside it: never counted, never held.
    if (m.authorIsBot && !kinds.includes('watched')) {
      if (guard.count(rules, m, guardLimit(rules, m), !m.edited) === 'paused') {
        if (item) guard.hold(rules.name, m.channelId, item);
        return;
      }
    }
    if (!item) return;

    const d = decide(cfg, rules, state, m, kinds, now);
    if (d === 'digest') digest.add(rules, item);
    else if (d === 'quiet') quiet.hold(rules, item);
    else coalescer.add(rules, { m, kinds, now: d === 'now' });
  }

  return {
    onMessage(m: MsgView): void {
      if (isEcho(m)) return;
      for (const rules of minds) handle(rules, m);
    },

    onOwnPost(mind: string, m: MsgView): void {
      const rules = cfg.minds[mind];
      if (!rules) return;
      if (m.visibleTo.includes(mind) && !cfg.excludeChannels.includes(m.channelId) && !(m.parentId !== null && cfg.excludeChannels.includes(m.parentId))) {
        const state = deps.state(mind);
        state.warm[m.channelId] = deps.now() + rules.warmThreadHours * HOUR;
        deps.saveState(mind, state);
      }
      if (isEcho(m)) return;
      // The mind's own post is a bot turn for every OTHER mind that hears this channel.
      for (const other of minds) {
        if (other.name === mind || ['hidden', 'guild', 'excluded'].includes(skipReason(cfg, other, m) ?? '')) continue;
        guard.count(other, m, guardLimit(other, m), !m.edited);
      }
    },

    snapshot() {
      const out: ReturnType<PolicyEngine['snapshot']> = {};
      for (const rules of minds) {
        out[rules.name] = {
          pending: coalescer.pendingCount(rules.name) + quiet.count(rules.name) + digest.count(rules.name),
          paused: guard.pausedList(rules.name),
        };
      }
      return out;
    },

    /** Every message held and not yet emitted, once each, so a restart can replay them (as backfill) into a fresh engine. */
    pendingMessages(): MsgView[] {
      const seen = new Map<string, MsgView>();
      for (const m of [...coalescer.messages(), ...quiet.messages(), ...digest.messages(), ...guard.messages()]) seen.set(m.id, m);
      return [...seen.values()].sort((a, b) => a.ts - b.ts);
    },

    /** Core calls this when a mind's holds change (a hold lifted early), so a due digest is not left waiting for the next message. */
    stateChanged(mind: string): void {
      const rules = cfg.minds[mind];
      if (rules) digest.check(rules);
    },
  };
}
