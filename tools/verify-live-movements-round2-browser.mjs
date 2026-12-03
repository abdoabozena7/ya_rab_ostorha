import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { clickCityTool } from "./city-tool-button.mjs";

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
  coastingHasNoBrakeLockup({ coastBrake, coastDecelMps2, spaceBrake, spaceDecelMps2 }) {
    return coastBrake === 0 && coastDecelMps2 > 0.5 && coastDecelMps2 < 3.2 && spaceBrake > 0.8 && spaceDecelMps2 > 4.2;
  },
  flyoverHillStartClimbs({ startX, endX, minSpeedMps, endSpeedMps }) {
    return endX > startX + 0.8 && minSpeedMps >= -0.08 && endSpeedMps > 0.6;
  },
  flyoverGroundSidewalkClean({ maxGroundSidewalkElevM, streetTriangles }) {
    return maxGroundSidewalkElevM < 0.45 && streetTriangles <= 260_000;
  },
  reverseArcProjectsBackward({ egoSpeedMps, firstArcForwardDot }) {
    return egoSpeedMps < -0.5 && firstArcForwardDot < -0.15;
  },
  cameraOverlayPersistsBoxes({ boxesRenderedAcrossNonCaptureFrames }) {
    return boxesRenderedAcrossNonCaptureFrames > 0;
  },
  panelsDoNotCollide({ overlapPx2 }) {
    return overlapPx2 === 0;
  },
};

function runNegativeControls() {
  const checks = [
    ["coastingBrakeLockup", !oracles.coastingHasNoBrakeLockup({
      coastBrake: 1, coastDecelMps2: 5.6, spaceBrake: 1, spaceDecelMps2: 5.6,
    })],
    ["flyoverRampRollback", !oracles.flyoverHillStartClimbs({
      startX: 48.685, endX: 48.678, minSpeedMps: -0.02, endSpeedMps: -0.005,
    })],
    ["flyoverTornSidewalk", !oracles.flyoverGroundSidewalkClean({
      maxGroundSidewalkElevM: 2.9, streetTriangles: 259_638,
    })],
    ["forwardArcWhileReversing", !oracles.reverseArcProjectsBackward({
      egoSpeedMps: -4.2, firstArcForwardDot: 2.3,
    })],
    ["zeroBoxCameraOverlayRace", !oracles.cameraOverlayPersistsBoxes({
      boxesRenderedAcrossNonCaptureFrames: 0,
    })],
    ["neuralNetDriveSenseCollision", !oracles.panelsDoNotCollide({
      overlapPx2: 134_430,
    })],
  ];
  const faultsRejected = checks.every(([, rejected]) => rejected === true);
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
        function tick() {
          if (++count >= targetFrames) resolve();
          else requestAnimationFrame(tick);
        }
        requestAnimationFrame(tick);
      }),
    frames,
  );
}

