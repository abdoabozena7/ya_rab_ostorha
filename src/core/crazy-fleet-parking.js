import { VEHICLE, clamp } from "./config.js";
import { bodyOnRoad, overlaps, roadFrame, roadPointAt, roadProject } from "./geometry.js";
import { isPoseSupportedWithCurbs } from "./pako-curb.js";
import { SpatialIndex } from "./spatial-index.js";
import { markImmutablePath } from "./vehicle.js";

const pendingParking = new WeakMap();
const LAUNCH_STRIDE = 24;
const LAUNCH_BATCH = 4;
const ASSAULT_LAUNCH_STRIDE = 8;
const ASSAULT_LAUNCH_BATCH = 4;
const ASSAULT_NEAR_M = 95;
const carriesPendingParking = world => world.config?.cityIntegrity === "city-integrity-v1";
const isAssaultParking = run => run?.crazy?.mode === "metro-crazy-v3";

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
    slots.set(site.id, { site, road, phase: (i * .23) % 1, retry: world.tick, actor: null, usedCurb: false });
  }
  return { slots, layout, nextWave: world.tick, released: 0, launched: new Set() };
}

function laneExit(world, slot, span, assault = false, allowRoadCurb = false) {
  const { site, road } = slot;
  if (!road) return null;
  const frame = roadFrame(road), { along, leftOffset } = roadProject(road, site);
  const side = Math.cos(site.heading - frame.heading) >= 0 ? 1 : -1;
  const targetOffset = side * (road.laneOffsetM ?? .9);
  const gap = targetOffset - leftOffset;
  const room = side > 0 ? road.max - along : along - road.min;
  const runway = room - site.length / 2 - .35;
  const merge = Math.min(span, runway);
  const useCurb = (!site.roadId || (assault && allowRoadCurb)) && world.pursuit?.gta?.curb;
  const support = site.roadId && !allowRoadCurb ? [road] : world.roads;
  const supported = pose => bodyOnRoad(pose, support) ||
    (useCurb && isPoseSupportedWithCurbs(useCurb, world.roads, pose));
  if (merge < (assault ? 5.0 : 9) || !supported(site)) return null;
  // The old apron slots can sit just before a junction. Complete the
  // merge first, then leave real exit storage on the destination lane.
  const length = !site.roadId && useCurb ? Math.min(runway, merge + (assault ? 10 : 16)) : merge;
  const fixed = world.staticIndex.near(site, length + world.staticIndex.maxHalfDiag + 4)
    .filter(body => body !== site);
  const moving = world.actorIndex.near(site, 14);
  const steps = Math.ceil(length / .7), path = [];
  const wheelbase = site.vehicleKind === "tuktuk" ? 1.9 : VEHICLE.wheelbase;
  let touchedCurb = Boolean(!site.roadId && useCurb);
  for (let i = 0; i <= steps; i++) {
    const advance = length * i / steps, u = Math.min(1, advance / merge);
    const offset = leftOffset + gap * u * u * (3 - 2 * u);
    const point = roadPointAt(road, along + side * advance, offset);
    const cross = 6 * gap * u * (1 - u) / merge;
    const heading = i ? Math.atan2(frame.ux * side - frame.uz * cross, frame.uz * side + frame.ux * cross) : site.heading;
    const pose = { ...point, type: "vehicle", heading, width: site.width, length: site.length };
    const onRoad = bodyOnRoad(pose, support);
    if (!onRoad) {
      if (!(useCurb && isPoseSupportedWithCurbs(useCurb, world.roads, pose))) return null;
      touchedCurb = true;
    }
    if (assault) {
      if (fixed.some(a => overlaps(pose, a, i === 0 ? .04 : .10))) return null;
      if (i === 0 && moving.some(a => overlaps(pose, a, .05))) return null;
      if (moving.some(a => a.type === "pedestrian" && overlaps(pose, a, .35))) return null;
      if (advance > 0 && advance <= 2.4 &&
          moving.some(a => a !== world.player && a.type !== "pedestrian" && overlaps(pose, a, .10))) return null;
    } else {
      if (fixed.some(a => overlaps(pose, a, .12)) ||
          (advance <= 4.5 && moving.some(a => overlaps(pose, a, .30)))) return null;
    }
    path.push(Object.freeze({ x: point.x - Math.sin(heading) * wheelbase / 2,
      z: point.z - Math.cos(heading) * wheelbase / 2 }));
  }
  slot.usedCurb = touchedCurb;
  return markImmutablePath(Object.freeze(path));
}

function orderDepartures(parking, player, tick, assault = false) {
  const eligible = [...parking.slots.values()].filter(slot => !slot.actor && slot.retry <= tick);
  if (assault) {
    const withDist = eligible.map(slot => ({
      slot,
      d: Math.hypot(slot.site.x - player.x, slot.site.z - player.z),
    }));
    return withDist.filter(item => item.d <= ASSAULT_NEAR_M).sort((a, b) => a.d - b.d)
      .slice(0, 24).map(item => item.slot);
  }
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
  const assault = isAssaultParking(run);
  const stride = assault ? ASSAULT_LAUNCH_STRIDE : LAUNCH_STRIDE;
  const batch = assault ? ASSAULT_LAUNCH_BATCH : LAUNCH_BATCH;
  const record = carriesPendingParking(world) ? pendingParking.get(world) : null;
  if (!record && parking.released === parking.slots.size) return;
  parking.nextWave = world.tick + stride;
  if (record) {
    for (const slot of restoreParking(world, record)) {
      parking.slots.set(slot.site.id, { ...slot, actor: null, retry: world.tick, usedCurb: false });
    }
    if (!record.pending.length) pendingParking.delete(world);
  }
  const newActors = [];
  for (const slot of orderDepartures(parking, world.player, world.tick, assault)) {
    slot.retry = world.tick + (assault ? 16 : 92);
    const path = assault
      ? (!slot.site.roadId && (laneExit(world, slot, 14, true) || laneExit(world, slot, 9, true))) ||
        laneExit(world, slot, 16, true, false) ||
        laneExit(world, slot, 11, true, false) ||
        laneExit(world, slot, 22, true, false) ||
        laneExit(world, slot, 8, true, true) ||
        laneExit(world, slot, 6, true, true)
      : (!slot.site.roadId && laneExit(world, slot, 17)) ||
        laneExit(world, slot, 24) || laneExit(world, slot, 18) || laneExit(world, slot, 28);
    if (!path) continue;
    const { site } = slot;
    const actor = world.makeVehicle(site.id, site.vehicleKind, {
      x: site.x, z: site.z, heading: site.heading, road: slot.road,
    }, run.rng);
    Object.assign(actor, { path, phase: slot.phase, width: site.width, length: site.length, height: site.height });
    world._activeJoltActors?.delete(site);
    slot.actor = actor;
    parking.launched?.add(actor.id);
    newActors.push(actor);
    if (newActors.length === batch) break;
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
  parking.launched?.clear();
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
