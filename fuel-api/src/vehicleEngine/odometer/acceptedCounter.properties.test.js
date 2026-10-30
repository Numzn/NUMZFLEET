/**
 * Properties and boundaries of the acceptance rules, checked over many seeded random scenarios rather than a few
 * hand-picked ones. The oracle in every case is computed WITHOUT the engine: the distance a clean drive really
 * covers is the rise of its own counter, which the generator knows by construction.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ACCEPTANCE, startCounterState, acceptCounterReading, replay, minorDipKm,
} from './acceptedCounter.js';

const MIN = 60_000;
const T0 = Date.parse('2026-10-20T06:00:00Z');

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A clean drive: strictly ascending fix times, a counter that only rises, speeds well under the limit. */
function cleanDrive(rand, { n = 120, startKm = 1000, idBase = 1 } = {}) {
  const readings = [];
  let km = startKm;
  let ms = T0;
  for (let i = 0; i < n; i += 1) {
    const dtMs = (rand() < 0.1 ? 10 + rand() * 40 : 0.1 + rand() * 1.5) * MIN; // mostly seconds-to-minutes, sometimes up to 50 min
    ms += Math.max(1000, Math.round(dtMs));
    const speed = rand() < 0.3 ? 0 : 20 + rand() * 80; // km/h
    km = Number((km + (speed * dtMs) / 3_600_000).toFixed(3));
    readings.push({ rawKm: km, fixMs: ms, positionId: idBase + i });
  }
  return readings;
}

const shuffle = (rand, items) => {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};
/** Local disorder: every item moves at most `window` places. */
const jostle = (rand, items, window) => {
  const keyed = items.map((r, i) => ({ r, k: i + rand() * window }));
  return keyed.sort((x, y) => x.k - y.k).map((x) => x.r);
};
const sum = (r) => r.increments.reduce((a, i) => a + i.km, 0);
const types = (r) => r.events.map((e) => e.type);
const base = (reading) => startCounterState({ ...reading, positionId: 0 });
const NOW = T0 + 30 * 24 * 60 * MIN;

test('PROPERTY: the same messages delivered again, immediately or later, never count distance twice (200 scenarios)', () => {
  for (let seed = 1; seed <= 200; seed += 1) {
    const rand = rng(seed);
    const [first, ...drive] = cleanDrive(rand, { n: 60 });
    const once = replay(base(first), drive, { nowMs: NOW });
    // every message duplicated in place
    const doubled = replay(base(first), drive.flatMap((r) => [r, { ...r }]), { nowMs: NOW });
    assert.equal(doubled.state.acceptedKm, once.state.acceptedKm, `seed ${seed}: adjacent duplicates`);
    // the whole feed delivered a second time
    const twice = replay(once.state, drive, { nowMs: NOW });
    assert.equal(twice.state.acceptedKm, once.state.acceptedKm, `seed ${seed}: full redelivery`);
    assert.deepEqual(twice.increments, [], `seed ${seed}`);
    // random earlier messages re-sent in the middle of the feed
    const resent = [];
    drive.forEach((r, i) => { resent.push(r); if (i > 3 && rand() < 0.4) resent.push(drive[Math.floor(rand() * i)]); });
    const mixed = replay(base(first), resent, { nowMs: NOW });
    assert.equal(mixed.state.acceptedKm, once.state.acceptedKm, `seed ${seed}: scattered re-sends`);
  }
});

