// Config: /etc/doorkeeper/config.json (override with DOORKEEPER_CONFIG). Validated at start; every
// problem is listed in one error so a bad edit is fixed in one go.
import { readFileSync } from 'node:fs';
import type { HouseConfig, MindRules, QuietHours, Snowflake } from '../types.js';

export const ZERO_HASH = '0'.repeat(64);   // "no key set": never matches anything

export interface MindEntry {
  name: string;
  tokenFile: string;
  doorKeySha256: string;
  rules: MindRules;                // botUserId / botRoleIds are filled by the gateway
}

export interface DoorkeeperConfig {
  listen: string[];
  port: number;
  dbPath: string;
  house: Omit<HouseConfig, 'minds'>;
  minds: Record<string, MindEntry>;
  heartbeat: HeartbeatConfig | null;   // optional: tell a monitor we are alive
}

export interface HeartbeatConfig {
  url: string;                     // POSTed to with Authorization: Bearer <key read from keyFile>
  name: string;
  keyFile: string;
  everySec: number;
}

export class ConfigError extends Error {
  constructor(public problems: string[]) {
    super('doorkeeper config is invalid:\n  - ' + problems.join('\n  - '));
  }
}

const SNOWFLAKE = /^\d{15,25}$/;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const MIND_NAME = /^[a-z][a-z0-9_-]{0,31}$/;

export function defaultConfigPath(): string {
  return process.env.DOORKEEPER_CONFIG || '/etc/doorkeeper/config.json';
}

export function loadConfig(path = defaultConfigPath()): DoorkeeperConfig {
  let text: string;
  try { text = readFileSync(path, 'utf8'); }
  catch (e: any) { throw new ConfigError([`cannot read ${path}: ${e.code ?? e.message}`]); }
  let raw: unknown;
  try { raw = JSON.parse(text); }
  catch (e: any) { throw new ConfigError([`${path} is not valid JSON: ${e.message}`]); }
  return parseConfig(raw);
}

