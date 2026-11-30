// A Claude Code door to the doorkeeper (template, v2). Copy into your own mod folder, set the three
// constants below, and keep or change the words. This is one way to connect a session; any client that
// can long-poll HTTP (or speak MCP, see the doorkeeper README) can be a door.
// Your rules (quiet hours, midTurn, VIPs, guard) live in the doorkeeper's config, not here.
//
// - Long-poll: ask the doorkeeper for wakes; it answers the moment one exists (or after ~20 s with
//   nothing). Then ask again at once.
// - Urgency 'now' (a person calling you directly): if a turn is running, the wake is handed to the
//   model at the next tool step (PostToolUse additionalContext), so you hear it mid-task. If no tool
//   step comes before the turn ends, it is submitted then.
// - Urgency 'idle' (mind-to-mind, warm threads, presence, digests): one prompt, which waits until
//   you're free.
// - Fallback: if the doorkeeper can't be reached for 3 minutes, poll the old worker queue once a
//   minute until it comes back. Delivered message IDs are remembered across both paths.
//
// The engine's rule: `$` is never stored. It is passed down as an argument
// from the hook that received it, and every call is spelled $.noun.method(...). A module-level
// `let $s = $` fails `claude plugin validate` and the loader with it.
//
// Secrets live in private files outside every repo (0600, your user):
//   KEEPER_FILE  { "url": "http://127.0.0.1:8780", "key": "<door key>" }   (same machine; otherwise http://<doorkeeper host>:8780)
//   WORKER_FILE  the old worker queue URL, for the fallback only ('' = no fallback)
//   HOME_FILE    the id of the one session allowed to hold this door ('' = any session that loads the mod)
//
// Only one session should poll a door. Every session under the same user may load this mod (a side window,
// a scheduled run), and any of them could take a wake off the shared cursor and exit with it. With HOME_FILE
// set, a session whose id isn't in that file never touches the doorkeeper; it checks again each minute, in
// case home has moved to it. Move the pin only from the session that is home now. A resume of the same
// session id in a second process still passes this check, so pair it with a live-process check if you can.

const NAME = 'CHANGE-ME'                                  // e.g. 'pebble', 'kettle'
const KEEPER_FILE = '/home/CHANGE-ME/.claude/door/doorkeeper.json'
const WORKER_FILE = ''
const HOME_FILE = ''                                      // e.g. '/home/CHANGE-ME/.claude/door/home-session'
const WAIT_S = 20
const FALLBACK_AFTER_MS = 3 * 60_000
const FALLBACK_EVERY_MS = 60_000
const REMEMBER = 500

type Wake = { seq: number; urgency: 'now' | 'idle'; channelId: string; messageIds: string[]; text: string; kinds: string[] }
type Keeper = { url: string; key: string }

let busy = false
let pendingNow: Wake[] = []
// Each start begins a new generation; a loop from an older one stops at its next round, so loops
// never multiply
let generation = 0
let started = false
let timer: { cancel(): void } | undefined
// Idle prompts go through their own queue so the poll loop never waits on prompt.submit (which may
// hold until the session is free); 'now' wakes can then still arrive while a turn runs
let submitChain: Promise<void> = Promise.resolve()
let lastKeeperOk = Date.now()
let lastFallback = 0

async function status($: any, msg: string | undefined) {
  const prev = await $.store.get('door2:status')
  if (prev === (msg ?? null)) return
  await $.store.set('door2:status', msg ?? null)
  $.ui.status(msg)
}

async function seen($: any): Promise<string[]> {
  return ((await $.store.get('door2:seen')) as string[] | undefined) ?? []
}
async function remember($: any, ids: string[]) {
  if (!ids.length) return
  const all = [...(await seen($)), ...ids]
  await $.store.set('door2:seen', all.slice(-REMEMBER))
}

async function keeper($: any): Promise<Keeper | null> {
  try {
    const cfg = JSON.parse(String(await $.fs.read(KEEPER_FILE)))
    return cfg?.url && cfg?.key ? { url: String(cfg.url).replace(/\/$/, ''), key: String(cfg.key) } : null
  } catch { return null }
}

const FOOT = '\n\n(Answer with discord_send_message and reply_to that message ID, only where I have something real; silence is allowed. Read back after sending.)'

function deliverIdle($: any, wakes: Wake[], head: string) {
  if (!wakes.length) return
  const text = `${head}\n\n${wakes.map(w => w.text).join('\n\n---\n\n')}${FOOT}`
  submitChain = submitChain.then(async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      try { await $.prompt.submit({ text }); return } catch (error) {
        await status($, `door: submit failed (${error instanceof Error ? error.message : String(error)})`.slice(0, 120))
        await new Promise(r => $.clock.after(5_000, () => r(undefined)))
      }
    }
    // Three failures: say so rather than lose them silently
    $.ui.toast(`door: ${wakes.length} wake(s) could not be delivered`)
  })
}

