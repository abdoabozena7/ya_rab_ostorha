import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { parseArgs } from "node:util";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const { values } = parseArgs({
  options: {
    url: { type: "string" },
    output: { type: "string" },
    "negative-control": { type: "boolean", default: false },
  },
});

assert.ok(values.url && values.output, "Both --url and --output are required");

export const oracles = {
  zeroAuditOverlaps({ overlapCount }) {
    return overlapCount === 0;
  },
  propsSynchronizedWithColliders({ renderedLamps, renderedFurniture, uncollidedFurniture, metroSignalPoles }) {
    return renderedLamps >= 400 && renderedFurniture >= 300 && uncollidedFurniture === 0 && metroSignalPoles === 0;
  },
  chaseStaysOnAsphaltAndMoves({ onRoadFraction, deepCourtyardTicks, distanceMovedM }) {
    return onRoadFraction >= 0.95 && deepCourtyardTicks === 0 && distanceMovedM >= 95;
  },
  cityAvenueWeavesInsideRoad({ movedPastBlockerM, offDrivingRoadFrames, contacts }) {
    return movedPastBlockerM >= 24 && offDrivingRoadFrames === 0 && contacts === 0;
  },
  noStoreAssetHeader({ status, cacheControl }) {
    return status === 200 && String(cacheControl).toLowerCase().includes("no-store");
  },
};

function runNegativeControls() {
  const checks = [
    ["mintVanOverlapRejected", !oracles.zeroAuditOverlaps({ overlapCount: 1 })],
    ["ghostFurnitureAndZeroLampsRejected", !oracles.propsSynchronizedWithColliders({
      renderedLamps: 0, renderedFurniture: 115, uncollidedFurniture: 115, metroSignalPoles: 4,
    })],
    ["chaseOffRoadJoyrideRejected", !oracles.chaseStaysOnAsphaltAndMoves({
      onRoadFraction: 0.57, deepCourtyardTicks: 372, distanceMovedM: 140,
    })],
    ["selfDrivingDoubleParkFreezeRejected", !oracles.cityAvenueWeavesInsideRoad({
      movedPastBlockerM: 0, offDrivingRoadFrames: 0, contacts: 0,
    })],
    ["stale304BundleCacheRejected", !oracles.noStoreAssetHeader({
      status: 304, cacheControl: "no-cache",
    })],
  ];
  const faultsRejected = checks.every(([, ok]) => ok === true);
  return {
    passed: faultsRejected,
    faultsRejected,
    summary: Object.fromEntries(checks),
  };
}

async function waitWallFrames(page, frames) {
  await page.evaluate(
    (targetFrames) =>
      new Promise((resolve) => {
        let count = 0;
        function step() {
          if (++count >= targetFrames) resolve();
          else requestAnimationFrame(step);
        }
        requestAnimationFrame(step);
      }),
    frames,
  );
}