test('PROPERTY: delayed historical positions -- whatever their counter -- cannot raise the live odometer (200 scenarios)', () => {
  for (let seed = 1; seed <= 200; seed += 1) {
    const rand = rng(1000 + seed);
    const [first, ...drive] = cleanDrive(rand, { n: 80 });
    const clean = replay(base(first), drive, { nowMs: NOW });

    const withBacklog = [];
    let watermarkFix = first.fixMs;
    let id = 100000;
    for (const r of drive) {
      withBacklog.push(r);
      watermarkFix = Math.max(watermarkFix, r.fixMs);
      while (rand() < 0.6) {
        // a stored position from before the watermark, carrying a counter above, below or far away from the live one
        const counter = [r.rawKm + rand() * 20, r.rawKm - rand() * 20, rand() * 1e6, 0][Math.floor(rand() * 4)];
        withBacklog.push({ rawKm: Number(counter.toFixed(3)), fixMs: watermarkFix - 1 - Math.floor(rand() * 5 * 24 * 60 * MIN), positionId: id += 1 });
      }
    }
    const result = replay(base(first), withBacklog, { nowMs: NOW });
    assert.equal(result.state.acceptedKm, clean.state.acceptedKm, `seed ${seed}`);
    assert.equal(result.state.rawKm, clean.state.rawKm, `seed ${seed}: the live watermark is untouched`);
    assert.ok(!types(result).includes('quarantined') && !types(result).includes('reset_accepted'), `seed ${seed}: no false reset`);
    // every stored position is accounted for as set aside (a stored copy of the live counter is classed a duplicate)
    assert.equal(types(result).filter((t) => t === 'late_deferred' || t === 'duplicate').length, withBacklog.length - drive.length, `seed ${seed}`);
  }
});

test('PROPERTY: the same valid positions delivered in any arrival order end on the same live mileage -- the rise of the counter (300 scenarios)', () => {
  for (let seed = 1; seed <= 300; seed += 1) {
    const rand = rng(5000 + seed);
    const [first, ...drive] = cleanDrive(rand, { n: 100 });
    const truth = drive.at(-1).rawKm - first.rawKm; // the oracle: no engine involved
    const orders = {
      inOrder: drive,
      jostled: jostle(rand, drive, 4),
      veryJostled: jostle(rand, drive, 25),
      shuffled: shuffle(rand, drive),
      reversed: [...drive].reverse(),
    };
    for (const [name, order] of Object.entries(orders)) {
      const r = replay(base(first), order, { nowMs: NOW });
      assert.ok(Math.abs(r.state.acceptedKm - first.rawKm - truth) < 1e-6, `seed ${seed} ${name}: accepted ${r.state.acceptedKm - first.rawKm} vs ${truth}`);
      assert.ok(Math.abs(sum(r) - truth) < 1e-6, `seed ${seed} ${name}: increments`);
      assert.ok(!types(r).includes('quarantined'), `seed ${seed} ${name}: clean data is never suspected`);
    }
  }
});

test('PROPERTY: a future-dated position can neither advance nor corrupt the watermark (200 scenarios)', () => {
  for (let seed = 1; seed <= 200; seed += 1) {
    const rand = rng(9000 + seed);
    const [first, ...drive] = cleanDrive(rand, { n: 60 });
    const now = drive.at(-1).fixMs + 60 * MIN;
    const clean = replay(base(first), drive, { nowMs: now });
    const poisoned = [];
    let id = 700000;
    for (const r of drive) {
      poisoned.push(r);
      if (rand() < 0.3) {
        const ahead = ACCEPTANCE.FUTURE_SLACK_MS + 1 + Math.floor(rand() * 400 * 24 * 60 * MIN);
        poisoned.push({ rawKm: r.rawKm + rand() * 3, fixMs: now + ahead, positionId: id += 1 });
      }
    }
    const result = replay(base(first), poisoned, { nowMs: now });
    assert.equal(result.state.acceptedKm, clean.state.acceptedKm, `seed ${seed}`);
    assert.ok(result.state.fixMs <= now + ACCEPTANCE.FUTURE_SLACK_MS, `seed ${seed}: watermark time`);
  }
});

