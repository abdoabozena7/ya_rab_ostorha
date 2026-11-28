import { VEHICLE, clamp } from "./config.js";
import { bodyOnRoad, overlaps, roadFrame, roadPointAt, roadProject } from "./geometry.js";
import { isPoseSupportedWithCurbs } from "./pako-curb.js";
import { SpatialIndex } from "./spatial-index.js";
import { markImmutablePath } from "./vehicle.js";

const pendingParking = new WeakMap();
const LAUNCH_STRIDE = 24;
const LAUNCH_BATCH = 4;
const carriesPendingParking = world => world.config?.cityIntegrity === "city-integrity-v1";

function replaceStatics(world, statics) {
  world.statics = statics;
  world.staticIndex = new SpatialIndex(statics);
  if (carriesPendingParking(world) && world.pursuit?.patrolMap)
    world.pursuit.patrolMap.statics = statics;
}

export function createCrazyParking(world) {
  const roads = new Map(world.drivingRoads.map(r => [r.id, r]));
  const slots = new Map();
  const record = carriesPendingParking(world) ? pendingParking.get(world) : null;
  const reserved = new Set(record?.pending.map(slot => slot.site));
  let layout = world.statics.slice();
  if (record) {
    // Keep occupied berths in the layout without enrolling or placing them yet.
    const remaining = new Set([...layout, ...reserved]);
    layout = record.layout.filter(site => remaining.delete(site)).concat([...remaining]);
  }
  for (const [i, site] of layout.entries()) {
    if (site.kind !== "parked-vehicle" || reserved.has(site)) continue;
    const road = roads.get(site.roadId) ?? [...roads.values()].filter(r => {
      const { along, absLateral } = roadProject(r, site);
      return along >= r.min && along <= r.max && absLateral <= r.width / 2 + 5 &&
        Math.abs(Math.cos(site.heading - roadFrame(r).heading)) > .95;
    }).sort((a, b) => roadProject(a, site).absLateral - roadProject(b, site).absLateral)[0];
    slots.set(site.id, { site, road, phase: (i * .23) % 1, retry: world.tick, actor: null });
  }
  return { slots, layout, nextWave: world.tick, released: 0 };
}

function laneExit(world, slot, span) {
  const { site, road } = slot;
  if (!road) return null;
  const frame = roadFrame(road), { along, leftOffset } = roadProject(road, site);
  const side = Math.cos(site.heading - frame.heading) >= 0 ? 1 : -1;
  const targetOffset = side * (road.laneOffsetM ?? .9);
  const gap = targetOffset - leftOffset;
  const room = side > 0 ? road.max - along : along - road.min;
  const runway = room - site.length / 2 - .35;
  const merge = Math.min(span, runway);
  const support = site.roadId ? [road] : world.roads;
  const curb = !site.roadId && world.pursuit.gta.curb;
  const supported = pose => bodyOnRoad(pose, support) ||
    (curb && isPoseSupportedWithCurbs(curb, support, pose));
  if (merge < 9 || !supported(site)) return null;
  // The old apron slots can sit just before a junction. Complete the
  // merge first, then leave real exit storage on the destination lane.
  const length = curb ? Math.min(runway, merge + 16) : merge;
  const fixed = world.staticIndex.near(site, length + world.staticIndex.maxHalfDiag + 4)
    .filter(body => body !== site);
  const moving = world.actorIndex.near(site, 14);
  const steps = Math.ceil(length / .7), path = [];
  const wheelbase = site.vehicleKind === "tuktuk" ? 1.9 : VEHICLE.wheelbase;
  for (let i = 0; i <= steps; i++) {
    const advance = length * i / steps, u = Math.min(1, advance / merge);
    const offset = leftOffset + gap * u * u * (3 - 2 * u);
    const point = roadPointAt(road, along + side * advance, offset);
    const cross = 6 * gap * u * (1 - u) / merge;
    const heading = i ? Math.atan2(frame.ux * side - frame.uz * cross, frame.uz * side + frame.ux * cross) : site.heading;
    const pose = { ...point, type: "vehicle", heading, width: site.width, length: site.length };
    if (!supported(pose) || fixed.some(a => overlaps(pose, a, .12)) ||
        (advance <= 4.5 && moving.some(a => overlaps(pose, a, .30)))) return null;
    path.push(Object.freeze({ x: point.x - Math.sin(heading) * wheelbase / 2,
      z: point.z - Math.cos(heading) * wheelbase / 2 }));
  }
  return markImmutablePath(Object.freeze(path));
}