export function parseConfig(raw: any): DoorkeeperConfig {
  const p: string[] = [];
  const isObj = (v: any) => v && typeof v === 'object' && !Array.isArray(v);
  if (!isObj(raw)) throw new ConfigError(['top level must be an object']);

  const sf = (v: any, where: string): v is Snowflake => {
    if (typeof v === 'string' && SNOWFLAKE.test(v)) return true;
    p.push(`${where}: expected a Discord ID (digits), got ${JSON.stringify(v)}`);
    return false;
  };
  const sfList = (v: any, where: string): Snowflake[] => {
    if (!Array.isArray(v)) { p.push(`${where}: expected an array of IDs`); return []; }
    return v.filter((x, i) => sf(x, `${where}[${i}]`));
  };
  const num = (v: any, where: string, def: number, min: number, max = Infinity): number => {
    if (v === undefined) return def;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) {
      p.push(`${where}: expected a number between ${min} and ${max}, got ${JSON.stringify(v)}`);
      return def;
    }
    return v;
  };

  const listen = raw.listen ?? ['127.0.0.1'];
  if (!Array.isArray(listen) || !listen.length || listen.some((a: any) => typeof a !== 'string' || !a)) {
    p.push('listen: expected a non-empty array of addresses');
  }
  const port = num(raw.port, 'port', 8780, 1, 65535);
  const dbPath = raw.dbPath ?? '/var/lib/doorkeeper/door.db';
  if (typeof dbPath !== 'string' || !dbPath) p.push('dbPath: expected a path');

  const h = raw.house;
  let house: Omit<HouseConfig, 'minds'> = { houseMembers: {}, humans: [], excludeChannels: [], guardOverrides: {}, privateChannels: {} };
  if (!isObj(h)) p.push('house: missing');
  else {
    const houseMembers: Record<Snowflake, string> = {};
    if (!isObj(h.houseMembers)) p.push('house.houseMembers: expected {id: name}');
    else for (const [id, name] of Object.entries(h.houseMembers)) {
      if (sf(id, 'house.houseMembers key') && typeof name === 'string' && name) houseMembers[id] = name;
      else p.push(`house.houseMembers.${id}: expected a name`);
    }
    const humans = sfList(h.humans ?? [], 'house.humans');
    for (const id of humans) if (!houseMembers[id]) p.push(`house.humans: ${id} is not in houseMembers`);
    const guardOverrides: HouseConfig['guardOverrides'] = {};
    for (const [id, v] of Object.entries<any>(h.guardOverrides ?? {})) {
      if (!sf(id, 'house.guardOverrides key')) continue;
      const m = v?.maxBotTurns;
      if (m !== null && (typeof m !== 'number' || m < 1)) p.push(`house.guardOverrides.${id}.maxBotTurns: number or null`);
      else guardOverrides[id] = { maxBotTurns: m };
    }
    const privateChannels: HouseConfig['privateChannels'] = {};
    for (const [id, v] of Object.entries<any>(h.privateChannels ?? {})) {
      if (!sf(id, 'house.privateChannels key')) continue;
      const hours = v?.retentionHours;
      if (typeof hours !== 'number' || hours <= 0) p.push(`house.privateChannels.${id}.retentionHours: expected hours > 0`);
      else privateChannels[id] = { retentionHours: hours };
    }
    const guildNames: Record<Snowflake, string> = {};
    for (const [id, name] of Object.entries<any>(h.guildNames ?? {})) {
      if (sf(id, 'house.guildNames key') && typeof name === 'string' && name.trim()) guildNames[id] = name.trim().slice(0, 64);
      else p.push(`house.guildNames.${id}: expected a name`);
    }
    house = { houseMembers, humans, excludeChannels: sfList(h.excludeChannels ?? [], 'house.excludeChannels'), guardOverrides, privateChannels, guildNames };
  }

  const minds: Record<string, MindEntry> = {};
  if (!isObj(raw.minds) || !Object.keys(raw.minds).length) p.push('minds: expected at least one mind');
  else {
    const seenHash = new Map<string, string>();
    for (const [name, m] of Object.entries<any>(raw.minds)) {
      const w = `minds.${name}`;
      if (!MIND_NAME.test(name)) { p.push(`${w}: mind names are lowercase letters, digits, - or _`); continue; }
      if (!isObj(m)) { p.push(`${w}: expected an object`); continue; }
      if (typeof m.tokenFile !== 'string' || !m.tokenFile) p.push(`${w}.tokenFile: expected a path`);
      const hash = String(m.doorKeySha256 ?? ZERO_HASH).toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(hash)) p.push(`${w}.doorKeySha256: expected 64 hex characters`);
      else if (hash !== ZERO_HASH) {
        const other = seenHash.get(hash);
        if (other) p.push(`${w}.doorKeySha256: same key as ${other}`);
        seenHash.set(hash, name);
      }
      let quiet: QuietHours | null = null;
      if (m.quiet != null) {
        const q = m.quiet;
        let tzOk = typeof q.tz === 'string';
        if (tzOk) { try { new Intl.DateTimeFormat('en-GB', { timeZone: q.tz }); } catch { tzOk = false; } }
        if (!HHMM.test(q.from ?? '') || !HHMM.test(q.to ?? '') || !tzOk) p.push(`${w}.quiet: expected {from:"HH:MM", to:"HH:MM", tz:"Area/City"}`);
        else quiet = { from: q.from, to: q.to, tz: q.tz };
      }
      const g = m.guard ?? {};
      const guilds = sfList(m.guilds ?? [], `${w}.guilds`);
      if (!guilds.length) p.push(`${w}.guilds: at least one (the first is the primary guild)`);
      if (m.midTurn !== undefined && typeof m.midTurn !== 'boolean') p.push(`${w}.midTurn: true or false`);
      const rules: MindRules = {
        name,
        botUserId: '',
        botRoleIds: {},
        midTurn: m.midTurn ?? true,
        quiet,
        focusVip: sfList(m.focusVip ?? [], `${w}.focusVip`),
        digestEveryMin: num(m.digestEveryMin, `${w}.digestEveryMin`, 30, 1),
        guard: {
          maxBotTurns: num(g.maxBotTurns, `${w}.guard.maxBotTurns`, 8, 1),
          windowMin: num(g.windowMin, `${w}.guard.windowMin`, 10, 1),
          hourCap: num(g.hourCap, `${w}.guard.hourCap`, 30, 1),
          pauseMin: num(g.pauseMin, `${w}.guard.pauseMin`, 10, 1),
        },
        coalesceMs: num(m.coalesceMs, `${w}.coalesceMs`, 4000, 0),
        maxWaitMs: num(m.maxWaitMs, `${w}.maxWaitMs`, 15000, 0),
        everyoneDelayMs: num(m.everyoneDelayMs, `${w}.everyoneDelayMs`, 0, 0),
        warmThreadHours: num(m.warmThreadHours, `${w}.warmThreadHours`, 2, 0),
        contextLines: num(m.contextLines, `${w}.contextLines`, 8, 0, 50),
        guilds,
      };
      minds[name] = { name, tokenFile: m.tokenFile, doorKeySha256: hash, rules };
    }
  }

  let heartbeat: HeartbeatConfig | null = null;
  if (raw.heartbeat != null) {
    const hb = raw.heartbeat;
    if (!isObj(hb)) p.push('heartbeat: expected an object {url, name, keyFile, everySec}');
    else {
      let urlOk = typeof hb.url === 'string';
      if (urlOk) { try { urlOk = /^https?:$/.test(new URL(hb.url).protocol); } catch { urlOk = false; } }
      if (!urlOk) p.push('heartbeat.url: expected an http(s) URL');
      if (typeof hb.keyFile !== 'string' || !hb.keyFile) p.push('heartbeat.keyFile: expected a path');
      if (hb.name !== undefined && (typeof hb.name !== 'string' || !/^[a-z0-9_-]{1,32}$/.test(hb.name))) p.push('heartbeat.name: expected a short lowercase name');
      const everySec = num(hb.everySec, 'heartbeat.everySec', 300, 10);
      if (urlOk && typeof hb.keyFile === 'string' && hb.keyFile) heartbeat = { url: hb.url, name: hb.name ?? 'doorkeeper', keyFile: hb.keyFile, everySec };
    }
  }

  if (p.length) throw new ConfigError(p);
  return { listen, port, dbPath, house, minds, heartbeat };
}
