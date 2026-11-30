import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ConfigError, parseConfig } from '../../src/core/config.js';

const example = () => JSON.parse(readFileSync(new URL('../../../deploy/config.example.json', import.meta.url), 'utf8'));

test('the shipped example config validates, with defaults filled in', () => {
  const c = parseConfig(example());
  assert.equal(c.port, 8780);
  assert.deepEqual(Object.keys(c.minds), ['lantern', 'pebble', 'kettle']);
  const f = c.minds.lantern.rules, s = c.minds.pebble.rules;
  assert.deepEqual(f.guard, { maxBotTurns: 8, windowMin: 10, hourCap: 30, pauseMin: 10 });
  assert.equal(f.coalesceMs, 4000); assert.equal(f.maxWaitMs, 15000); assert.equal(f.digestEveryMin, 30);
  assert.equal(f.midTurn, true); assert.equal(s.midTurn, false);
  assert.equal(f.quiet?.tz, 'Europe/London'); assert.equal(s.quiet, null);
  assert.equal(s.everyoneDelayMs, 20000);
  assert.equal(c.house.privateChannels['1000000000000000302'].retentionHours, 24);
  assert.equal(c.house.guardOverrides['1000000000000000302'].maxBotTurns, null);
});

test('problems are all listed in one error', () => {
  const bad = example();
  bad.port = 99999;
  bad.minds.lantern.guilds = [];
  bad.minds.pebble.doorKeySha256 = 'abc';
  bad.minds.kettle.quiet = { from: '25:00', to: '07:00', tz: 'Mars/Base' };
  assert.throws(() => parseConfig(bad), (e: any) => {
    assert.ok(e instanceof ConfigError);
    for (const frag of ['port', 'minds.lantern.guilds', 'minds.pebble.doorKeySha256', 'minds.kettle.quiet']) assert.ok(e.message.includes(frag), frag);
    return true;
  });
});

test('two minds may not share a door key', () => {
  const bad = example();
  bad.minds.lantern.doorKeySha256 = bad.minds.pebble.doorKeySha256 = 'a'.repeat(64);
  assert.throws(() => parseConfig(bad), /same key/);
});
