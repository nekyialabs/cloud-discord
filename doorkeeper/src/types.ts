// The doorkeeper's shared contract. core/ (gateway, store, http) and policy/ (rules) both import
// from here and from nowhere else in each other. Change this file only by agreement.
//
// Shape: Discord gateway -> core turns each message into a MsgView -> policy.Engine decides, per
// mind, whether it wakes that mind, holds it, or ignores it -> policy emits Wakes (already
// coalesced and rendered) -> core stores them and serves them to that mind's door (long-poll).

export type Snowflake = string;

/** One Discord message as the doorkeeper sees it, flattened from the gateway payload. */
export interface MsgView {
  id: Snowflake;
  guildId: Snowflake;
  channelId: Snowflake;          // the channel or thread it was posted in
  channelName: string;
  parentId: Snowflake | null;    // for a thread: its parent channel
  parentName: string | null;
  authorId: Snowflake;
  authorName: string;            // display name (global_name || username)
  authorIsBot: boolean;
  content: string;               // readable: <@id>, <@&id>, <#id> already turned into names; components' text appended
  mentionsUserIds: Snowflake[];
  mentionsRoleIds: Snowflake[];
  mentionsEveryone: boolean;
  replyToMessageId: Snowflake | null;
  replyToAuthorId: Snowflake | null;
  attachments: number;
  ts: number;                    // ms since epoch (Discord timestamp)
  edited: boolean;               // true for a MESSAGE_UPDATE we chose to pass on
  // Minds whose bot can see this channel (core computes it per message from each bot's permissions).
  // Policy never wakes, watches, warms or digests a message for a mind not in this list: otherwise a private room
  // could reach a mind that isn't in it through a watch or @everyone.
  visibleTo: string[];
  backfill: boolean;             // true when it came from the REST gap-fill after a reconnect/start, not live:
                                 // policy coalesces all of a channel's backfill into one 'idle' wake, never 'now'
}

/** Why a message concerns a mind. Order is priority when several apply. */
export type WakeKind = 'mention' | 'reply' | 'watched' | 'everyone' | 'presence' | 'warm' | 'digest';
// 'watched': matches something the mind marked "waiting for this" (MindState.watches).
// 'digest': one wake gathering everything held while a hold was on (channelId '' when it spans channels).

/** How a wake reaches the session. */
export type Urgency =
  | 'now'        // deliver into a running turn (the door injects it at the next tool step)
  | 'idle';      // deliver when the session is free, batched

export interface QuietHours { from: string; to: string; tz: string }   // "23:30", "07:00", "Europe/London"

export interface MindRules {
  name: string;                      // "lantern", "pebble"
  botUserId: Snowflake;              // filled by core from the gateway READY payload
  botRoleIds: Record<Snowflake, Snowflake[]>;   // per guild: EVERY role the bot's member holds (managed role included);
                                     // a mention of any of them counts as a mention (a tagged role that includes the bot
                                     // must ring). Core fills on READY and keeps it current.
  midTurn: boolean;                  // false = this mind never gets 'now'; everything is 'idle' (for a mind that wants no mid-turn interruptions)
  quiet: QuietHours | null;          // in quiet hours only a human's direct mention/reply wakes; the rest waits for the end
  focusVip: Snowflake[];             // while any hold is on, only these people's direct mentions/replies (and watched items) get through
  digestEveryMin: number;            // while held, emit the gathered digest at most this often (default 30), and once when the hold lifts
  // Conversation guard as a RATE, not "since the last human": some rooms are bots-only by design, and a person may
  // never post in a working channel. Pause a channel's bot traffic for pauseMin when bot turns in the last
  // windowMin reach maxBotTurns, or bot turns in the last 60 min reach hourCap. A person's message lifts a pause.
  // Defaults 8 / 10 / 30 / 10.
  guard: { maxBotTurns: number; windowMin: number; hourCap: number; pauseMin: number };
  coalesceMs: number;                // quiet period after the last message in a channel before a wake is emitted (default 4000)
  maxWaitMs: number;                 // never hold a pending wake longer than this (default 15000)
  everyoneDelayMs: number;           // this mind's stagger for @everyone (e.g. lantern 0, pebble 20000), so later minds see earlier answers
  warmThreadHours: number;           // a channel/thread this mind posted in stays 'warm' this long (default 2)
  contextLines: number;              // recent messages carried in each wake (default 8)
  guilds: Snowflake[];               // guilds this mind hears; the first is its primary guild (@everyone counts only there)
}