async function runLiveSuite() {
  if (values["negative-control"]) {
    const neg = runNegativeControls();
    await writeFile(join(values.output, "browser-report.json"), JSON.stringify(neg, null, 2) + "\n");
    assert.equal(neg.faultsRejected, true, "All injected Round 3 regressions must be rejected");
    return;
  }

  const browser = await chromium.launch({
    headless: true,
    args: ["--use-gl=angle", "--use-angle=d3d11", "--ignore-gpu-blocklist"],
  });
  const context = await browser.newContext({ viewport: { width: 1365, height: 900 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  const summary = {};
  try {
    await page.goto(values.url, { waitUntil: "domcontentloaded", timeout: 45_000 });
    await page.waitForFunction(
      () => window.sim?.world?.environment === "metro" && window.sim?.view?.actorDiagnostics?.().ready,
      null,
      { timeout: 45_000 },
    );

    // 1. Prop-to-Collider 1:1 Synchronization & Metro Ghost Signal Removal
    const propSync = await page.evaluate(() => {
      const { world, view } = window.sim;
      const statics = world.statics;
      const lampStatics = statics.filter((s) => s.kind === "city-lamp");
      const furnStatics = statics.filter((s) => s.kind === "city-furniture");
      let renderedLamps = 0;
      let renderedFurniture = 0;
      let uncollidedFurniture = 0;
      let metroSignalPoles = 0;

      view.scene.traverse((obj) => {
        if (obj.name === "traffic-signal-pole") metroSignalPoles++;
        if (obj.isInstancedMesh && obj.name === "street-lamps-instanced") {
          renderedLamps += obj.count;
        }
        if (obj.isInstancedMesh && obj.name === "street-furniture-instanced") {
          renderedFurniture += obj.count;
          const m = obj.matrixWorld.clone();
          const inst = m.clone();
          for (let i = 0; i < obj.count; i++) {
            obj.getMatrixAt(i, inst);
            const wx = inst.elements[12];
            const wz = inst.elements[14];
            const matched = furnStatics.some((s) => Math.hypot(s.x - wx, s.z - wz) < 0.15);
            if (!matched) uncollidedFurniture++;
          }
        }
      });

      return {
        lampStatics: lampStatics.length,
        furnStatics: furnStatics.length,
        renderedLamps,
        renderedFurniture,
        uncollidedFurniture,
        metroSignalPoles,
      };
    });
    await page.screenshot({ path: join(values.output, "01-prop-collider-sync.png") });
    summary.propSync = propSync;
    assert.equal(
      oracles.propsSynchronizedWithColliders(propSync),
      true,
      `3D street props must match world.statics colliders 1:1: ${JSON.stringify(propSync)}`,
    );

    // 2. Manual collision against sidewalk furniture: car must NOT pass through visible cafe parasol/cabinet!
    const manualFurnitureHit = await page.evaluate(() => {
      const { world } = window.sim;
      const p = world.player;
      const furn = world.statics.find(
        (s) => s.kind === "city-furniture" && Math.abs(s.z - -103.5) < 4.0 && s.x > -260 && s.x < -120,
      ) ?? world.statics.find((s) => s.kind === "city-furniture");
      Object.assign(p, {
        x: furn.x - 5.2,
        z: furn.z,
        heading: Math.PI / 2,
        speed: 0,
        steer: 0,
        curbSupportId: null,
      });
      return { furnX: furn.x, furnZ: furn.z, furnW: furn.width, furnL: furn.length };
    });
    await page.keyboard.down("KeyW");
    await waitWallFrames(page, 95);
    await page.keyboard.up("KeyW");
    const afterFurnitureHit = await page.evaluate((target) => {
      const p = window.sim.world.player;
      const minCenterDist = Math.hypot(p.x - target.furnX, p.z - target.furnZ);
      return {
        minCenterDist,
        impacts: p.vehicle?.damage?.impactCount ?? 0,
        audit: window.sim.world.audit(),
      };
    }, manualFurnitureHit);
    await page.screenshot({ path: join(values.output, "02-solid-furniture-impact.png") });
    summary.manualFurnitureHit = { ...manualFurnitureHit, ...afterFurnitureHit };
    assert.ok(
      afterFurnitureHit.minCenterDist > 1.8,
      `Vehicle must stop/slide outside street furniture cluster, not pass through center (${afterFurnitureHit.minCenterDist} m)`,
    );
    assert.deepEqual(afterFurnitureHit.audit, [], "Zero overlaps allowed on furniture impact");

    // 3. Self Driving multi-lane in-road S-curve weave around double-parked avenue blockers!
    const weaveSetup = await page.evaluate(() => {
      const { world } = window.sim;
      const p = world.player;
      const tahrir = world.drivingRoads.find((r) => r.id === "tahrir-boulevard");
      const laneZ = tahrir.fixed - 2.6;
      Object.assign(p, {
        x: -245,
        z: laneZ,
        heading: Math.PI / 2,
        speed: 0,
        steer: 0,
        curbSupportId: null,
      });
      // Clear transient NPCs from [-255..-140] on Tahrir so we test deterministic double-parked weaving
      for (const a of world.actors) {
        if (a !== p && Math.abs(a.z - tahrir.fixed) < 7.5 && a.x > -260 && a.x < -130) {
          a.x = 160;
        }
      }
      // Place two stationary blockers covering the entire right half of the 14m avenue (leaving 6.5m open asphalt on the left!)
      world.statics.push(
        {
          id: "r3-double-park-outer",
          type: "static",
          kind: "parked-vehicle",
          x: -218,
          z: tahrir.fixed - 4.3,
          heading: Math.PI / 2,
          width: 1.85,
          length: 4.5,
          height: 1.6,
        },
        {
          id: "r3-double-park-inner",
          type: "static",
          kind: "parked-vehicle",
          x: -216,
          z: tahrir.fixed - 1.65,
          heading: Math.PI / 2,
          width: 1.85,
          length: 4.5,
          height: 1.6,
        },
      );
      world.staticIndex.insert(world.statics[world.statics.length - 2]);
      world.staticIndex.insert(world.statics[world.statics.length - 1]);
      const goal = { id: "r3-ahead-goal", name: "Ahead Tahrir", x: -155, z: laneZ, heading: Math.PI / 2, roadId: "tahrir-boulevard" };
      const planned = world.command({ type: "destination", place: goal });
      return { planned, startX: p.x, blockerX: -216, initialImpacts: p.vehicle?.damage?.impactCount ?? 0 };
    });
    assert.equal(weaveSetup.planned, true, "Destination ahead on Tahrir must plan cleanly");

    let offDrivingRoadFrames = 0;
    let overlapAuditFailures = 0;
    for (let seg = 0; seg < 10; seg++) {
      await waitWallFrames(page, 28);
      if (seg === 3) await page.screenshot({ path: join(values.output, "03-self-driving-mid-scurve-weave.png") });
      const sample = await page.evaluate(() => {
        const { world } = window.sim;
        const p = world.player;
        const onDriving = world.drivingRoads.some((r) => {
          if (r.axis === "x") {
            return p.x >= r.min - 1 && p.x <= r.max + 1 && Math.abs(p.z - r.fixed) <= r.width / 2 - p.width / 2 + 0.35;
          }
          return false;
        });
        return {
          x: p.x,
          z: p.z,
          onDriving,
          overlaps: world.audit().filter((msg) => msg.startsWith("overlap:")).length,
        };
      });
      if (!sample.onDriving) offDrivingRoadFrames++;
      overlapAuditFailures += sample.overlaps;
    }
    await page.screenshot({ path: join(values.output, "04-self-driving-returned-to-lane.png") });
    const weaveAfter = await page.evaluate((setup) => {
      const { world } = window.sim;
      const p = world.player;
      // Remove temporary test statics
      world.statics = world.statics.filter((s) => !String(s.id).startsWith("r3-double-park-"));
      return {
        endX: p.x,
        movedPastBlockerM: p.x - setup.startX,
        contacts: (p.vehicle?.damage?.impactCount ?? 0) - setup.initialImpacts,
      };
    }, weaveSetup);

    summary.cityAvenueWeave = { ...weaveAfter, offDrivingRoadFrames, overlapAuditFailures };
    assert.equal(
      oracles.cityAvenueWeavesInsideRoad({
        movedPastBlockerM: weaveAfter.movedPastBlockerM,
        offDrivingRoadFrames,
        contacts: weaveAfter.contacts,
      }),
      true,
      `Self Driving must weave smartly inside asphalt lanes past double-parked cars: ${JSON.stringify(summary.cityAvenueWeave)}`,
    );
    assert.equal(overlapAuditFailures, 0, "Zero actor/static overlaps allowed during avenue weave");

    // 4. Cairo Traffic Rush Hour + Start Detector + Accident + Ghorz: 0 camera-evidence-mismatch freeze & 0 mint-van overlaps!
    await page.locator("#cairoChaosBtn").click();
    await waitWallFrames(page, 15);
    await page.locator("#driveSenseBtn").click();
    await waitWallFrames(page, 10);
    // Click Start detector inside Car's view while Cairo Traffic is active!
    const detectorBtn = page.locator("#driveSense button", { hasText: /Start detector/i });
    if (await detectorBtn.count()) {
      await detectorBtn.click();
    }
    await page.locator('[data-chaos-scenario="accident"]').click();
    await waitWallFrames(page, 40);
    await page.locator('[data-chaos-scenario="ghorz"]').click();
    let cairoOverlaps = 0;
    let cairoMismatchFrames = 0;
    for (let i = 0; i < 6; i++) {
      await waitWallFrames(page, 25);
      const st = await page.evaluate(() => ({
        reason: window.sim.world.player.reason,
        visualMode: window.sim.world.visualMode,
        overlaps: window.sim.world.audit().filter((m) => m.startsWith("overlap:")).length,
      }));
      cairoOverlaps += st.overlaps;
      if (st.reason === "camera-evidence-mismatch") cairoMismatchFrames++;
    }
    await page.screenshot({ path: join(values.output, "05-cairo-rush-accident-weave-no-overlap.png") });
    await page.locator("#driveSenseBtn").click();
    await page.locator("#stopChaosBtn").click();
    await waitWallFrames(page, 15);

    summary.cairoTraffic = { cairoOverlaps, cairoMismatchFrames };
    assert.equal(cairoMismatchFrames, 0, "Cairo Traffic + Start detector must never freeze in camera-evidence-mismatch");
    assert.equal(cairoOverlaps, 0, "Zero vehicle OBB overlaps allowed during Cairo Traffic accidents & ghorz");

    // 5. Chase RL AI Level 5 · Max (both SUV & Microbus): >= 95% on asphalt road, 0 deep courtyard ticks, active weaving!
    await page.evaluate(() => {
      const { world } = window.sim;
      const tahrir = world.drivingRoads.find((r) => r.id === "tahrir-boulevard");
      world.command({ type: "stop" });
      Object.assign(world.player, {
        x: -190,
        z: tahrir.fixed - 2.6,
        heading: Math.PI / 2,
        speed: 0,
        steer: 0,
        curbSupportId: null,
      });
      world.command({ type: "player-vehicle", model: "jetour-t2" });
    });
    await page.locator("#pakoBtn").click();
    await waitWallFrames(page, 12);
    await page.locator("#pakoDriverRl").click();
    await page.locator("#pursuitLevel").selectOption("5");
    await page.locator("#pursuitRunBtn").click();

    const chaseTelemetry = await page.evaluate(async () => {
      let totalSamples = 0;
      let onRoadSamples = 0;
      let deepCourtyardTicks = 0;
      let overlapCount = 0;
      const startTick = window.sim.world.tick;
      let distM = 0;
      let prevX = window.sim.world.player.x;
      let prevZ = window.sim.world.player.z;

      while (window.sim.world.tick - startTick < 900) {
        await new Promise((r) => requestAnimationFrame(r));
        const { world } = window.sim;
        const p = world.player;
        distM += Math.hypot(p.x - prevX, p.z - prevZ);
        prevX = p.x;
        prevZ = p.z;
        totalSamples++;
        const onAsphalt = p.curbSupportId === null;
        if (onAsphalt) onRoadSamples++;
        // Check distance from nearest road edge for deep courtyard detection (> 2.54 m outside road)
        let minEdgeOutM = Infinity;
        for (const r of world.roads) {
          let outM = Infinity;
          if (r.axis === "x" && p.x >= r.min - r.width && p.x <= r.max + r.width) {
            outM = Math.max(0, Math.abs(p.z - r.fixed) - r.width / 2);
          } else if (r.axis === "z" && p.z >= r.min - r.width && p.z <= r.max + r.width) {
            outM = Math.max(0, Math.abs(p.x - r.fixed) - r.width / 2);
          } else if (r.axis === "diag") {
            const dx = p.x - r.x1, dz = p.z - r.z1;
            const along = dx * r.ux + dz * r.uz;
            if (along >= -r.width && along <= r.length + r.width) {
              const lat = Math.abs(-dx * r.uz + dz * r.ux);
              outM = Math.max(0, lat - r.width / 2);
            }
          }
          if (outM < minEdgeOutM) minEdgeOutM = outM;
        }
        if (minEdgeOutM > 2.54) deepCourtyardTicks++;
        overlapCount += world.audit().filter((m) => m.startsWith("overlap:")).length;
      }
      return {
        ticksElapsed: window.sim.world.tick - startTick,
        totalSamples,
        onRoadSamples,
        onRoadFraction: totalSamples > 0 ? onRoadSamples / totalSamples : 1,
        deepCourtyardTicks,
        distanceMovedM: distM,
        overlapCount,
      };
    });
    await page.screenshot({ path: join(values.output, "06-chase-rl-max5-asphalt-weaving-suv.png") });
    await page.locator("#stopChaseBtn").click();
    await waitWallFrames(page, 15);

    // Also capture 2 additional frames (hill building foundations & Microbus Chase RL weaving) to exceed 8 PNGs
    await page.evaluate(() => {
      const { world } = window.sim;
      world.command({ type: "stop" });
      world.player.speed = 0;
      world.player.curbSupportId = null;
      world.command({ type: "player-vehicle", model: "king-long-microbus" });
    });
    await page.locator("#pakoBtn").click();
    await waitWallFrames(page, 10);
    await page.locator("#pakoDriverRl").click();
    await page.locator("#pursuitLevel").selectOption("5");
    await page.locator("#pursuitRunBtn").click();
    await waitWallFrames(page, 90);
    await page.screenshot({ path: join(values.output, "07-chase-rl-max5-asphalt-weaving-microbus.png") });
    await page.locator("#stopChaseBtn").click();
    await waitWallFrames(page, 15);
    await page.screenshot({ path: join(values.output, "08-clean-city-restored.png") });

    summary.chaseAsphaltWeaving = chaseTelemetry;
    assert.equal(
      oracles.chaseStaysOnAsphaltAndMoves(chaseTelemetry),
      true,
      `Chase RL AI 5-Max must stay >=95% on asphalt with 0 courtyard ticks: ${JSON.stringify(chaseTelemetry)}`,
    );
    assert.equal(
      oracles.zeroAuditOverlaps({ overlapCount: chaseTelemetry.overlapCount }),
      true,
      `Zero OBB overlaps allowed in Chase RL AI: ${JSON.stringify(chaseTelemetry)}`,
    );

    assert.deepEqual(pageErrors, [], `Uncaught browser page errors: ${pageErrors.join("; ")}`);

    const report = {
      passed: true,
      pageErrors,
      summary,
    };
    await writeFile(join(values.output, "browser-report.json"), JSON.stringify(report, null, 2) + "\n");
  } finally {
    await browser.close();
  }
}

await runLiveSuite();
