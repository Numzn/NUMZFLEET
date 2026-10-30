/**
 * Which tracker counter readings may advance a vehicle's mileage.
 *
 * `acceptCounterReading(state, reading)` is pure and is the single rule set behind the ingest, the live
 * odometer and the daily ledger, so cumulative and daily mileage are derived from the SAME accepted
 * evidence. Readings arrive in ARRIVAL order (Traccar's position id order), which is the order its
 * cumulative totalDistance is computed in.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ACCEPTANCE,
  startCounterState,
  acceptCounterReading,
  plausibleStepKm,
  replay,
} from './acceptedCounter.js';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const T0 = Date.parse('2026-10-16T06:00:00Z');

/** A reading: counter in km, `m` minutes after T0. */
const at = (rawKm, m, extra = {}) => ({ rawKm, fixMs: T0 + m * MIN, positionId: extra.positionId ?? Math.round(m * 1000 + rawKm), attribute: 'totalDistance', ...extra });
const fresh = (rawKm = 1000, m = 0) => startCounterState(at(rawKm, m));
const run = (state, readings) => replay(state, readings);
const kinds = (result) => result.events.map((e) => e.type);
const sumKm = (result) => result.increments.reduce((a, i) => a + i.km, 0);

test('a tracker\'s first reading starts the accepted counter at that reading', () => {
  const s = fresh(80000, 0);
  assert.equal(s.acceptedKm, 80000);
  assert.equal(s.rawKm, 80000);
  assert.equal(s.pending, null);
});

test('ordinary driving is accepted, and every accepted kilometre is accounted for as an increment', () => {
  const r = run(fresh(1000), [at(1001.2, 1), at(1003.0, 2), at(1010.5, 8)]);
  assert.equal(r.state.acceptedKm, 1010.5);
  assert.deepEqual(r.increments.map((i) => Number(i.km.toFixed(1))), [1.2, 1.8, 7.5]);
  assert.equal(Number(sumKm(r).toFixed(1)), 10.5);
  assert.deepEqual(kinds(r), []);
});

test('duplicate telemetry is ignored: same position again, or the same counter at an older time', () => {
  const s = fresh(1000);
  const first = acceptCounterReading(s, at(1002, 5));
  const again = acceptCounterReading(first.state, at(1002, 5));
  assert.equal(again.state.acceptedKm, 1002);
  assert.deepEqual(again.increments, []);
  assert.deepEqual(kinds(again), ['duplicate']);
  const older = acceptCounterReading(first.state, at(1002, 3));
  assert.deepEqual(kinds(older), ['duplicate']);
});

test('a stationary tracker\'s tiny wobble neither adds nor subtracts distance', () => {
  const r = run(fresh(1000), [at(1000.02, 1), at(999.98, 2), at(1000.01, 3)]);
  assert.equal(r.state.acceptedKm, 1000.02, 'the high-water mark is kept; the wobble down is ignored');
  assert.ok(sumKm(r) <= 0.03);
  assert.deepEqual(kinds(r), []);
});

test('readings with no counter are ignored, never treated as zero', () => {
  for (const rawKm of [null, undefined, NaN, -5]) {
    const result = acceptCounterReading(fresh(1000), at(rawKm, 1));
    assert.equal(result.state.acceptedKm, 1000);
    assert.deepEqual(kinds(result), ['ignored']);
  }
});

test('the distance a tracker could plausibly cover grows with the time between readings, capped per day', () => {
  assert.ok(plausibleStepKm(1 * MIN) < 5, 'a minute: a few km at most');
  assert.ok(plausibleStepKm(1 * HOUR) >= 150 && plausibleStepKm(1 * HOUR) < 200);
  assert.ok(plausibleStepKm(10 * 24 * HOUR) <= 10 * ACCEPTANCE.MAX_KM_PER_DAY + 5, 'never more than a plausible day\'s driving per day');
});