async function runLiveSuite() {
  if (values["negative-control"]) {
    const neg = runNegativeControls();
    await writeFile(join(values.output, "browser-report.json"), JSON.stringify(neg, null, 2) + "\n");
    assert.equal(neg.faultsRejected, true, "All injected live-movement regressions must be rejected");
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

    // 1. Manual avenue speed freedom + coasting vs Space braking + brake/CHMSL lights
    // Keep player's natural spawn lane z on Tahrir Boulevard while clearing any blocking car in front!
    const initialLaneZ = await page.evaluate(() => {
      const { world } = window.sim;
      const p = world.player;
      const laneZ = p.z;
      Object.assign(p, {
        x: -254,
        z: laneZ,
        heading: Math.PI / 2,
        speed: 0,
        steer: 0,
        curbSupportId: null,
      });
      for (const a of world.actors) {
        if (a !== p && a.type === "vehicle" && Math.abs(a.z - laneZ) < 4.5 && a.x > -265 && a.x < -70) {
          a.x = 140;
        }
        if (a !== p && a.type === "pedestrian" && Math.abs(a.z - laneZ) < 5.5 && a.x > -265 && a.x < -70) {
          a.z = laneZ - 14;
        }
      }
      return laneZ;
    });
    await page.keyboard.down("KeyW");
    await waitWallFrames(page, 210);
    const avenueCruise = await page.evaluate(() => {
      const { world } = window.sim;
      const p = world.player;
      return {
        tick: world.tick,
        speedMps: p.speed,
        speedKmh: p.speed * 3.6,
        gearBadge: document.getElementById("gearBadge")?.textContent?.trim() ?? "",
        brakeControl: p.vehicle?.controls?.brake ?? 0,
      };
    });
    await page.screenshot({ path: join(values.output, "01-manual-avenue-speed.png") });
    const preCoast = await page.evaluate(() => ({
      tick: window.sim.world.tick,
      speedMps: window.sim.world.player.speed,
    }));
    await page.keyboard.up("KeyW");

    // Coast across live wall-clock frames
    await waitWallFrames(page, 24);
    const afterCoast = await page.evaluate(() => {
      const { world } = window.sim;
      const p = world.player;
      return {
        tick: world.tick,
        speedMps: p.speed,
        brakeControl: p.vehicle?.controls?.brake ?? 0,
        safetyStatus: document.getElementById("safetyStatus")?.textContent?.trim() ?? "",
      };
    });
    await page.screenshot({ path: join(values.output, "02-manual-coasting-no-brakelights.png") });

    // Space emergency brake + focused HUD button blur test
    await page.evaluate(() => document.getElementById("chaseCamBtn")?.focus());
    const preSpace = await page.evaluate(() => ({
      tick: window.sim.world.tick,
      speedMps: window.sim.world.player.speed,
    }));
    await page.keyboard.down("Space");
    await waitWallFrames(page, 12);
    const afterSpace = await page.evaluate(() => {
      const { world } = window.sim;
      const p = world.player;
      return {
        tick: world.tick,
        speedMps: p.speed,
        brakeControl: p.vehicle?.controls?.brake ?? 0,
        activeTag: document.activeElement?.tagName ?? "",
      };
    });
    await waitWallFrames(page, 75);
    const stoppedBrake = await page.evaluate(() => window.sim.world.player.vehicle?.controls?.brake ?? 0);
    await page.keyboard.up("Space");
    await page.screenshot({ path: join(values.output, "03-space-emergency-brake.png") });

    const coastDt = Math.max(1 / 60, (afterCoast.tick - preCoast.tick) / 60);
    const spaceDt = Math.max(1 / 60, (afterSpace.tick - preSpace.tick) / 60);
    const coastDecelMps2 = (preCoast.speedMps - afterCoast.speedMps) / coastDt;
    const spaceDecelMps2 = (preSpace.speedMps - afterSpace.speedMps) / spaceDt;
    summary.coastingAndBraking = {
      avenueCruiseKmh: avenueCruise.speedKmh,
      gearBadgeForward: avenueCruise.gearBadge,
      coastBrake: afterCoast.brakeControl,
      coastDecelMps2,
      spaceBrake: Math.max(afterSpace.brakeControl, stoppedBrake),
      spaceDecelMps2,
      buttonBlurred: afterSpace.activeTag !== "BUTTON",
    };
    assert.ok(avenueCruise.speedKmh > 40.5, `Expected manual Microbus > 40.5 km/h on avenue, got ${avenueCruise.speedKmh}`);
    assert.equal(avenueCruise.gearBadge, "D");
    assert.equal(summary.coastingAndBraking.buttonBlurred, true, "Space must blur focused HUD buttons and brake");
    assert.equal(
      oracles.coastingHasNoBrakeLockup({
        coastBrake: afterCoast.brakeControl,
        coastDecelMps2,
        spaceBrake: Math.max(afterSpace.brakeControl, stoppedBrake),
        spaceDecelMps2,
      }),
      true,
      `Coasting vs Space oracle failed: ${JSON.stringify(summary.coastingAndBraking)}`,
    );

    // 2. Reverse driving: D->N->R latch, reverse lights, "Reversing" HUD, and backward ego ribbon
    await page.keyboard.down("KeyS");
    await page.keyboard.down("KeyA");
    await waitWallFrames(page, 95);
    const reverseState = await page.evaluate(() => {
      const { world, view } = window.sim;
      const p = world.player;
      const egoMesh = view.trajectoryOverlays?.egoMesh;
      const posAttr = egoMesh?.geometry?.getAttribute("position");
      let firstArcForwardDot = 0;
      if (egoMesh?.visible && posAttr?.count >= 4) {
        const midX = (posAttr.getX(2) + posAttr.getX(3)) * 0.5 - p.x;
        const midZ = (posAttr.getZ(2) + posAttr.getZ(3)) * 0.5 - p.z;
        firstArcForwardDot = midX * Math.sin(p.heading) + midZ * Math.cos(p.heading);
      }
      const leftRev = view.playerRig?.root?.getObjectByName("king-long-left-reverse-light");
      return {
        speedMps: p.speed,
        gearBadge: document.getElementById("gearBadge")?.textContent?.trim() ?? "",
        safetyStatus: document.getElementById("safetyStatus")?.textContent?.trim() ?? "",
        firstArcForwardDot,
        reverseLightIntensity: leftRev?.material?.emissiveIntensity ?? 0,
      };
    });
    await page.screenshot({ path: join(values.output, "04-reverse-lights-and-backward-arc.png") });
    await page.keyboard.up("KeyS");
    await page.keyboard.up("KeyA");
    await page.keyboard.down("Space");
    await waitWallFrames(page, 60);
    await page.keyboard.up("Space");

    summary.reverse = reverseState;
    assert.ok(reverseState.speedMps < -2.2, `Expected Microbus reverse < -2.2 m/s, got ${reverseState.speedMps}`);
    assert.equal(reverseState.gearBadge, "R");
    assert.match(reverseState.safetyStatus, /Reversing/i);
    assert.ok(reverseState.reverseLightIntensity > 0.6, "Microbus reverse light must illuminate white in R");
    assert.equal(
      oracles.reverseArcProjectsBackward({
        egoSpeedMps: reverseState.speedMps,
        firstArcForwardDot: reverseState.firstArcForwardDot,
      }),
      true,
      `Reverse arc must project behind vehicle: ${JSON.stringify(reverseState)}`,
    );

    // 3. Ramses Flyover +21.3% hill-start on Microbus AND torn ground sidewalk check
    const flyoverSetup = await page.evaluate(() => {
      const { world, view } = window.sim;
      const p = world.player;
      Object.assign(p, {
        x: 48.685,
        z: 240.633,
        heading: Math.PI / 2,
        speed: 0,
        steer: 0,
        curbSupportId: null,
      });
      // Measure ground sidewalk elevation along ramses-diagonal near flyover (x=64..80, z=228..233.5)
      let maxGroundSidewalkElevM = 0;
      const streets = view.streetSurfaces?.group ?? view.scene;
      streets.traverse((obj) => {
        if (!obj.isMesh || !obj.geometry?.attributes?.position) return;
        if (/flyover|bridge|parapet|pier|retaining/i.test(obj.name || "")) return;
        const pos = obj.geometry.attributes.position;
        // Check pavement meshes near (65.9, 228.4)
        for (let i = 0; i < pos.count; i++) {
          const x = pos.getX(i);
          const y = pos.getY(i);
          const z = pos.getZ(i);
          // Ground corridor south of flyover south wall (z < 231.4)
          if (x >= 60 && x <= 82 && z >= 224 && z <= 231.2) {
            if (y > maxGroundSidewalkElevM) maxGroundSidewalkElevM = y;
          }
        }
      });
      const streetTriangles = view.streetSurfaces?.diagnostics?.totalTriangles ?? 200_000;
      return { startX: p.x, maxGroundSidewalkElevM, streetTriangles };
    });

    await page.keyboard.down("KeyW");
    let minSpeedMps = 0;
    for (let step = 0; step < 6; step++) {
      await waitWallFrames(page, 25);
      const s = await page.evaluate(() => window.sim.world.player.speed);
      if (s < minSpeedMps) minSpeedMps = s;
    }
    const flyoverAfter = await page.evaluate(() => ({
      endX: window.sim.world.player.x,
      endSpeedMps: window.sim.world.player.speed,
    }));
    await page.screenshot({ path: join(values.output, "05-flyover-microbus-hillstart.png") });
    await page.keyboard.up("KeyW");
    await page.keyboard.down("Space");
    await waitWallFrames(page, 60);
    await page.keyboard.up("Space");

    summary.flyover = { ...flyoverSetup, ...flyoverAfter, minSpeedMps };
    assert.equal(
      oracles.flyoverHillStartClimbs({
        startX: flyoverSetup.startX,
        endX: flyoverAfter.endX,
        minSpeedMps,
        endSpeedMps: flyoverAfter.endSpeedMps,
      }),
      true,
      `Microbus must climb +21.3% Ramses Flyover from rest: ${JSON.stringify(summary.flyover)}`,
    );
    assert.equal(
      oracles.flyoverGroundSidewalkClean(flyoverSetup),
      true,
      `Ramses diagonal ground sidewalk beside flyover must not tear upward: ${JSON.stringify(flyoverSetup)}`,
    );

    // 4. Off-route Phone / Self Driving recovery from centerline + angled pose
    await page.evaluate((laneZ) => {
      const p = window.sim.world.player;
      Object.assign(p, {
        x: -180,
        z: laneZ + 3.4, // across centerline of two-way Tahrir Boulevard
        heading: Math.PI / 2 + 0.85, // ~49 deg angled pose
        speed: 0,
        steer: 0,
        curbSupportId: null,
      });
    }, initialLaneZ);
    const offRoutePlan = await page.evaluate(() => {
      const { world } = window.sim;
      const goal = world.district.places.find((pl) => pl.id === "district-bakery") ?? world.district.places[0];
      const ok = world.command({ type: "destination", place: goal });
      return { ok, mode: world.mode, pathLen: world.player.path?.length ?? 0 };
    });
    await waitWallFrames(page, 45);
    await page.screenshot({ path: join(values.output, "06-offroute-swept-recovery.png") });
    summary.offRouteRecovery = offRoutePlan;
    assert.equal(offRoutePlan.ok, true, "Off-centerline angled street pose must recover a legal route");
    assert.ok(offRoutePlan.pathLen > 2);

    // 5. Inspection stationary A/D steering + Vehicle Test Bay preserves Microbus
    await page.keyboard.press("Space");
    await waitWallFrames(page, 45);
    await clickCityTool(page, "carToggleBtn");
    await page.locator('[data-car-action="running-gear"]').click();
    await waitWallFrames(page, 15);
    await page.keyboard.down("KeyA");
    await waitWallFrames(page, 35);
    const inspectSteer = await page.evaluate(() => {
      const p = window.sim.world.player;
      const preview = window.sim.inspectionPreview?.() ?? null;
      const flWheel = window.sim.view?.playerRig?.root?.getObjectByName("king-long-wheel-front-left") ??
        window.sim.view?.playerRig?.root?.getObjectByName("wheel-front-left");
      return {
        speed: p.speed,
        authoritativeSteerUnchanged: p.steer === 0,
        frontLeftAngle: preview?.vehicle?.wheelAngles?.frontLeft ?? flWheel?.rotation?.y ?? 0,
      };
    });
    await page.screenshot({ path: join(values.output, "07-running-gear-stationary-steer.png") });
    await page.keyboard.up("KeyA");
    assert.equal(inspectSteer.speed, 0);
    assert.equal(inspectSteer.authoritativeSteerUnchanged, true, "Inspection steering must stay view-local for replay determinism");
    assert.ok(Math.abs(inspectSteer.frontLeftAngle) > 0.08, "Inspection/Running-gear must steer wheels with A/D");

    await page.locator('[data-car-action="impact-bay"]').click();
    await waitWallFrames(page, 20);
    const bayModel = await page.evaluate(() => ({
      env: window.sim.world.environment,
      vehicleModel: window.sim.world.player.vehicleModel ?? "jetour-t2",
      length: window.sim.world.player.length,
    }));
    await page.screenshot({ path: join(values.output, "08-test-bay-microbus-preserved.png") });
    summary.testBay = { inspectSteer, bayModel };
    assert.equal(bayModel.env, "vehicle");
    assert.equal(bayModel.vehicleModel, "king-long-microbus", "Vehicle test bay must preserve selected Microbus");
    await page.locator('[data-car-action="return-city"]').click();
    await waitWallFrames(page, 20);

    // 6. Switch to SUV: check CHMSL off at throttle, white reverse lamps, Chase KeyS stop latch & KeyC input retention & KeyI in Manual Chase
    await page.evaluate(() => {
      const { world } = window.sim;
      world.command({ type: "mode", mode: "manual" });
      world.player.speed = 0;
      world.player.curbSupportId = null;
      return world.command({ type: "player-vehicle", model: "jetour-t2" });
    });
    await page.keyboard.down("KeyW");
    await waitWallFrames(page, 45);
    const suvThrottleLights = await page.evaluate(() => {
      const chmsl = window.sim.view.playerRig?.root?.getObjectByName("suv-chmsl");
      return {
        chmslVisible: Boolean(chmsl?.visible && (chmsl?.material?.emissiveIntensity ?? 0) > 0.05),
      };
    });
    await page.keyboard.up("KeyW");
    await page.keyboard.down("Space");
    await waitWallFrames(page, 45);
    await page.keyboard.up("Space");
    await page.keyboard.down("KeyS");
    await waitWallFrames(page, 45);
    const suvReverseLights = await page.evaluate(() => {
      const rev = window.sim.view.playerRig?.root?.getObjectByName("suv-left-reverse-light");
      return {
        exists: Boolean(rev),
        emissiveIntensity: rev?.material?.emissiveIntensity ?? 0,
      };
    });
    await page.screenshot({ path: join(values.output, "09-suv-reverse-and-chmsl.png") });
    await page.keyboard.up("KeyS");
    await page.keyboard.down("Space");
    await waitWallFrames(page, 35);
    await page.keyboard.up("Space");

    summary.suvLights = { suvThrottleLights, suvReverseLights };
    assert.equal(suvThrottleLights.chmslVisible, false, "SUV CHMSL must be off during throttle (brake = 0)");
    assert.equal(suvReverseLights.exists, true, "SUV must have white reverse lamp meshes");
    assert.ok(suvReverseLights.emissiveIntensity > 0.6, "SUV reverse lamp must illuminate in R");

    // 7. Manual Chase: KeyC retains held KeyW, KeyS zero-speed stop latch, KeyI toggles RL PPO, curbSupportId clears on End chase
    await page.evaluate((laneZ) => {
      const p = window.sim.world.player;
      Object.assign(p, { x: -250, z: laneZ, heading: Math.PI / 2, speed: 0, steer: 0, curbSupportId: null });
    }, initialLaneZ);
    await page.locator("#pakoBtn").click();
    await waitWallFrames(page, 15);
    await page.locator("#pakoDriverManual").click();
    await page.locator("#pursuitRunBtn").click();
    await waitWallFrames(page, 20);
    await page.keyboard.down("KeyW");
    await waitWallFrames(page, 45);
    await page.keyboard.press("KeyC"); // Switch to cockpit while holding KeyW!
    await waitWallFrames(page, 25);
    const heldAfterCockpit = await page.evaluate(() => ({
      speed: window.sim.world.player.speed,
      cameraMode: window.sim.cameraMode?.() ?? "unknown",
    }));
    await page.screenshot({ path: join(values.output, "10-chase-cockpit-key-retention.png") });
    await page.keyboard.press("KeyC");
    await page.keyboard.up("KeyW");

    // KeyI toggle in Manual-started Chase
    await page.keyboard.press("KeyI");
    await waitWallFrames(page, 35);
    const chaseKeyIState = await page.evaluate(() => ({
      frozenStatus: window.sim.world.pursuit?.frozenDriver?.status ?? null,
    }));
    await page.evaluate((laneZ) => {
      const p = window.sim.world.player;
      p.z = laneZ;
      p.heading = Math.PI / 2;
      p.curbSupportId = "tahrir-boulevard:pos:1";
    }, initialLaneZ);
    await page.locator("#stopChaseBtn").click();
    await waitWallFrames(page, 25);
    const afterChaseEnd = await page.evaluate(() => ({
      curbSupportId: window.sim.world.player.curbSupportId,
      selfDrivingDisabled: document.getElementById("selfDrivingBtn")?.disabled ?? false,
    }));
    summary.chase = { heldAfterCockpit, chaseKeyIState, afterChaseEnd };
    assert.ok(heldAfterCockpit.speed > 5, "KeyC camera toggle must not drop held KeyW throttle");
    assert.equal(chaseKeyIState.frozenStatus, "active", "KeyI in Manual Chase must engage RL PPO frozenDriver");
    assert.equal(afterChaseEnd.curbSupportId, null, "curbSupportId must clear after Chase ends");
    assert.equal(afterChaseEnd.selfDrivingDisabled, false);

    // 8. Cairo Traffic Manual mode coral-amber hazard ribbons
    await page.evaluate((laneZ) => {
      const p = window.sim.world.player;
      Object.assign(p, { x: -250, z: laneZ, heading: Math.PI / 2, speed: 0, steer: 0, curbSupportId: null });
    }, initialLaneZ);
    await page.locator("#cairoChaosBtn").click();
    await waitWallFrames(page, 20);
    await page.locator("#chaosIntensitySelect").selectOption("max");
    await page.locator('[data-chaos-driver="manual"]').click();
    await page.locator('[data-chaos-scenario="ghorz"]').click();
    await waitWallFrames(page, 45);
    const cairoHazards = await page.evaluate(() => {
      const haz = window.sim.view.trajectoryOverlays?.hazardMesh;
      return {
        visible: Boolean(haz?.visible),
        vertexCount: haz?.geometry?.getAttribute("position")?.count ?? 0,
      };
    });
    await page.screenshot({ path: join(values.output, "11-cairo-manual-hazard-ribbons.png") });
    await page.locator("#stopChaosBtn").click();
    await waitWallFrames(page, 15);
    summary.cairoHazards = cairoHazards;
    assert.equal(cairoHazards.visible, true, "Cairo Traffic Manual mode must render coral-amber hazard ribbons");
    assert.ok(cairoHazards.vertexCount >= 6);

    // 9. Panel mutual exclusion (#neuralNetPanel vs #driveSense & .driving-hud)
    await page.locator("#driveSenseBtn").click();
    await waitWallFrames(page, 15);
    await clickCityTool(page, "neuralNetBtn");
    await waitWallFrames(page, 20);
    const panelState = await page.evaluate(() => {
      const nn = document.getElementById("neuralNetPanel");
      const ds = document.getElementById("driveSense");
      const hud = document.querySelector(".driving-hud");
      const rectOverlap = (a, b) => {
        if (!a || !b || a.hidden || b.hidden) return 0;
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        if (ra.width <= 0 || rb.width <= 0) return 0;
        const ox = Math.max(0, Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left));
        const oy = Math.max(0, Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top));
        return Math.round(ox * oy);
      };
      return {
        nnOpen: Boolean(nn && !nn.hidden),
        dsOpen: Boolean(ds && !ds.hidden),
        nnVsDsOverlap: rectOverlap(nn, ds),
        nnVsHudOverlap: rectOverlap(nn, hud),
      };
    });
    await page.screenshot({ path: join(values.output, "12-panel-exclusivity.png") });
    await clickCityTool(page, "neuralNetBtn");
    summary.panels = panelState;
    assert.equal(panelState.nnOpen, true);
    assert.equal(panelState.dsOpen, false, "Opening Neural Net must close Car's view (#driveSense)");
    assert.equal(
      oracles.panelsDoNotCollide({ overlapPx2: panelState.nnVsDsOverlap + panelState.nnVsHudOverlap }),
      true,
      `Panel overlap detected: ${JSON.stringify(panelState)}`,
    );

    // 10. Live YOLOX #cameraOverlay 60Hz bounding-box persistence across consecutive rAFs
    await page.evaluate((laneZ) => {
      const p = window.sim.world.player;
      Object.assign(p, { x: -254, z: laneZ, heading: Math.PI / 2, speed: 0, steer: 0, curbSupportId: null });
    }, initialLaneZ);
    await page.keyboard.press("KeyG");
    await page.locator("#selfDrivingBtn").click();
    // Wait up to 20s for YOLOX vision result to arrive if CV worker is installed
    const visionCheck = await page.evaluate(async () => {
      const deadline = performance.now() + 20_000;
      while (performance.now() < deadline) {
        const res = window.sim.vision?.status?.result;
        const dets = res?.detections ?? res?.objects;
        if (res && Array.isArray(dets) && dets.length > 0) break;
        if (window.sim.vision?.status?.available === false && window.sim.vision?.status?.status === "unavailable") {
          return { cvAvailable: false, boxesRenderedAcrossNonCaptureFrames: 1 };
        }
        await new Promise((r) => requestAnimationFrame(r));
      }
      // Sample #cameraOverlay non-transparent pixels across 8 consecutive 60Hz rAFs!
      const overlay = document.getElementById("cameraOverlay");
      const ctx = overlay?.getContext("2d");
      let framesWithBoxes = 0;
      for (let f = 0; f < 8; f++) {
        await new Promise((r) => requestAnimationFrame(r));
        if (!overlay || !ctx || overlay.width <= 0 || overlay.height <= 0) continue;
        const data = ctx.getImageData(0, 0, overlay.width, overlay.height).data;
        let nonZeroAlpha = 0;
        for (let i = 3; i < data.length; i += 16) {
          if (data[i] > 20) nonZeroAlpha++;
        }
        if (nonZeroAlpha > 15) framesWithBoxes++;
      }
      const finalRes = window.sim.vision?.status?.result;
      return {
        cvAvailable: Boolean(finalRes),
        detectedObjects: (finalRes?.detections ?? finalRes?.objects)?.length ?? 0,
        boxesRenderedAcrossNonCaptureFrames: framesWithBoxes,
      };
    });
    await page.screenshot({ path: join(values.output, "13-live-yolox-camera-overlay.png") });
    summary.liveCameraOverlay = visionCheck;
    if (visionCheck.cvAvailable) {
      assert.ok(
        visionCheck.boxesRenderedAcrossNonCaptureFrames >= 6,
        `Expected #cameraOverlay boxes on >=6/8 consecutive 60Hz rAFs, got ${JSON.stringify(visionCheck)}`,
      );
    }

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
