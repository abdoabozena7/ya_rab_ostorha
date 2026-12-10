import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { CITY_FLYOVER_PROFILE } from "../src/core/city-flyover.js";
import { METRO_CRAZY_ASSAULT } from "../src/core/metro-crazy.js";
import { AGGRESSIVE_CHASE_PRESENCE } from "../src/core/pako-aggressive-police.js";
import { METRO_CITY_CURBS } from "../src/core/pako-curb.js";
import { PATROL_LATERAL_YIELD } from "../src/core/pako-patrol-yield.js";
import { CITY_SUSTAINED_PACK, TACTICAL_PURSUIT_MODE } from "../src/core/pako-tactical-police.js";
import { NATURAL_CROWD_PROFILE } from "../src/core/pedestrian.js";
import { OBSERVED_CORRIDOR_RETREAT } from "../src/core/pursuit-controls.js";
import { DISPATCH_DAMAGE_FEEDBACK, HIGH_TEMPO_CHASE_PROFILE, PATROL_TRAFFIC_PREVIEW,
  RELENTLESS_RAM_PURSUIT } from "../src/core/pursuit-gta.js";
import { METRO_DENSE_CITY } from "../src/core/unified-city.js";
import { KING_LONG_MICROBUS_ID, LIVE_MANUAL_DRIVE_PROFILE, SAFE_SPACE_PROFILE } from "../src/core/vehicle-spec.js";
import { World } from "../src/core/world.js";
import { SMART_ESCAPE_CONTROL } from "../src/reinforcement/pako-smart-escape.js";
import { applyFrozenDispatchAction } from "../src/reinforcement/pursuit-controller.js";
import { freezePursuitPolicy } from "../src/reinforcement/pursuit-ppo.js";

const { values } = parseArgs({ options: {
  seed: { type: "string", default: "cairo-42" },
  output: { type: "string" },
  blind: { type: "boolean", default: false },
  assert: { type: "boolean", default: false },
} });
const output = resolve(values.output ?? process.env.PROVE_IT_OUTPUT_DIR ??
  ".runtime-proof/city-driving-recovery-scratch");
await mkdir(output, { recursive: true });
const bytes = await readFile(new URL("../public/threejs/pako-chase-ppo.json", import.meta.url));
const policy = freezePursuitPolicy(JSON.parse(bytes));
const world = new World({ seed: values.seed, cityVersion: 5, densityProfile: METRO_DENSE_CITY,
  terrainProfile: CITY_FLYOVER_PROFILE, cityIntegrity: "city-integrity-v1",
  manualDriveProfile: LIVE_MANUAL_DRIVE_PROFILE, safeSpaceProfile: SAFE_SPACE_PROFILE,
  pedestrianRealism: NATURAL_CROWD_PROFILE, traffic: 128, pedestrians: 280 }, "metro");
world.command({ type: "player-vehicle", model: KING_LONG_MICROBUS_ID });
const originalActors = [...world.actors];
world.command({ type: "street-pursuit-start", variant: "gta", level: 5, config: {
  ruleset: "dispatch-v1", damageFeedback: DISPATCH_DAMAGE_FEEDBACK, wantedLevelMax: 5,
  maxActivePatrols: 6, curbSupport: METRO_CITY_CURBS, chasePresence: AGGRESSIVE_CHASE_PRESENCE,
  tacticalPursuit: TACTICAL_PURSUIT_MODE, policeFairness: "city-fair-v1",
  chaseWeavingProfile: "asphalt-weave-v1", chasePaceProfile: HIGH_TEMPO_CHASE_PROFILE,
  cityPackPressure: CITY_SUSTAINED_PACK, pursuitAggression: RELENTLESS_RAM_PURSUIT,
  routeMemory: OBSERVED_CORRIDOR_RETREAT, patrolTrafficPreview: PATROL_TRAFFIC_PREVIEW,
  patrolChainYield: PATROL_LATERAL_YIELD, crazyMode: METRO_CRAZY_ASSAULT,
} });
world.command({ type: "pursuit-driver-physics", active: true });
const driver = world.pursuit.frozenDriver = { status: "active", policy,
  recoverStale: true, evasion: true, evasiveControl: SMART_ESCAPE_CONTROL };