test('PROPERTY: small counter fluctuations never create a false reset or move the odometer backwards (400 scenarios)', () => {
  for (let seed = 1; seed <= 200; seed += 1) {
    const startKm = [3, 40, 120, 1750, 90000][seed % 5];
    const limit = minorDipKm(startKm);
    // (a) a slowly wandering offset below the true counter (never more than the dip threshold): nothing is suspicious at all
    {
      const rand = rng(13000 + seed);
      const [first, ...drive] = cleanDrive(rand, { n: 80, startKm });
      let offset = 0;
      const drifting = drive.map((r) => {
        offset = Math.min(0, Math.max(-limit * 0.9, offset + (rand() - 0.5) * 0.4));
        return { ...r, rawKm: Number((r.rawKm + offset).toFixed(3)) };
      });
      const result = replay(base(first), drifting, { nowMs: NOW });
      assert.ok(!types(result).includes('reset_accepted') && !types(result).includes('quarantined'), `seed ${seed} drift`);
      assert.ok(result.state.acceptedKm >= first.rawKm && result.state.acceptedKm <= drive.at(-1).rawKm + 1e-6, `seed ${seed} drift: bounded by the true counter`);
    }
    // (b) abrupt dips of up to the threshold, at any moment, then back: never a reset, never above the true counter,
    //     never above the best level any reading reached (conservation)
    {
      const rand = rng(23000 + seed);
      const [first, ...drive] = cleanDrive(rand, { n: 80, startKm });
      const abrupt = drive.map((r) => ({ ...r, rawKm: Number((r.rawKm - (rand() < 0.4 ? rand() * limit : 0)).toFixed(3)) }));
      const result = replay(base(first), abrupt, { nowMs: NOW });
      assert.ok(!types(result).includes('reset_accepted'), `seed ${seed} abrupt: no false reset`);
      assert.ok(result.state.acceptedKm >= first.rawKm, `seed ${seed} abrupt: never below the start`);
      assert.ok(result.state.acceptedKm <= drive.at(-1).rawKm + 1e-6, `seed ${seed} abrupt: never above the true counter`);
      assert.ok(result.state.acceptedKm <= Math.max(first.rawKm, ...abrupt.map((r) => r.rawKm)) + limit + 1e-6, `seed ${seed} abrupt: conservation`);
    }
  }
});

test('PROPERTY: genuine resets are still accepted and mileage then continues from the new level (150 scenarios)', () => {
  for (let seed = 1; seed <= 150; seed += 1) {
    const rand = rng(17000 + seed);
    let startKm = 20000 + rand() * 60000;
    if (startKm > 65536 - 3000 && startKm < 65536 + 3000) startKm -= 6000; // within reach of a 16-bit rollover, a drop to ~0 IS a rollover
    const [first, ...drive] = cleanDrive(rand, { n: 40, startKm });
    const before = replay(base(first), drive, { nowMs: NOW });
    const newLevel = [0, 5, 0.2 * startKm, 0.45 * startKm][seed % 4]; // a restart, a swapped unit, or a lower lifetime counter
    const after = cleanDrive(rng(seed), { n: 30, startKm: newLevel, idBase: 500000 })
      .map((r) => ({ ...r, fixMs: drive.at(-1).fixMs + (r.fixMs - T0) }));
    const result = replay(before.state, after, { nowMs: NOW });
    assert.ok(types(result).includes('reset_accepted'), `seed ${seed}: reset recognised (level ${newLevel})`);
    assert.equal(result.state.pending, null);
    const expectedRise = after.at(-1).rawKm - after[0].rawKm; // the jump to the new level is not counted; every km driven after its first reading is
    assert.ok(result.state.acceptedKm >= before.state.acceptedKm, 'never goes down');
    assert.ok(Math.abs(sum(result) - expectedRise) < 1e-6, `seed ${seed}: continues from the new level (${sum(result)} vs ${expectedRise})`);
  }
});

test('PROPERTY: the rules never mutate their inputs and never throw on frozen data (positions stay as delivered)', () => {
  const rand = rng(31);
  const [first, ...drive] = cleanDrive(rand, { n: 50 });
  const frozen = drive.map((r) => Object.freeze({ ...r }));
  let state = Object.freeze(base(first));
  for (const r of [...frozen, ...frozen]) {
    const out = acceptCounterReading(state, r, Object.freeze({ nowMs: NOW }));
    state = Object.freeze(out.state);
  }
  assert.ok(state.acceptedKm > first.rawKm);
});

// ------------------------------------------------------------------------------------------- boundaries
const w = (rawKm = 1000, m = 0) => startCounterState({ rawKm, fixMs: T0 + m * MIN, positionId: 1 });
const rd = (rawKm, m, id = 2, ms = 0) => ({ rawKm, fixMs: T0 + m * MIN + ms, positionId: id });