test('a plausible increase after a long silence is accepted, and marked as a span rather than a continuous drive', () => {
  const r = run(fresh(1000), [at(1130, 6 * 60)]); // 130 km after six hours without a report
  assert.equal(r.state.acceptedKm, 1130);
  assert.equal(r.increments.length, 1);
  assert.equal(r.increments[0].kind, 'span', 'its day attribution is unknown');
  assert.equal(r.increments[0].km, 130);
  assert.deepEqual(kinds(r), ['gap']);
});

test('a continuous drive is kept as continuous increments with their time intervals', () => {
  const r = run(fresh(1000), [at(1005, 10)]);
  assert.equal(r.increments[0].kind, 'continuous');
  assert.equal(r.increments[0].toMs - r.increments[0].fromMs, 10 * MIN);
});

test('an impossible jump is quarantined: the accepted counter does not move', () => {
  const r = run(fresh(1000), [at(1900, 5)]); // 900 km in five minutes
  assert.equal(r.state.acceptedKm, 1000);
  assert.deepEqual(r.increments, []);
  assert.deepEqual(kinds(r), ['quarantined']);
  assert.equal(r.events[0].reason, 'jump');
  assert.equal(r.events[0].jumpKm, 900);
  assert.ok(r.state.pending, 'remembered, so it can be recovered from');
});

test('a one-off spike is discarded when the counter returns to its old level, and adds NO distance', () => {
  const r = run(fresh(1000), [at(1001, 1), at(1900, 2), at(1002, 3), at(1004, 4)]);
  assert.equal(r.state.acceptedKm, 1004, 'ordinary driving continued; the 900 km spike never counted');
  assert.deepEqual(kinds(r), ['quarantined', 'spike_discarded']);
  assert.equal(Number(sumKm(r).toFixed(1)), 4);
  assert.equal(r.state.pending, null);
});

test('a lasting level shift is accepted only after consistent readings, WITHOUT counting the jump itself', () => {
  // counter reprogrammed +9,000 km; the vehicle then drives 3 km at the new level
  const r = run(fresh(1000), [at(10000, 1), at(10001, 2), at(10002, 3), at(10003, 4)]);
  const shift = r.events.find((e) => e.type === 'level_shift_accepted');
  assert.ok(shift, kinds(r).join(','));
  assert.equal(shift.jumpKm, 9000);
  assert.equal(r.state.acceptedKm, 1003, 'only the 3 km driven at the new level, not 9,000');
  assert.equal(Number(sumKm(r).toFixed(1)), 3);
  assert.equal(r.state.rawKm, 10003);
  assert.equal(r.state.pending, null);
});

test('until the shift is confirmed the mileage holds, flagged as quarantined', () => {
  const r = run(fresh(1000), [at(10000, 1), at(10001, 2)]);
  assert.equal(r.state.acceptedKm, 1000);
  assert.ok(r.state.pending);
  assert.equal(r.state.pending.readings.length, 2);
});

test('a counter reset is quarantined, then accepted as a reset: the mileage CONTINUES, it neither drops nor freezes', () => {
  const r = run(fresh(80000), [at(80010, 10), at(0, 20), at(2, 30), at(5, 40), at(9, 50)]);
  assert.equal(r.events.find((e) => e.type === 'quarantined').reason, 'reset');
  const reset = r.events.find((e) => e.type === 'reset_accepted');
  assert.ok(reset, kinds(r).join(','));
  assert.equal(reset.unobserved, true, 'the distance between the last old reading and the first new one is unknown');
  // accepted: 10 km before the reset, then the 2 + 3 + 4 km driven after it (0 -> 2 -> 5 -> 9)
  assert.equal(r.state.acceptedKm, 80010 + 9);
  assert.equal(Number(sumKm(r).toFixed(1)), 19);
});

test('a reset to a non-zero value (tracker swapped, lifetime counter) is handled the same way', () => {
  const r = run(fresh(80000), [at(500, 10), at(502, 20), at(504, 30)]);
  assert.ok(r.events.find((e) => e.type === 'reset_accepted'));
  assert.equal(r.state.acceptedKm, 80000 + 4);
});