const pursuit = new Proxy(world.pursuit, { get(target, property, receiver) {
  if (["patrols", "police", "response"].includes(property))
    throw new Error(`Privileged controller read: pursuit.${String(property)}`);
  return Reflect.get(target, property, receiver);
} });
const boundary = new Proxy(world, { get(target, property, receiver) {
  if (["actors", "actorIndex", "rng"].includes(property))
    throw new Error(`Privileged controller read: world.${String(property)}`);
  return property === "pursuit" ? pursuit : Reflect.get(target, property, receiver);
} });
let noProgressTicks = 0;
let longestNoProgressTicks = 0;
const goals = new Set();
const trace = [];
for (let tick = 0; tick < 2400 && world.pursuit.phase === "running"; tick++) {
  if (values.blind) world.command({ type: "pursuit-drive",
    action: { steer: 0, throttle: 1, brake: 0, gear: 1 } });
  else {
    const decisions = driver.decisions ?? 0;
    applyFrozenDispatchAction(world, driver, null, { boundaryProxy: boundary });
    assert.notEqual(driver.status, "fault", driver.error);
    if (driver.decisions !== decisions && driver.lastDecision?.planner?.escapeDestination)
      goals.add(driver.lastDecision.planner.escapeDestination.id);
  }
  const { x, z } = world.player;
  const contacts = world.pursuit.metrics.collisions;
  world.step();
  noProgressTicks = Math.hypot(world.player.x - x, world.player.z - z) < 0.006 ? noProgressTicks + 1 : 0;
  longestNoProgressTicks = Math.max(longestNoProgressTicks, noProgressTicks);
  if (tick % 60 === 0 || world.pursuit.metrics.collisions > contacts) trace.push({
    tick: world.tick, x: world.player.x, z: world.player.z, speed: world.player.speed,
    noProgressTicks, contacts: world.pursuit.metrics.collisions,
    impact: world.pursuit.metrics.impact, requested: driver.ppoAction, submitted: driver.appliedAction,
    tacticalMode: driver.tacticalMode, shieldReason: driver.shieldReason,
    escapeGoal: driver.lastDecision?.planner?.escapeDestination,
    trajectory: driver.searchBestTrajectory,
  });
}
const report = {
  evidenceClass: "fresh offline engine execution, not GUI, replay, or training",
  controller: values.blind ? "blind negative control" : "shipped PPO + sensor-only planner + shield",
  seed: values.seed, policySha256: createHash("sha256").update(bytes).digest("hex"),
  ticks: world.tick, phase: world.pursuit.phase, longestNoProgressTicks, goalUpdates: goals.size,
  originalActorsRetained: originalActors.every(actor => world.actors.includes(actor)),
  metrics: world.pursuit.metrics, trace,
};
await writeFile(resolve(output, "recovery-results.json"), JSON.stringify(report, null, 2));
await writeFile(resolve(output, "recovery-replay.json"), JSON.stringify(world.replay()));
console.log(JSON.stringify({ seed: values.seed, ticks: report.ticks, phase: report.phase,
  distanceM: report.metrics.distanceM, longestNoProgressTicks, goalUpdates: goals.size,
  civilianContacts: report.metrics.civilianVehicleContacts,
  pedestrianContacts: report.metrics.pedestrianCollisions }));
if (values.assert) {
  assert.deepEqual(World.fromReplay(world.replay()).state().player, world.state().player,
    "The same recorded commands must reproduce the actual player physics");
  assert.equal(report.originalActorsRetained, true);
  assert.equal(report.metrics.pedestrianCollisions, 0);
  assert.ok(report.metrics.distanceM >= 120, "The selected dense City case requires sustained 120 m progress");
  assert.ok(longestNoProgressTicks <= 300, "The selected dense City case must not exceed a five-second stall");
}
