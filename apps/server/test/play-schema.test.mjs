import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { checkPlayBatch, resolvePlayEventTime, PLAY_LIMITS } from '../dist/modules/play-analytics/play-schema.js';
import { VECTORS_PATH, renderVectors } from './play-analytics/build-vectors.mjs';

// docs/play-analytics.md "이벤트 형식" — the wire format is stated three times: the hand-written checker the
// ingest route runs (play-schema.ts), the JSON Schema SDK authors read (schema/v1.json) and the hand-written
// expectations in the vectors. This file keeps the three in step.

const here = path.dirname(fileURLToPath(import.meta.url));
const schemaPath = path.join(here, '..', 'src', 'modules', 'play-analytics', 'schema', 'v1.json');
const file = JSON.parse(fs.readFileSync(VECTORS_PATH, 'utf8'));

test('the committed vectors are what the generator writes', () => {
  assert.equal(fs.readFileSync(VECTORS_PATH, 'utf8'), renderVectors(), 'run: node test/play-analytics/build-vectors.mjs');
  assert.ok(file.vectors.length >= 50);
});

test('the checker answers every vector as written', () => {
  for (const vector of file.vectors) {
    const receivedAt = Date.parse(vector.received_at || file.received_at);
    const result = checkPlayBatch(structuredClone(vector.batch), receivedAt);
    const expect = vector.expect;
    if (expect.status !== 200) {
      assert.equal(result.ok, false, vector.name);
      assert.deepEqual(
        { status: result.status, code: result.code, ...(result.field ? { field: result.field } : {}) },
        expect, vector.name);
      continue;
    }
    assert.equal(result.ok, true, `${vector.name}: ${JSON.stringify(result)}`);
    assert.deepEqual(result.events.map(event => event.i), expect.accepted, `${vector.name}: accepted`);
    assert.deepEqual(result.rejected, expect.rejected, `${vector.name}: rejected`);
    assert.deepEqual(result.warnings, expect.warnings, `${vector.name}: warnings`);
    for (const [i, at] of Object.entries(expect.event_time || {})) {
      const event = result.events.find(item => item.i === Number(i));
      assert.equal(new Date(event.eventTime).toISOString(), at, `${vector.name}: event_time[${i}]`);
    }
  }
});

test('v1.json accepts and refuses the same bodies, except where only a cross-field rule applies', () => {
  const require = createRequire(import.meta.url);
  const Ajv2020 = require('ajv/dist/2020').default;
  const validate = new Ajv2020({ strict: false, allErrors: false }).compile(JSON.parse(fs.readFileSync(schemaPath, 'utf8')));
  for (const vector of file.vectors) {
    assert.equal(validate(vector.batch), vector.json_schema, `${vector.name}: ${JSON.stringify(validate.errors?.[0])}`);
    // A body the JSON Schema refuses must never be fully accepted by the checker.
    if (!vector.json_schema) {
      const result = checkPlayBatch(structuredClone(vector.batch), Date.parse(vector.received_at || file.received_at));
      assert.ok(!result.ok || result.rejected.length > 0, vector.name);
    }
  }
});

test('only named properties survive the checker', () => {
  const batch = structuredClone(file.vectors.find(vector => vector.name === 'full_session').batch);
  batch.events[0].player_name = 'someone';
  batch.events[0].platform.hostname = 'DESKTOP-1';
  batch.events[0].build.path = 'C:/Users/someone/game';
  const result = checkPlayBatch(batch, Date.parse(file.received_at));
  assert.equal(result.ok, true);
  assert.equal(result.events.length, batch.events.length);
  const text = JSON.stringify(result.events);
  for (const leaked of ['someone', 'DESKTOP-1']) assert.ok(!text.includes(leaked), leaked);
  // A parsed body can carry an own "__proto__" key; it is not an attrs key, so the event is refused.
  const hostile = JSON.parse(JSON.stringify(batch).replace('"depth":120.5', '"__proto__":{"polluted":true},"depth":120.5'));
  const refused = checkPlayBatch(hostile, Date.parse(file.received_at));
  assert.deepEqual(refused.rejected, [{ i: 5, code: 'bad_field', field: 'attrs.__proto__' }]);
  assert.equal({}.polluted, undefined);
  assert.deepEqual(Object.keys(result.envelope).sort(), ['app', 'batch', 'install', 'key', 'sdk', 'sentAt', 'source']);
});

test('event time follows the gap between sent_at and t, inside the accepted window', () => {
  const received = Date.parse('2026-12-24T10:00:00.000Z');
  const sent = Date.parse('2031-01-01T00:00:00.000Z');
  assert.equal(resolvePlayEventTime(sent, sent - 90_000, received), received - 90_000);
  assert.equal(resolvePlayEventTime(sent, sent, received), received);
  assert.equal(resolvePlayEventTime(sent, sent + PLAY_LIMITS.futureWindowMs, received), received);
  assert.equal(resolvePlayEventTime(sent, sent + PLAY_LIMITS.futureWindowMs + 1, received), null);
  assert.equal(resolvePlayEventTime(sent, sent - PLAY_LIMITS.pastWindowMs, received), received - PLAY_LIMITS.pastWindowMs);
  assert.equal(resolvePlayEventTime(sent, sent - PLAY_LIMITS.pastWindowMs - 1, received), null);
});

test('the limits in v1.json are the limits the server enforces', () => {
  const limits = JSON.parse(fs.readFileSync(schemaPath, 'utf8'))['x-limits'];
  assert.deepEqual(limits, {
    body_bytes: PLAY_LIMITS.bodyBytes,
    body_bytes_inflated: PLAY_LIMITS.bodyBytesInflated,
    events_per_batch: PLAY_LIMITS.eventsPerBatch,
    sessions_per_batch: PLAY_LIMITS.sessionsPerBatch,
    stored_events_per_session: PLAY_LIMITS.storedEventsPerSession,
    json_depth: PLAY_LIMITS.jsonDepth,
    clock_tolerance_ms: PLAY_LIMITS.clockToleranceMs,
    accept_window: { past_days: PLAY_LIMITS.pastWindowMs / 86_400_000, future_minutes: PLAY_LIMITS.futureWindowMs / 60_000 },
  });
});