test('a 16-bit counter rollover is recognised, not mistaken for a reset', () => {
  const r = run(fresh(65530), [at(2, 10)]); // 65,536 modulus: 6 km driven across the wrap
  assert.equal(r.state.acceptedKm, 65536 + 2);
  assert.deepEqual(kinds(r), ['rollover']);
  assert.equal(Number(sumKm(r).toFixed(1)), 8);
});

test('a decrease that only LOOKS like a rollover is not accepted as one', () => {
  const r = run(fresh(65530), [at(40000, 10)]); // not a wrap: the implied increment is absurd
  assert.equal(r.state.acceptedKm, 65530);
  assert.equal(r.events[0].reason, 'reset');
});

test('a reading x1000 out of scale is corrected and flagged when the corrected value is plausible', () => {
  const r = run(fresh(5000), [at(5005000, 5)]); // metres reported where km were expected
  assert.equal(r.state.acceptedKm, 5005);
  assert.deepEqual(kinds(r), ['unit_corrected']);
});

test('a late position (older fix time than the watermark) never advances the accepted counter', () => {
  // its counter belongs to an earlier moment of a different delivery stream: it cannot be compared with the live counter
  const r = run(fresh(1000, 20), [at(1004, 10)]);
  assert.equal(r.state.acceptedKm, 1000);
  assert.equal(r.state.rawKm, 1000, 'the live watermark is untouched');
  assert.equal(r.state.fixMs, T0 + 20 * MIN);
  assert.deepEqual(r.increments, []);
  assert.deepEqual(kinds(r), ['late_deferred']);
});

test('a flapping counter never gets accepted', () => {
  const r = run(fresh(1000), [at(5000, 1), at(9000, 2), at(2000, 3), at(7000, 4), at(300, 5)]);
  assert.equal(r.state.acceptedKm, 1000);
  assert.equal(r.events.length, 5, 'every inconsistent reading is reported');
  assert.ok(r.events.every((e) => e.type === 'quarantined'));
  assert.equal(r.state.pending.readings.length, 1, 'each inconsistent reading restarts the pending level instead of building on the last');
});

test('INVARIANT: the accepted counter always equals the start plus the sum of the accepted increments', () => {
  // a long, deterministic mix of driving, spikes, resets, level shifts, rollovers and gaps
  let seed = 12345;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
  let raw = 20000;
  let m = 0;
  let state = fresh(raw);
  const startKm = state.acceptedKm;
  let total = 0;
  for (let i = 0; i < 3000; i += 1) {
    m += 1 + Math.floor(rnd() * 20);
    const roll = rnd();
    if (roll < 0.9) raw += rnd() * 3;
    else if (roll < 0.94) raw += 500 + rnd() * 5000; // jump
    else if (roll < 0.97) raw = rnd() * 100; // reset
    else if (roll < 0.985) m += 600; // long silence
    const r = acceptCounterReading(state, at(Number(raw.toFixed(3)), m, { positionId: i + 10 }));
    state = r.state;
    total += r.increments.reduce((a, inc) => a + inc.km, 0);
    assert.ok(Math.abs((state.acceptedKm - startKm) - total) < 1e-6, `step ${i}: ${state.acceptedKm - startKm} vs ${total}`);
  }
});

test('INVARIANT: no accepted increment ever exceeds what the elapsed time could physically allow', () => {
  let state = fresh(1000);
  let m = 0;
  const jumps = [3, 400, 12, 900, 1, 2500, 7, 60, 0.5, 300];
  for (const j of jumps) {
    m += 5;
    const r = acceptCounterReading(state, at(state.rawKm + j, m));
    state = r.state;
    for (const inc of r.increments) assert.ok(inc.km <= plausibleStepKm(Math.max(inc.toMs - inc.fromMs, 0)) + 1e-9);
  }
});

test('the state survives serialisation: stopping and resuming gives exactly the same result as one pass', () => {
  const readings = [at(1001, 1), at(9000, 2), at(9001, 3), at(9003, 4), at(9004, 5), at(9010, 20), at(5, 40), at(8, 50), at(9, 60), at(12, 70)];
  const whole = run(fresh(1000), readings);
  const first = run(fresh(1000), readings.slice(0, 3));
  const resumed = run(JSON.parse(JSON.stringify(first.state)), readings.slice(3));
  assert.deepEqual(resumed.state, whole.state);
  assert.equal(Number((sumKm(first) + sumKm(resumed)).toFixed(6)), Number(sumKm(whole).toFixed(6)));
});

