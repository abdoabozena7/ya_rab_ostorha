import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { chromium } from "playwright";
import { World } from "../src/core/world.js";

const { values } = parseArgs({
  options: {
    url: { type: "string", default: "http://127.0.0.1:8000/" },
    output: { type: "string" },
  },
});
const output = resolve(values.output ?? process.env.PROVE_IT_OUTPUT_DIR ??
  ".runtime-proof/city-driving-history-scratch");
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1080, height: 720 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.addInitScript(() => localStorage.setItem("ya-rab-metro-graphics-v1",
    JSON.stringify({ preset: "performance" })));
  await page.goto(values.url, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.sim?.defaultChaseReady && window.sim.world);
  await page.evaluate(() => {
    window.sim.pause(true);
    window.sim.step(240);
    window.drivingHistoryWorld = window.sim.world;
  });
  const results = [];
  const ambientIds = await page.evaluate(() => window.sim.world.actors.map(actor => actor.id));
  for (const [scenario, seed] of [
    ["cul-de-sac-trap", "history-recovery-cul-a"],
    ["alley-chicane-ambush", "history-recovery-chicane-a"],
    ["pincer-crossfire", "history-recovery-pincer-a"],
  ]) {
    const before = await page.evaluate(() => ({
      tick: window.sim.world.tick,
      events: structuredClone(window.sim.world.events),
      actorIds: window.sim.world.actors.map(actor => actor.id),
      replay: window.sim.replay(),
      actors: window.sim.world.actors.map(({ id, x, z, heading, speed }) => ({ id, x, z, heading, speed })),
    }));
    const prefixWorld = World.fromReplay(before.replay);
    const prefixActors = new Map(prefixWorld.actors.map(actor => [actor.id, actor]));
    const prefixDifferences = before.actors.filter(actor => {
      const replayed = prefixActors.get(actor.id);
      return !replayed || Math.hypot(actor.x - replayed.x, actor.z - replayed.z) > 1e-7 ||
        Math.abs(actor.heading - replayed.heading) > 1e-7 || Math.abs(actor.speed - replayed.speed) > 1e-7;
    });
    await page.evaluate(({ scenario, seed }) => {
      window.sim.scenarioControl.launchScenario({ scenario, seed, inCity: true });
      window.sim.pause(true);
    }, { scenario, seed });
    const intro = await page.evaluate(() => ({
      tick: window.sim.world.tick,
      startedTick: window.sim.world.pursuit.startedTick,
      sameWorld: window.sim.world === window.drivingHistoryWorld,
      active: window.sim.surviveIntro.active,
      prefix: window.sim.world.events.slice(0, window.sim.world.events.length),
    }));
    await page.screenshot({ path: resolve(output, `${scenario}-intro.png`) });
    await page.waitForTimeout(350);
    const heldTick = await page.evaluate(() => window.sim.world.tick);
    await page.evaluate(() => {
      window.sim.skipSurviveIntro();
      window.sim.pause(true);
      window.sim.step(72);
    });
    const captured = await page.evaluate(() => {
      const world = window.sim.world;
      return {
        replay: window.sim.replay(),
        actors: world.actors.map(({ id, type, x, z, heading, speed, phase, walkHeading, walkSpeed,
          reason, target, motionMode, body }) => ({ id, type, x, z, heading, speed, phase, walkHeading,
          walkSpeed, reason, target, motionMode, body })),
        metrics: structuredClone(world.pursuit.metrics),
        decisions: world.pursuit.frozenDriver.decisions,
        trace: world.pursuit.trace.toJSONL(),
      };
    });
    await writeFile(resolve(output, `${scenario}-replay.json`), JSON.stringify(captured.replay));
    await writeFile(resolve(output, `${scenario}-decisions.jsonl`), captured.trace);
    await writeFile(resolve(output, `${scenario}-observed-actors.json`), JSON.stringify(captured.actors, null, 2));
    const browserReplay = await page.evaluate(replay => {
      const world = window.sim.world.constructor.fromReplay(replay);
      return { actors: world.actors.map(({ id, x, z, heading, speed }) => ({ id, x, z, heading, speed })),
        metrics: structuredClone(world.pursuit.metrics) };
    }, captured.replay);
    const browserPoses = new Map(browserReplay.actors.map(actor => [actor.id, actor]));
    const reconstructed = World.fromReplay(captured.replay);
    const poses = new Map(reconstructed.actors.map(actor => [actor.id, actor]));
    let maxPoseErrorM = 0;
    let maxMotionError = 0;
    let crossRuntimeMaxPoseErrorM = 0;
    let crossRuntimeMaxMotionError = 0;
    const differences = [];
    for (const actor of captured.actors) {
      const replayed = browserPoses.get(actor.id);
      if (!replayed) {
        maxPoseErrorM = Infinity;
        break;
      }
      maxPoseErrorM = Math.max(maxPoseErrorM, Math.hypot(actor.x - replayed.x, actor.z - replayed.z));
      maxMotionError = Math.max(maxMotionError,
        Math.abs(actor.heading - replayed.heading), Math.abs(actor.speed - replayed.speed));
      const offline = poses.get(actor.id);
      const poseErrorM = offline ? Math.hypot(actor.x - offline.x, actor.z - offline.z) : Infinity;
      const motionError = offline
        ? Math.max(Math.abs(actor.heading - offline.heading), Math.abs(actor.speed - offline.speed)) : Infinity;
      crossRuntimeMaxPoseErrorM = Math.max(crossRuntimeMaxPoseErrorM, poseErrorM);
      crossRuntimeMaxMotionError = Math.max(crossRuntimeMaxMotionError, motionError);
      if (poseErrorM > 1e-7 || motionError > 1e-7)
        differences.push({ observed: actor, replayed: offline ? { x: offline.x, z: offline.z,
          heading: offline.heading, speed: offline.speed, phase: offline.phase,
          walkHeading: offline.walkHeading, walkSpeed: offline.walkSpeed, reason: offline.reason,
          target: offline.target, motionMode: offline.motionMode, body: offline.body } : null });
    }
    const result = {
      scenario, seed, beforeTick: before.tick, introTick: intro.tick, heldTick,
      startedTick: intro.startedTick, introActive: intro.active,
      sameWorld: intro.sameWorld,
      historicalEventsPreserved: JSON.stringify(intro.prefix.slice(0, before.events.length)) ===
        JSON.stringify(before.events),
      originalActorsRetained: ambientIds.every(id => browserPoses.has(id)),
      actorCountsMatch: captured.actors.length === browserReplay.actors.length,
      maxPoseErrorM, maxMotionError, decisions: captured.decisions,
      metricsMatch: JSON.stringify(captured.metrics) === JSON.stringify(browserReplay.metrics),
      crossRuntimeMaxPoseErrorM, crossRuntimeMaxMotionError,
      differences: differences.slice(0, 8),
      prefixDifferences: prefixDifferences.slice(0, 8),
    };
    results.push(result);
    await writeFile(resolve(output, "history-results.json"), JSON.stringify({ results, errors }, null, 2));
    assert.equal(result.introTick, result.beforeTick, "Starting a City event must not rewind the World clock");
    assert.equal(result.heldTick, result.introTick, "Intro must hold the existing World tick");
    assert.equal(result.startedTick, result.introTick, "Episode clock starts at the current City tick");
    assert.equal(result.sameWorld, true, "City events must not replace the live World");
    assert.equal(result.historicalEventsPreserved, true, "Earlier commands must retain their original ticks");
    assert.equal(result.originalActorsRetained, true, "Same City ambient identities must survive the event");
    assert.equal(result.actorCountsMatch, true);
    assert.ok(result.maxPoseErrorM < 1e-7, `Browser replay actor pose drift: ${result.maxPoseErrorM} m`);
    assert.ok(result.maxMotionError < 1e-7, `Browser replay motion drift: ${result.maxMotionError}`);
    assert.equal(result.metricsMatch, true, "Replay must reproduce actual contact/progress metrics");
    assert.ok(result.decisions >= 8, "The actual frozen driver must execute during the recorded movement");
  }
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ scenarios: results.length, maxPoseErrorM:
    Math.max(...results.map(result => result.maxPoseErrorM)), errors: errors.length,
    crossRuntimeMaxPoseErrorM: Math.max(...results.map(result => result.crossRuntimeMaxPoseErrorM)) }));
} finally {
  await browser.close();
}