function orderDepartures(parking, player, tick) {
  const eligible = [...parking.slots.values()].filter(slot => !slot.actor && slot.retry <= tick);
  const sin = Math.sin(player.heading), cos = Math.cos(player.heading);
  const weight = ({ site }) => {
    const dx = site.x - player.x, dz = site.z - player.z, d = Math.hypot(dx, dz);
    const trail = dx * sin + dz * cos < -.7 * d && Math.cos(site.heading - player.heading) > .85;
    return trail ? d * .53 : d;
  };
  const near = eligible.sort((a, b) => weight(a) - weight(b));
  const oldest = eligible.slice().sort((a, b) => a.retry - b.retry);
  return [...new Set(near.slice(0, 3).concat(oldest.slice(0, 8), near.slice(3, 10)))];
}

export function launchCrazyParking(world, run, parking) {
  if (world.tick < parking.nextWave) return;
  const record = carriesPendingParking(world) ? pendingParking.get(world) : null;
  if (!record && parking.released === parking.slots.size) return;
  parking.nextWave = world.tick + LAUNCH_STRIDE;
  if (record) {
    for (const slot of restoreParking(world, record)) {
      parking.slots.set(slot.site.id, { ...slot, actor: null, retry: world.tick });
    }
    if (!record.pending.length) pendingParking.delete(world);
  }
  const newActors = [];
  for (const slot of orderDepartures(parking, world.player, world.tick)) {
    slot.retry = world.tick + 92;
    const path = (!slot.site.roadId && laneExit(world, slot, 17)) ||
      laneExit(world, slot, 24) || laneExit(world, slot, 18) || laneExit(world, slot, 28);
    if (!path) continue;
    const { site } = slot;
    const actor = world.makeVehicle(site.id, site.vehicleKind, {
      x: site.x, z: site.z, heading: site.heading, road: slot.road,
    }, run.rng);
    Object.assign(actor, { path, phase: slot.phase, width: site.width, length: site.length, height: site.height });
    world._activeJoltActors?.delete(site);
    slot.actor = actor;
    newActors.push(actor);
    if (newActors.length === LAUNCH_BATCH) break;
  }
  if (!newActors.length) return;
  const vacated = new Set(newActors.map(actor => actor.id));
  replaceStatics(world, world.statics.filter(site => !vacated.has(site.id)));
  world.actors.push(...newActors);
  world.actorIndex = new SpatialIndex(world.actors);
  parking.released += newActors.length;
}

function restoreParking(world, record, patrols) {
  const restored = [];
  for (const slot of record.pending) {
    const site = slot.site;
    if (world.actors.some(a => !patrols?.has(a) && overlaps(site, a, .15))) continue;
    if (world.staticIndex.near(site, world.staticIndex.maxHalfDiag + 5).some(a => overlaps(site, a, .12))) continue;
    restored.push(slot);
  }
  if (!restored.length) return restored;
  const sites = new Set(restored.map(slot => slot.site));
  record.pending = record.pending.filter(slot => !sites.has(slot.site));
  const present = new Set([...world.statics, ...sites]);
  const known = new Set(record.layout);
  replaceStatics(world, record.layout.filter(site => present.has(site)).concat(world.statics.filter(site => !known.has(site))));
  return restored;
}

export function endCrazyParking(world, run, parking) {
  const departed = [...parking.slots.values()].filter(slot => slot.actor);
  if (!departed.length) return;
  const converted = new Set(departed.map(slot => slot.actor));
  for (const actor of converted) world._activeJoltActors?.delete(actor);
  world.actors = world.actors.filter(actor => !converted.has(actor));
  const waiting = pendingParking.get(world);
  const record = waiting ?? { layout: parking.layout, pending: [] };
  if (waiting && carriesPendingParking(world)) record.layout = parking.layout;
  record.pending.push(...departed);
  restoreParking(world, record, run.patrols);
  if (record.pending.length) pendingParking.set(world, record);
  else pendingParking.delete(world);
}

export function stepCrazyParkingReturns(world) {
  const record = pendingParking.get(world);
  if (!record || world.pursuit?.crazy?.parking || world.tick % LAUNCH_STRIDE !== 0) return;
  restoreParking(world, record);
  if (!record.pending.length) pendingParking.delete(world);
}
