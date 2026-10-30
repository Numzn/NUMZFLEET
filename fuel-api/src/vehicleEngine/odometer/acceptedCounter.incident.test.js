/**
 * The 2026-10-25 Honda Fit incident, replayed from the real Traccar positions (id, fix time, totalDistance only;
 * no coordinates). A tracker that had been offline for three days flushed its stored positions while live ones kept
 * arriving, so Traccar's arrival-order totalDistance alternated between two delivery streams 4.7 km apart.
 * The old rules counted the phantom step on every switch and inflated the odometer; the live stream itself moved 32 km.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startCounterState, acceptCounterReading, replay } from './acceptedCounter.js';
import { splitIncrementByLocalDay } from '../readings/acceptedReadings.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(fs.readFileSync(path.join(here, '__fixtures__', 'honda-fit-2026-10-25-backlog.json'), 'utf8'));
const readings = fixture.rows.map(([id, fix, , km]) => ({ positionId: id, fixMs: Date.parse(fix), rawKm: km }));

/** The live stream: every position whose fix is not older than something already delivered. */
function liveStream(all) {
  let max = -Infinity;
  return all.filter((r) => {
    if (r.fixMs < max) return false;
    max = r.fixMs;
    return true;
  });
}

const start = () => startCounterState(readings[0]);
const rest = readings.slice(1);
const liveDeltaKm = (() => {
  const live = liveStream(readings);
  return live.at(-1).rawKm - live[0].rawKm;
})();

test('INCIDENT: the fixture really is an interleaving of a live stream and stored positions', () => {
  assert.equal(readings.length, 2378);
  const late = readings.length - liveStream(readings).length;
  assert.ok(late > 900, `expected a large stored backlog, got ${late}`);
  assert.ok(liveDeltaKm > 30 && liveDeltaKm < 35, `the live stream moved about 32 km, not ${liveDeltaKm}`);
});

test('INCIDENT: the accepted counter moves exactly as far as the live stream -- no phantom kilometres, no resets', () => {
  const r = replay(start(), rest);
  assert.ok(Math.abs(r.state.acceptedKm - readings[0].rawKm - liveDeltaKm) < 1e-6,
    `accepted moved ${(r.state.acceptedKm - readings[0].rawKm).toFixed(2)} km, live moved ${liveDeltaKm.toFixed(2)} km`);
  const types = new Set(r.events.map((e) => e.type));
  assert.ok(!types.has('quarantined') && !types.has('reset_accepted') && !types.has('spike_discarded'));
  assert.equal(r.state.pending, null);
});

test('INCIDENT: ingesting in 1000-position batches (as production does) gives the same answer as one pass', () => {
  let state = start();
  const increments = [];
  for (let i = 0; i < rest.length; i += 1000) {
    const batch = replay(JSON.parse(JSON.stringify(state)), rest.slice(i, i + 1000)); // state is persisted between batches
    state = batch.state;
    increments.push(...batch.increments);
  }
  const whole = replay(start(), rest);
  assert.equal(state.acceptedKm, whole.state.acceptedKm);
  assert.equal(increments.length, whole.increments.length);
});

test('INCIDENT: daily and cumulative mileage reconcile -- the days add up to the accepted counter, to the micro-km', () => {
  const r = replay(start(), rest);
  const cumulative = r.state.acceptedKm - readings[0].rawKm;
  const days = new Map();
  for (const inc of r.increments) {
    for (const part of splitIncrementByLocalDay(inc)) {
      days.set(part.localDate, (days.get(part.localDate) ?? 0) + part.confirmedKm + part.unattributedKm);
    }
  }
  const ledger = [...days.values()].reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(ledger - cumulative) < 1e-6, `ledger ${ledger} vs cumulative ${cumulative}`);
  // the outage's first live fix is the only span: 4.7 km that cannot be placed on a day, and it is reported as such
  const spans = r.increments.filter((i) => i.kind === 'span');
  assert.equal(spans.length, 1);
  assert.ok(spans[0].km > 4 && spans[0].km < 5);
});

test('INCIDENT: delivering the whole feed a second time (duplicate messages) changes nothing', () => {
  const first = replay(start(), rest);
  const again = replay(first.state, rest);
  assert.equal(again.state.acceptedKm, first.state.acceptedKm);
  assert.deepEqual(again.increments, []);
});

test('INCIDENT: setting the backlog aside never alters the raw readings (they remain available for reconstruction)', () => {
  const before = JSON.stringify(readings);
  replay(start(), rest);
  assert.equal(JSON.stringify(readings), before);
});

test('INCIDENT: a genuine reset right after the flush is still recognised', () => {
  const r0 = replay(start(), rest);
  const last = readings.at(-1);
  const tail = [0, 0.4, 1.1, 1.9].map((km, i) => ({ positionId: 900000 + i, fixMs: last.fixMs + (i + 1) * 60_000, rawKm: km }));
  const r = replay(r0.state, tail);
  assert.ok(r.events.some((e) => e.type === 'reset_accepted'));
  assert.ok(r.state.acceptedKm > r0.state.acceptedKm);
});

test('HISTORY: nothing in the backend writes to Traccar position tables', () => {
  const root = path.join(here, '..', '..');
  const offenders = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (entry.name !== 'node_modules') walk(full); continue; }
      if (!entry.name.endsWith('.js') || entry.name.endsWith('.test.js')) continue;
      const text = fs.readFileSync(full, 'utf8');
      if (/\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM|TRUNCATE(\s+TABLE)?)\s+`?tc_positions\b/i.test(text)) offenders.push(full);
    }
  };
  walk(root);
  assert.deepEqual(offenders, []);
});
