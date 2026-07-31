/**
 * Headless physics harness.
 *
 * Runs the simulation with no renderer and reports whether the numbers it
 * produces are plausible for a stock car: lap times, top and corner speeds,
 * peak lateral g, fuel burn, tyre wear — plus a hard check that nothing has
 * gone NaN. Much faster than validating handling by driving it.
 *
 *   npm run simcheck
 *   npm run simcheck -- cascade 12
 */

import { formatLap } from '../src/core/math.ts';
import { RaceDirector } from '../src/sim/race.ts';
import { defaultSetup, emptyInput } from '../src/sim/vehicle.ts';
import { TRACK_SPECS, getTrack, trackSpec } from '../src/sim/tracks.ts';
import { loopClosure } from '../src/sim/track.ts';
import { speedProfile } from '../src/sim/ai.ts';

const HZ = 120;
const DT = 1 / HZ;

function run(trackId: string, laps: number) {
  const spec = trackSpec(trackId);
  const track = getTrack(trackId);

  const director = new RaceDirector({
    trackId,
    session: 'race',
    laps,
    fieldSize: 12,
    playerName: 'Harness',
    playerNumber: 0,
    seed: 20260731,
    assists: { abs: true, tractionControl: true, stability: true, autoGearbox: true },
    cautions: false,
    aiLevel: 0.85,
    setup: defaultSetup(spec.finalDrive),
  });

  // The harness has no driver, so park its car down pit road. Left on the grid
  // it becomes a stationary obstacle, and the race turns into a demolition
  // derby rather than a measurement of AI pace.
  director.player.placeOnTrack(track, track.wrapS(track.pitStart + 60), track.pitLaneT, 0);

  const input = emptyInput();

  let topSpeed = 0;
  let peakLatG = 0;
  let minCornerSpeed = Infinity;
  let bad = 0;
  let steps = 0;
  const maxSteps = HZ * 60 * 12; // 12 minutes of simulated time, hard cap

  const watch = director.cars[0];

  while (!director.raceOver && steps < maxSteps) {
    director.step(DT, input);
    steps++;

    // The harness leaves the player parked with no inputs, so the field
    // eventually collects it and it blows up — which would end the run after a
    // couple of laps. Patch it up each time: we are here to measure the AI over
    // a full race distance, not to watch a stationary car get wrecked.
    if (director.player.destroyed) director.player.repair(track);

    for (const car of director.cars) {
      if (!Number.isFinite(car.x) || !Number.isFinite(car.u) || !Number.isFinite(car.yaw)) bad++;
    }

    topSpeed = Math.max(topSpeed, watch.speed);
    peakLatG = Math.max(peakLatG, Math.abs(watch.accelLat) / 9.80665);
    if (Math.abs(track.curvatureAt(watch.s)) > 0.6 / track.radiusAt(watch.s) && watch.lap > 1) {
      minCornerSpeed = Math.min(minCornerSpeed, watch.speed);
    }
  }

  const prof = speedProfile(track);
  let profMax = 0;
  let profMin = Infinity;
  for (const v of prof) {
    profMax = Math.max(profMax, v);
    profMin = Math.min(profMin, v);
  }

  const laptimes = director.cars
    .filter((c) => c.bestLap > 0)
    .map((c) => c.bestLap)
    .sort((a, b) => a - b);

  const fastest = director.fastestLap();
  const leader = director.standings[0];

  console.log('');
  console.log(`=== ${spec.name} (${spec.kind}) ===`);
  console.log(`  centreline length   ${track.length.toFixed(0)} m  (spec ${spec.targetLength} m)`);
  console.log(`  loop closure        ${loopClosure(track).toFixed(3)} turns  (want +/-1.000)`);
  console.log(`  samples             ${track.n} at ${track.ds.toFixed(2)} m`);
  console.log(`  peak banking        ${((Math.max(...track.bank) * 180) / Math.PI).toFixed(1)} deg`);
  console.log(`  speed profile       ${(profMin * 3.6).toFixed(0)} - ${(profMax * 3.6).toFixed(0)} km/h`);
  console.log(`  simulated           ${(steps / HZ).toFixed(1)} s over ${laps} laps`);
  console.log(`  top speed           ${(topSpeed * 3.6).toFixed(1)} km/h`);
  console.log(`  min corner speed    ${(minCornerSpeed * 3.6).toFixed(1)} km/h`);
  console.log(`  peak lateral        ${peakLatG.toFixed(2)} g`);
  console.log(`  fastest lap         ${fastest ? formatLap(fastest.time) : 'none'} (${fastest?.car.name ?? '-'})`);
  if (laptimes.length > 1) {
    console.log(
      `  field spread        ${formatLap(laptimes[0])} to ${formatLap(laptimes[laptimes.length - 1])}`,
    );
  }
  console.log(`  winner              ${leader ? leader.car.name : 'none'} (lap ${leader?.car.lap})`);
  console.log(`  fuel left           ${watch.fuel.toFixed(1)} L of 75`);
  console.log(`  tyre wear           ${(watch.tyreWear * 100).toFixed(0)}%`);
  console.log(`  damage              ${(watch.damage * 100).toFixed(0)}%`);
  console.log(`  non-finite states   ${bad}`);

  return bad === 0;
}

const argTrack = process.argv[2];
const argLaps = Number(process.argv[3]);
let ok = true;

if (argTrack) {
  ok = run(argTrack, Number.isFinite(argLaps) ? argLaps : 8);
} else {
  for (const spec of TRACK_SPECS) ok = run(spec.id, 6) && ok;
}

console.log('');
console.log(ok ? 'PASS — no non-finite state' : 'FAIL — simulation produced non-finite state');
process.exit(ok ? 0 : 1);