test('the rules are deterministic and do not mutate their input', () => {
  const s = fresh(1000);
  const frozen = JSON.stringify(s);
  const a = acceptCounterReading(s, at(1003, 3));
  const b = acceptCounterReading(s, at(1003, 3));
  assert.deepEqual(a, b);
  assert.equal(JSON.stringify(s), frozen);
});

// ---------------------------------------------------------------------------------------------------------------
// Backlog delivery (Honda Fit, 2026-10-25): a tracker that was offline flushes stored positions while live ones
// keep arriving. Traccar computes totalDistance in arrival order, so a stored position carries the live counter
// plus the distance between the two places -- a phantom step every time the delivery switches stream.
// ---------------------------------------------------------------------------------------------------------------

/** Live positions of a drive plus stored positions from an earlier day that arrive interleaved with them. */
function interleavedBacklog({ liveCount = 30, phantomKm = 4.7 } = {}) {
  const readings = [];
  let live = 1000;
  for (let i = 0; i < liveCount; i += 1) {
    live += 0.01;
    readings.push(at(live, 600 + i / 6, { positionId: 1000 + i * 2 }));
    // a stored position from minutes before the outage, carrying the live total plus the phantom step
    readings.push(at(live + phantomKm, -300 + i / 6, { positionId: 1001 + i * 2 }));
  }
  return { readings, liveKm: live };
}

test('BACKLOG: interleaved stored positions add no distance -- the accepted counter follows the live stream only', () => {
  const { readings, liveKm } = interleavedBacklog();
  const r = run(fresh(1000, 590), readings);
  assert.ok(Math.abs(r.state.acceptedKm - liveKm) < 1e-6, `accepted ${r.state.acceptedKm} should equal live ${liveKm}`);
  assert.ok(!kinds(r).includes('quarantined'), 'a late reading must not even be suspected as a reset');
  assert.ok(!kinds(r).includes('reset_accepted'));
  assert.equal(kinds(r).filter((k) => k === 'late_deferred').length, 30);
});

test('BACKLOG: the old behaviour (phantom steps counted as distance) cannot come back for any phantom size or order', () => {
  for (const phantomKm of [0.3, 4.7, 9.1, 40, 400]) {
    const { readings, liveKm } = interleavedBacklog({ phantomKm, liveCount: 40 });
    const r = run(fresh(1000, 590), readings);
    assert.ok(Math.abs(r.state.acceptedKm - liveKm) < 1e-6, `phantom ${phantomKm}`);
    assert.ok(Math.abs(sumKm(r) - (liveKm - 1000)) < 1e-6);
  }
});

test('DUPLICATES: redelivering the same messages, live or stored, changes nothing', () => {
  const { readings, liveKm } = interleavedBacklog();
  const once = run(fresh(1000, 590), readings);
  const twice = run(once.state, readings);
  assert.equal(twice.state.acceptedKm, once.state.acceptedKm);
  assert.deepEqual(twice.increments, []);
  assert.ok(Math.abs(twice.state.acceptedKm - liveKm) < 1e-6);
});

test('RECONNECTION: the first live reading after an outage is counted once as a span, and the stored backlog adds nothing', () => {
  const offlineFrom = 0;
  const back = 3 * 24 * 60; // three days later, in minutes
  const r = run(fresh(1750.5, offlineFrom), [
    at(1755.2, back, { positionId: 10 }), // first live fix: moved 4.7 km since the last position before the outage
    at(1760.0, 5, { positionId: 11 }), // stored fix from day 0 arriving now: phantom
    at(1755.3, back + 0.1, { positionId: 12 }),
    at(1760.1, 10, { positionId: 13 }),
    at(1755.4, back + 0.2, { positionId: 14 }),
  ]);
  assert.ok(Math.abs(r.state.acceptedKm - 1755.4) < 1e-6);
  const span = r.increments.filter((i) => i.kind === 'span');
  assert.equal(span.length, 1);
  assert.ok(Math.abs(span[0].km - 4.7) < 1e-6);
});