export interface HouseConfig {
  houseMembers: Record<Snowflake, string>;   // user ID -> name, for everyone you count as in the house (humans AND your bots)
  humans: Snowflake[];                       // which house members are people
  excludeChannels: Snowflake[];              // never produce anything (their threads too)
  // Per-channel guard override, e.g. a room where long bot-to-bot talk is the point. null = no guard there (echo check stays).
  // A presence room with no override: if the guard trips there, the mind's presence in it ends.
  guardOverrides: Record<Snowflake, { maxBotTurns: number | null }>;
  // Private rooms: their text is kept on disk only this many hours, never
  // appears on /status or in logs, and is never carried as context into a wake about another channel.
  privateChannels: Record<Snowflake, { retentionHours: number }>;
  // Optional guild ID -> name, so a wake from another server names the place
  guildNames?: Record<Snowflake, string>;
  minds: Record<string, MindRules>;
}

/** Live per-mind state the policy reads and core persists. */
export interface MindState {
  // Holds, set live by the mind's own door with a reason (e.g. "with-person", "focus", "overnight").
  // Held while ANY is unexpired. One place for holds, so two holders never double-hold or drop.
  // digest: false = no periodic digest while this hold is on; what it held comes once, when it lifts
  holds: Record<string, { until: number | null; since: number; digest?: false }>;
  // "Waiting for this": keys "msg:<id>" (a reply to that message), "user:<id>", "channel:<id>" -> until (ms).
  // A watched item gets through a hold.
  watches: Record<string, number>;
  presence: Record<Snowflake, number>;       // channelId -> until (ms)
  warm: Record<Snowflake, number>;           // channelId -> until (ms), set when the mind's own bot posts there
}

/** What policy hands back to core: a wake ready to store and serve. */
export interface Wake {
  mind: string;
  urgency: Urgency;
  guildId: Snowflake;
  channelId: Snowflake;
  kinds: WakeKind[];
  messageIds: Snowflake[];           // the messages this wake is about (reply_to target = the last one)
  text: string;                      // rendered for the model: header, context, the messages, held notes; framed as data
  createdAt: number;
}

/** Recent history of a channel, kept by core (ring buffer) and lent to policy for context. */
export interface ContextSource {
  recent(channelId: Snowflake, limit: number): MsgView[];   // oldest first, excluding nothing
}

/** Policy's clock and output, injected so policy stays pure and testable. */
export interface PolicyDeps {
  now(): number;
  emit(wake: Wake): void;
  schedule(atMs: number, fn: () => void): { cancel(): void };
  context: ContextSource;
  state(mind: string): MindState;
  saveState(mind: string, s: MindState): void;
  log(line: string): void;
}

/** The policy engine core drives. One instance for the whole house. Built by
 *  createPolicy(house: HouseConfig, deps: PolicyDeps): PolicyEngine in policy/index.ts. */
export interface PolicyEngine {
  /** Every message in every guild any mind hears, once, in order per channel. */
  onMessage(m: MsgView): void;
  /** A bot of a mind posted (core calls this for the mind's own messages): keeps threads warm, counts bot turns. */
  onOwnPost(mind: string, m: MsgView): void;
  /** Core calls this after a mind's holds, watches or presence change (lets a lifted hold release its digest now). */
  stateChanged(mind: string): void;
  /** Every message policy is still holding and has not emitted (coalescing, quiet hours, holds/digest, guard).
   *  Core saves these every minute and on shutdown, and feeds them back with backfill=true on start,
   *  so a restart loses nothing that was held. Duplicates on replay are fine: doors dedupe by message id. */
  pendingMessages(): MsgView[];
  /** Status counts for /status: per mind, per channel, paused/held numbers. No message text. */
  snapshot(): Record<string, { pending: number; paused: Array<{ channelId: Snowflake; held: number; until: number | null }> }>;
}

/** What the door's long-poll returns. */
export interface WaitResponse {
  wakes: Array<Wake & { seq: number }>;
  next: number;                       // pass as ?after= next time
  holds: MindState['holds'];
}
