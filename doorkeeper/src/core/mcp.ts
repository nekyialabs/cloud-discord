// A minimal MCP server (Streamable HTTP, JSON-RPC 2.0, plain JSON replies, no SSE) for clients that
// can connect to an MCP URL but cannot run a door mod. Each tool is a thin wrapper over core/ops.ts.
import { HttpError, type Abort, type Ops } from './ops.js';

const DEFAULT_PROTOCOL = '2025-06-18';
const MAX_WAIT_S = 25;
const DEFAULT_WAIT_S = 20;

const obj = (properties: Record<string, unknown>, required: string[] = []) =>
  ({ type: 'object', properties, required, additionalProperties: false });

export const TOOLS = [
  { name: 'door_wait', description: 'Wait for new Discord wakes for you (long-poll, up to 25 s). Returns each wake text separated by ---, then a last line "next: <seq>". Pass that seq as `after` next time; if you leave `after` out, it continues from what you last acked.',
    inputSchema: obj({ after: { type: 'integer', minimum: 0, description: 'Last seq you have seen' }, timeout_s: { type: 'number', minimum: 0, maximum: MAX_WAIT_S, description: `Seconds to wait, default ${DEFAULT_WAIT_S}, max ${MAX_WAIT_S}` } }) },
  { name: 'door_ack', description: 'Mark wakes up to and including this seq as delivered.',
    inputSchema: obj({ through: { type: 'integer', minimum: 0 } }, ['through']) },
  { name: 'door_hold', description: 'Turn a named hold on or off. While any hold is on, only people and things you marked important get through.',
    inputSchema: obj({ reason: { type: 'string', description: '1-64 letters, digits, space or _.:-' }, on: { type: 'boolean' }, minutes: { type: 'number', description: 'Optional; omitted means until lifted' }, digest: { type: 'boolean', description: 'Optional; false means no periodic digest, only one when the hold lifts' } }, ['reason', 'on']) },
  { name: 'door_watch', description: 'Wait for something specific: key is msg:<id>, user:<id> or channel:<id>. A watched item gets through a hold.',
    inputSchema: obj({ key: { type: 'string' }, minutes: { type: 'number' } }, ['key', 'minutes']) },
  { name: 'door_unwatch', description: 'Stop watching a key.',
    inputSchema: obj({ key: { type: 'string' } }, ['key']) },
  { name: 'door_presence', description: 'Say you are present in a channel for a while, so its messages reach you.',
    inputSchema: obj({ channel_id: { type: 'string' }, minutes: { type: 'number' } }, ['channel_id', 'minutes']) },
  { name: 'door_me', description: 'Your door state: rules, holds, watches, presence, ack, queue depth (JSON).',
    inputSchema: obj({}) },
];

const ok = (text: string) => ({ content: [{ type: 'text', text }] });
const fail = (text: string) => ({ content: [{ type: 'text', text }], isError: true });

async function callTool(ops: Ops, name: string, a: Record<string, any>, abort: Abort) {
  switch (name) {
    case 'door_wait': {
      const afterRaw = a.after;
      if (afterRaw !== undefined && afterRaw !== null && (typeof afterRaw !== 'number' || !Number.isFinite(afterRaw) || afterRaw < 0)) throw new HttpError(400, 'after must be a non-negative number');
      const tRaw = a.timeout_s;
      if (tRaw !== undefined && tRaw !== null && (typeof tRaw !== 'number' || !Number.isFinite(tRaw))) throw new HttpError(400, 'timeout_s must be a number');
      const timeoutS = Math.min(MAX_WAIT_S, Math.max(0, typeof tRaw === 'number' ? tRaw : DEFAULT_WAIT_S));
      const after = typeof afterRaw === 'number' ? afterRaw : ops.ackedThrough();
      const r = await ops.wait(after, timeoutS, abort);
      if (!r) return ok('');
      const body = r.wakes.length ? r.wakes.map(w => w.text).join('\n---\n') : 'no new wakes';
      return ok(`${body}\nnext: ${r.next}`);
    }
    case 'door_ack': ops.ack(a.through); return ok('ok');
    case 'door_hold': {
      const holds = ops.hold({ reason: a.reason, on: a.on, minutes: a.minutes, digest: a.digest });
      return ok(`ok; holds: ${JSON.stringify(holds)}`);
    }
    case 'door_watch': return ok(`ok; watches: ${JSON.stringify(ops.watch({ key: a.key, minutes: a.minutes }))}`);
    case 'door_unwatch': return ok(`ok; watches: ${JSON.stringify(ops.unwatch(a.key))}`);
    case 'door_presence': ops.presence({ channel_id: a.channel_id, minutes: a.minutes }); return ok('ok');
    case 'door_me': return ok(JSON.stringify(ops.me(), null, 2));
    default: return null;
  }
}

const rpcError = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

/** One JSON-RPC message in; the reply out, or null when none is owed (notifications and replies). */
export async function handleRpc(msg: any, ops: Ops, abort: Abort): Promise<unknown | null> {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0') return rpcError(msg?.id, -32600, 'invalid request');
  if (typeof msg.method !== 'string') return null;            // a response from the client: nothing to say
  if (msg.id === undefined || msg.id === null) return null;   // a notification (notifications/initialized, ...)
  const id = msg.id;
  const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
  switch (msg.method) {
    case 'initialize':
      return { jsonrpc: '2.0', id, result: {
        protocolVersion: typeof params.protocolVersion === 'string' && params.protocolVersion ? params.protocolVersion : DEFAULT_PROTOCOL,
        capabilities: { tools: {} },
        serverInfo: { name: 'doorkeeper', version: '1' },
      } };
    case 'ping': return { jsonrpc: '2.0', id, result: {} };
    case 'tools/list': return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
    case 'tools/call': {
      if (typeof params.name !== 'string') return rpcError(id, -32602, 'name is required');
      const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? params.arguments : {};
      try {
        const r = await callTool(ops, params.name, args, abort);
        if (r === null) return rpcError(id, -32602, `unknown tool: ${params.name}`);
        return { jsonrpc: '2.0', id, result: r };
      } catch (e: any) {
        if (e instanceof HttpError) return { jsonrpc: '2.0', id, result: fail(e.message) };
        return { jsonrpc: '2.0', id, result: fail('internal error') };
      }
    }
    default: return rpcError(id, -32601, `method not found: ${msg.method}`);
  }
}