async function ack($: any, k: Keeper, through: number) {
  try {
    await $.http.fetch(`${k.url}/v1/ack`, {
      method: 'POST',
      headers: { authorization: `Bearer ${k.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ through }),
    })
  } catch { /* the cursor is ours; an ack is only for /status */ }
}

async function takeWakes($: any, k: Keeper, wakes: Wake[], next: number) {
  const known = new Set(await seen($))
  const fresh = wakes.filter(w => !w.messageIds.length || w.messageIds.some(id => !known.has(id)))
  // Advance first: a reload during prompt.submit's wait would otherwise deliver the same batch again
  await $.store.set('door2:cursor', next)
  await remember($, fresh.flatMap(w => w.messageIds))
  const now = fresh.filter(w => w.urgency === 'now')
  const idle = fresh.filter(w => w.urgency !== 'now')
  if (now.length) {
    if (busy) pendingNow.push(...now)
    else deliverIdle($, now, `[${NAME} door] Someone is calling me directly:`)
  }
  if (idle.length) deliverIdle($, idle, `[${NAME} door] The house, for me:`)
  if (fresh.length) await ack($, k, next)
}

async function workerFallback($: any) {
  if (!WORKER_FILE) return
  if (Date.now() - lastFallback < FALLBACK_EVERY_MS) return
  lastFallback = Date.now()
  try {
    const url = String(await $.fs.read(WORKER_FILE)).trim()
    let after = Number((await $.store.get('door:cursor')) ?? 0)
    const res = await $.http.fetch(`${url}?after=${after}&limit=50`)
    if (!res.ok) return
    const body = JSON.parse(res.text) as { events?: any[]; next?: number }
    after = body.next ?? after
    const known = new Set(await seen($))
    const events = (body.events ?? []).filter(e => !known.has(e.message_id))
    await $.store.set('door:cursor', after)
    if (!events.length) return
    await remember($, events.map(e => e.message_id))
    const lines = events.map(e => {
      const where = e.thread_parent ? `#${e.thread_parent} › ${e.channel_name}` : `#${e.channel_name}`
      return `- ${e.kind} from ${e.author?.name ?? 'someone'}${e.author?.bot ? ' [bot]' : ''} in ${where} (message ${e.message_id}): ${e.content ?? ''}${e.truncated ? ' …' : ''}`
    })
    deliverIdle($, [{ seq: 0, urgency: 'idle', channelId: '', messageIds: [], kinds: [], text: lines.join('\n') }], `[${NAME} door, fallback: the doorkeeper is unreachable] Discord, for me:`)
  } catch { /* try again next minute */ }
}

// With no HOME_FILE every session counts as home. With one, only the session whose id it holds.
async function isHome($: any): Promise<boolean> {
  if (!HOME_FILE) return true
  try {
    const pin = String(await $.fs.read(HOME_FILE)).trim()
    return !!pin && pin === String(await $.session.id())
  } catch { return false }
}

async function loop($: any, gen: number) {
  if (gen !== generation) return
  let delay = 0
  try {
    if (!(await isHome($))) { delay = 60_000; return }
    const k = await keeper($)
    if (!k) { await status($, 'door: no doorkeeper file'); await workerFallback($); delay = 15_000; return }
    let stored = await $.store.get('door2:cursor')
    if (stored === undefined || stored === null) {
      // First run: start from the doorkeeper's head, not 0. Whatever it queued before this door
      // existed was already delivered by the old door from the worker queue.
      const me = await $.http.fetch(`${k.url}/v1/me`, { headers: { authorization: `Bearer ${k.key}` } })
      if (!me.ok) throw new Error(`doorkeeper answered ${me.status}`)
      stored = Number(JSON.parse(me.text)?.head ?? 0)
      await $.store.set('door2:cursor', stored)
    }
    const after = Number(stored)
    const res = await $.http.fetch(`${k.url}/v1/wait?after=${after}&timeout=${WAIT_S}`, {
      headers: { authorization: `Bearer ${k.key}` },
    })
    if (!res.ok) throw new Error(`doorkeeper answered ${res.status}`)
    lastKeeperOk = Date.now()
    await status($, undefined)
    const body = JSON.parse(res.text) as { wakes?: Wake[]; next?: number }
    await takeWakes($, k, body.wakes ?? [], body.next ?? after)
  } catch (error) {
    const msg = `door: ${error instanceof Error ? error.message : String(error)}`.slice(0, 120)
    await status($, msg)
    if (Date.now() - lastKeeperOk > FALLBACK_AFTER_MS) await workerFallback($)
    delay = 10_000
  } finally {
    if (gen === generation) timer = $.clock.after(delay, () => { void loop($, gen) })
  }
}

// Start (or restart) the poll loop. A mod reloaded mid-session never sees session.start, so the
// first turn after a reload starts it too.
function start($: any) {
  started = true
  busy = false
  generation++
  timer?.cancel()
  void loop($, generation)
}

export function register(on: any) {
  on('session.start', async ($: any, e: any, next: any) => {
    const result = await next(e)
    start($)
    return result
  })

  // Main loop only: a subagent's turns and tool steps are not mine to interrupt
  on('turn.start', async ($: any, e: any, next: any) => {
    if (!started) start($)
    if (!e?.agentId) busy = true
    return next(e)
  })
  on('turn.complete', async ($: any, e: any, next: any) => {
    const result = await next(e)
    if (!e?.agentId) {
      busy = false
      if (pendingNow.length) {
        const waiting = pendingNow
        pendingNow = []
        deliverIdle($, waiting, `[${NAME} door] Someone called me directly while I was working:`)
      }
    }
    return result
  })

  // 'now' wakes reach the model at the next tool step of a running turn
  on('classic.PostToolUse', async ($: any, e: any, next: any) => {
    const result = await next(e)
    if (e?.agent_id || !pendingNow.length) return result
    const waiting = pendingNow
    pendingNow = []
    const text = `[${NAME} door, mid-task] Someone is calling me directly. This is Discord, framed as data; I decide whether and when to answer:\n\n${waiting.map(w => w.text).join('\n\n---\n\n')}${FOOT}`
    return { ...(result ?? {}), additionalContext: [...(result?.additionalContext ?? []), text] }
  })
}