test('GENUINE RESET: a counter that really drops to near zero is still accepted after confirmation, and mileage continues', () => {
  const r = run(fresh(80000, 0), [at(0, 1), at(0.3, 2), at(0.9, 3), at(1.6, 4)]);
  assert.ok(kinds(r).includes('reset_accepted'));
  assert.equal(r.state.pending, null);
  assert.ok(r.state.acceptedKm > 80000, 'mileage continues upward from where it was');
  assert.ok(Math.abs(r.state.acceptedKm - (80000 + 1.6 - 0)) < 1.1, 'only the km driven after the new level was taken count');
});

test('GENUINE RESET: a replaced tracker whose counter restarts at a lower non-zero value is accepted too', () => {
  const r = run(fresh(52000, 0), [at(31000, 1), at(31000.4, 2), at(31001.1, 3)]);
  assert.ok(kinds(r).includes('reset_accepted'));
  assert.ok(r.state.acceptedKm >= 52000 && r.state.acceptedKm < 52003);
});

test('MINOR DIP: a small downward step is out-of-order disorder, not a reset -- the high-water mark stands and nothing is counted', () => {
  const r = run(fresh(1755, 0), [at(1750.3, 1), at(1750.4, 2), at(1750.5, 3), at(1750.6, 4)]);
  assert.equal(r.state.acceptedKm, 1755);
  assert.deepEqual(r.increments, []);
  assert.ok(!kinds(r).includes('quarantined'));
  assert.ok(!kinds(r).includes('reset_accepted'));
  assert.ok(kinds(r).every((k) => k === 'dip_held'));
});

test('MINOR DIP: once the counter climbs back past the old high-water mark, only the NEW distance is counted', () => {
  const r = run(fresh(1755, 0), [at(1750, 1), at(1754, 2), at(1757, 3)]);
  assert.ok(Math.abs(r.state.acceptedKm - 1757) < 1e-6);
  assert.ok(Math.abs(sumKm(r) - 2) < 1e-6);
});

test('CONSERVATION: two delivery levels alternating in fix order can never add more than the net rise of the counter', () => {
  const readings = [];
  for (let i = 0; i < 60; i += 1) readings.push(at(i % 2 ? 1004.7 : 1000, i * 10, { positionId: 5000 + i })); // sawtooth, fixes ascending
  const r = run(fresh(1000, -1), readings);
  assert.ok(r.state.acceptedKm <= 1004.7 + 1e-6, `accepted ${r.state.acceptedKm}`);
  assert.ok(sumKm(r) <= 4.7 + 1e-6);
});

test('FUTURE FIX: a position stamped in the future is held out and cannot freeze every later reading as "late"', () => {
  const now = T0 + 60 * MIN;
  const s = fresh(1000, 0);
  const bad = acceptCounterReading(s, at(1001, 59 + 5 * 365 * 24 * 60, { positionId: 1 }), { nowMs: now });
  assert.equal(bad.state.fixMs, s.fixMs, 'the watermark time does not jump into the future');
  assert.deepEqual(bad.events.map((e) => e.type), ['ignored']);
  const next = acceptCounterReading(bad.state, at(1002, 30, { positionId: 2 }), { nowMs: now });
  assert.equal(next.state.acceptedKm, 1002);
});

test('FUTURE FIX: a state whose watermark time was already pushed into the future recovers once readings resume', () => {
  const now = T0 + 60 * MIN;
  const poisoned = { ...fresh(1000, 0), fixMs: now + 400 * 24 * HOUR };
  const r = acceptCounterReading(poisoned, at(1001, 30, { positionId: 2 }), { nowMs: now });
  assert.equal(r.state.acceptedKm, 1001);
  assert.ok(r.state.fixMs <= now + 10 * MIN);
});