test('BOUNDARY late threshold: a fix equal to the watermark is NOT late; one millisecond older IS', () => {
  const equalFix = acceptCounterReading(w(1000, 10), rd(1001, 10));
  assert.ok(!types(equalFix).includes('late_deferred'));
  assert.equal(equalFix.state.acceptedKm, 1001);
  const older = acceptCounterReading(w(1000, 10), rd(1001, 10, 3, -1));
  assert.deepEqual(types(older), ['late_deferred']);
  assert.equal(older.state.acceptedKm, 1000);
  const newer = acceptCounterReading(w(1000, 10), rd(1001, 10, 4, 1));
  assert.equal(newer.state.acceptedKm, 1001);
});

test('BOUNDARY dip threshold: a drop of exactly the threshold is held, anything larger is quarantined (floor, fraction and cap)', () => {
  for (const watermark of [2, 10, 30, 100, 900, 1750, 90000]) {
    const limit = minorDipKm(watermark);
    const held = acceptCounterReading(w(watermark, 0), rd(watermark - limit, 5));
    assert.deepEqual(types(held), ['dip_held'], `w=${watermark} limit=${limit}`);
    assert.equal(held.state.acceptedKm, watermark);
    const over = acceptCounterReading(w(watermark, 0), rd(watermark - limit - 0.1, 5, 3));
    assert.deepEqual(types(over), ['quarantined'], `w=${watermark} just over ${limit}`);
  }
  assert.equal(minorDipKm(2), 1, 'floor');
  assert.equal(minorDipKm(100), 5, 'fraction');
  assert.equal(minorDipKm(1750), ACCEPTANCE.MINOR_DIP_MAX_KM, 'cap');
});

test('BOUNDARY reset confirmation: two readings at the new level are not enough, the third is', () => {
  const s = w(80000, 0);
  const one = acceptCounterReading(s, rd(100, 1, 11));
  const two = acceptCounterReading(one.state, rd(100.2, 2, 12));
  assert.ok(two.state.pending, 'still pending after two');
  assert.ok(!types(two).includes('reset_accepted'));
  assert.equal(two.state.acceptedKm, 80000);
  const three = acceptCounterReading(two.state, rd(100.5, 3, 13));
  assert.ok(types(three).includes('reset_accepted'));
  assert.equal(three.state.pending, null);
  // and a return to the old level before the third reading means it was a spike, not a reset
  const back = acceptCounterReading(two.state, rd(80000.4, 3, 14));
  assert.ok(types(back).includes('spike_discarded'));
  assert.ok(!types(back).includes('reset_accepted'));
});

test('BOUNDARY future slack: exactly the slack ahead of the clock is accepted, one millisecond more is ignored', () => {
  const now = T0 + 60 * MIN;
  const s = w(1000, 0);
  const okFix = acceptCounterReading(s, { rawKm: 1001, fixMs: now + ACCEPTANCE.FUTURE_SLACK_MS, positionId: 5 }, { nowMs: now });
  assert.equal(okFix.state.acceptedKm, 1001);
  const tooFar = acceptCounterReading(s, { rawKm: 1001, fixMs: now + ACCEPTANCE.FUTURE_SLACK_MS + 1, positionId: 6 }, { nowMs: now });
  assert.deepEqual(types(tooFar), ['ignored']);
  assert.equal(tooFar.state.fixMs, s.fixMs);
});

test('BOUNDARY plausibility: a step exactly at the speed bound is accepted, just over it is quarantined (and no longer widened by a negative interval)', () => {
  const s = w(1000, 0);
  const bound = 180 * (10 / 60) + ACCEPTANCE.STEP_SLACK_KM; // 10 minutes
  assert.equal(acceptCounterReading(s, rd(1000 + bound, 10)).state.acceptedKm, 1000 + bound);
  assert.deepEqual(types(acceptCounterReading(s, rd(1000 + bound + 0.1, 10, 3))), ['quarantined']);
  // the same distance from a reading 3 days OLDER than the watermark used to pass through |dt|; now it is simply late
  const old = acceptCounterReading(w(1000, 3 * 24 * 60), rd(1000 + bound + 0.1, 0, 4));
  assert.deepEqual(types(old), ['late_deferred']);
});
