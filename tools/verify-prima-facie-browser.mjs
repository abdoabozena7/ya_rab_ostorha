import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    url: { type: "string" },
    output: { type: "string" },
    "negative-control": { type: "boolean", default: false },
  },
});
assert.ok(values.url && values.output, "Pass --url and --output");

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const RAW_KEBAB_RE = /\b(camera-evidence-mismatch|evasive-shift|district-road-limit|curb-speed-limit|accident-bypass|defensive-yield)\b/;

function verifyChecks(summary) {
  assert.equal(summary.pageErrors.length, 0, `Unexpected page errors: ${summary.pageErrors.join("; ")}`);
  assert.equal(summary.rawHudTokens.length, 0, `Raw kebab-case HUD tokens leaked: ${summary.rawHudTokens.join(", ")}`);
  assert.equal(summary.routeIsRibbonMesh, true, "3D planned route must be a ground-hugging ribbon mesh, not a 1px Line");
  assert.ok(summary.routeTrailingBehindM <= 4.5, `Route must trim behind ego cursor (got ${summary.routeTrailingBehindM}m)`);
  assert.equal(summary.egoTrajectoryVisibleWhileDriving, true, "Dynamic ego trajectory arc must render ahead of vehicle");
  assert.equal(summary.sensorOverlaysClean, true, "Sensor passes must hide all route/trajectory/forecast/recovery overlays");
  assert.equal(summary.forecastsActiveInSelfDriving, true, "Pedestrian forecast visuals must show in normal Metro driving");
  assert.equal(summary.maxGhostHorizonCount, 3, "Pedestrian forecast must support all 3 horizon silhouettes (0.5s, 1s, 2s)");
  assert.equal(summary.forecastsSurvivePause, true, "Pedestrian forecasts must remain visible across Pause");
  assert.equal(summary.mintVanOvertookIdlePlayer, true, "Ambient traffic behind idle player must change lanes and pass instead of deadlocking forever");
  assert.equal(summary.crosswalkDeadlockCount, 0, "Crosswalk pedestrians must not deadlock nose-to-nose in driving lanes");
  assert.ok(summary.focusedFarPedSpeedAfter2s >= 1.8, `Focused distant pedestrian must accelerate promptly (got ${summary.focusedFarPedSpeedAfter2s} m/s)`);
  assert.equal(summary.cockpitWheelLeftTurnsCCW, true, "KeyA (Left) must rotate cockpit steering wheel counter-clockwise (negative Z)");
  assert.equal(summary.cockpitWheelRightTurnsCW, true, "KeyD (Right) must rotate cockpit steering wheel clockwise (positive Z)");
  assert.equal(summary.microbusCockpitHasInteriorPillars, true, "Microbus cockpit must render interior A-pillars and hide exterior camera pole");
  assert.equal(summary.trailingTruckClearedByCamera, true, "Chase camera must lift/shorten so a trailing 3.35m truck never blocks the ego car");
  assert.equal(summary.parkedPickupHasDedicatedMesh, true, "Parked pickup must use dedicated pickup cab+bed geometry, not stretched sedan");
  assert.equal(summary.selfDrivingFallbackMovedOnStandalone, true, "Self Driving on standalone Python without CV venv must fall back cleanly and move > 18m");
  assert.equal(summary.cairoManualHidesStaleRoute, true, "Switching Cairo Traffic to Manual must hide stale Auto route");
  assert.equal(summary.nonMetroUiUpdatedLive, true, "Non-Metro environments must run updateUI() during animation frames");
  assert.equal(summary.labReturnClosedPakoSlab, true, "Returning from PAKO Lab to City must close empty workspace slab");
  assert.equal(summary.runningGearRestoredBodyShell, true, "Leaving Running gear back to Chase must restore vehicle body shell (cutaway=false)");
  assert.equal(summary.chaseToggleIReversible, true, "Pressing I twice in Chase must take manual control then restore RL PPO");
}

async function main() {
  const out = values.output;
  const report = {
    schema: 1,
    passed: false,
    negativeControl: Boolean(values["negative-control"]),
    faultsRejected: false,
    screenshots: [],
    summary: {},
  };

  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      args: ["--use-gl=angle", "--use-angle=d3d11", "--no-proxy-server"],
      timeout: 60_000,
    });
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1.5 });
    const pageErrors = [];
    const rawHudTokens = new Set();
    page.on("pageerror", (err) => pageErrors.push(err.stack ?? err.message));

    const snap = async (name) => {
      await page.screenshot({ path: join(out, name), timeout: 30_000 });
      report.screenshots.push(name);
      const statusText = await page.evaluate(() =>
        `${document.querySelector("#safetyStatus")?.textContent ?? ""} | ${document.querySelector("#cameraDecision")?.textContent ?? ""}`
      );
      const match = statusText.match(RAW_KEBAB_RE);
      if (match) rawHudTokens.add(match[0]);
    };

    if (values["negative-control"]) {
      // Prove the independent oracle catches broken steering sign, un-trimmed route tail, and raw kebab HUD leaks.
      const baseValid = {
        pageErrors: [],
        rawHudTokens: [],
        routeIsRibbonMesh: true,
        routeTrailingBehindM: 1.2,
        egoTrajectoryVisibleWhileDriving: true,
        sensorOverlaysClean: true,
        forecastsActiveInSelfDriving: true,
        maxGhostHorizonCount: 3,
        forecastsSurvivePause: true,
        mintVanOvertookIdlePlayer: true,
        crosswalkDeadlockCount: 0,
        focusedFarPedSpeedAfter2s: 2.4,
        cockpitWheelLeftTurnsCCW: true,
        cockpitWheelRightTurnsCW: true,
        microbusCockpitHasInteriorPillars: true,
        trailingTruckClearedByCamera: true,
        parkedPickupHasDedicatedMesh: true,
        selfDrivingFallbackMovedOnStandalone: true,
        cairoManualHidesStaleRoute: true,
        nonMetroUiUpdatedLive: true,
        labReturnClosedPakoSlab: true,
        runningGearRestoredBodyShell: true,
        chaseToggleIReversible: true,
      };
      for (const mutated of [
        { ...baseValid, cockpitWheelLeftTurnsCCW: false },
        { ...baseValid, routeTrailingBehindM: 42.2 },
        { ...baseValid, rawHudTokens: ["camera-evidence-mismatch"] },
        { ...baseValid, mintVanOvertookIdlePlayer: false },
        { ...baseValid, maxGhostHorizonCount: 2 },
      ]) {
        assert.throws(() => verifyChecks(mutated));
      }
      await page.goto(values.url, { waitUntil: "domcontentloaded", timeout: 60_000 });
      await page.waitForFunction(() => window.sim?.renderDiagnostics()?.renderedFrames >= 3, null, { timeout: 60_000 });
      await snap("negative-control-baseline.png");
      report.faultsRejected = true;
      report.passed = true;
      report.summary = { negativeCasesRejected: 5 };
      await writeFile(join(out, "browser-report.json"), JSON.stringify(report, null, 2) + "\n");
      return;
    }

    await page.goto(values.url, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await page.waitForFunction(
      () => window.sim?.renderDiagnostics()?.actors?.ready && window.sim.renderDiagnostics().renderedFrames >= 4,
      null,
      { timeout: 60_000 }
    );
    await snap("01-initial-spawn-sharp-and-pickup.png");

    // 1. Check parked pickup dedicated mesh & initial idle mint-van overtaking over 1350 ticks (~22.5s sim time).
    const idleAndPickup = await page.evaluate(() => {
      const { world, view } = window.sim;
      window.sim.pause(true);
      let vanOvertook = false;
      for (let i = 0; i < 1440; i++) {
        window.sim.step(1);
        const van = world.actors.find((a) => a.id === "traffic-33");
        if (van && van.x > world.player.x + 6) {
          vanOvertook = true;
          break;
        }
      }
      // Check crosswalk nose-to-nose deadlocks across all pedestrians
      const deadlockedCrosswalkPeds = world.actors.filter(
        (a) => a.type === "pedestrian" && a.wait >= 15 && Math.abs(a.speed) < 0.02
      ).length;
      view.sync(1);
      window.sim.pause(false);
      return {
        vanOvertook,
        deadlockedCrosswalkPeds,
        parkedPickupHasDedicatedMesh: Boolean(view.metroModels?.hasDedicatedShape?.("pickup")),
      };
    });
    await page.waitForTimeout(250);
    await snap("02-idle-after-overtake-no-van-deadlock.png");

    // 2. Check trailing 3.35m truck chase-camera anti-occlusion.
    const cameraTruckCheck = await page.evaluate(() => {
      const { world } = window.sim;
      const saved = world.actors.find((a) => a !== world.player && a.type === "vehicle");
      const orig = { ...saved };
      saved.kind = "truck";
      saved.width = 2.45;
      saved.length = 8.2;
      saved.x = world.player.x - 7.2;
      saved.z = world.player.z;
      saved.heading = world.player.heading;
      world.actorIndex.rebuild?.(world.actors);
      return orig;
    });
    await page.waitForTimeout(260);
    await snap("03-trailing-truck-camera-lifted.png");
    const camDiag = await page.evaluate((orig) => {
      const { world } = window.sim;
      const diag = window.sim.cinematicDiagnostics().camera;
      const saved = world.actors.find((a) => a.id === orig.id);
      if (saved) Object.assign(saved, orig);
      return diag;
    }, cameraTruckCheck);

    // 3. Cockpit steering wheel direction + Microbus interior A-pillars + camera pole hidden.
    await page.keyboard.press("KeyC");
    await page.waitForTimeout(180);
    await snap("04-microbus-cockpit-neutral-pillars.png");
    await page.keyboard.down("KeyA");
    await page.waitForTimeout(280);
    const steerLeftState = await page.evaluate(() => window.sim.cockpitDiagnostics?.() ?? null);
    await snap("05-microbus-cockpit-steer-left.png");
    await page.keyboard.up("KeyA");
    await page.keyboard.down("KeyD");
    await page.waitForTimeout(420);
    const steerRightState = await page.evaluate(() => window.sim.cockpitDiagnostics?.() ?? null);
    await snap("06-microbus-cockpit-steer-right.png");
    await page.keyboard.up("KeyD");
    await page.keyboard.press("KeyC");
    await page.keyboard.press("KeyC");
    await page.waitForTimeout(150);

    // 4. Standalone Self Driving fallback (simulate missing CV venv via capability intercept) + 3D route ribbon + cursor trimming + ego trajectory + 3-ghost pedestrian forecasts + Pause retention.
    await page.route("**/api/vision/capabilities", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          schemaVersion: 1,
          source: "camera-pixels",
          status: "disabled",
          available: false,
          error: "existing perception interpreter is missing",
          result: null,
        }),
      })
    );
    await page.locator("#selfDrivingBtn").click();
    await page.waitForFunction(() => window.sim.world.visualMode === "sensors-only" && window.sim.world.mode === "auto", null, { timeout: 10_000 });
    await page.unroute("**/api/vision/capabilities");
    await page.keyboard.press("KeyG");
    await page.waitForFunction(
      () => window.sim.world.metrics.distance >= 22 && window.sim.forecastDiagnostics().count > 0,
      null,
      { timeout: 15_000 }
    );
    await snap("07-self-driving-moving-route-and-forecasts.png");
    const selfDriveState = await page.evaluate(() => {
      const { world, view } = window.sim;
      const fd = window.sim.forecastDiagnostics();
      const rd = window.sim.routeAndTrajectoryDiagnostics?.() ?? null;
      return {
        distanceM: world.metrics.distance,
        speed: world.player.speed,
        visualMode: world.visualMode,
        reason: world.player.reason,
        forecastDiag: fd,
        routeDiag: rd,
        routeIsMesh: Boolean(view.route?.isMesh || view.route?.children?.some?.((c) => c.isMesh)),
      };
    });

    await page.locator("#pauseBtn").click();
    await page.waitForTimeout(300);
    const pausedForecastCount = await page.evaluate(() => window.sim.forecastDiagnostics().count);
    await snap("08-paused-forecasts-retained.png");
    await page.locator("#pauseBtn").click();

    // 5. Focused distant pedestrian full-rate acceleration.
    const focusedFarPedSpeedAfter2s = await page.evaluate(() => {
      const { world } = window.sim;
      const farPed = world.actors
        .filter((a) => a.type === "pedestrian")
        .sort((a, b) => Math.hypot(b.x - world.player.x, b.z - world.player.z) - Math.hypot(a.x - world.player.x, a.z - world.player.z))[0];
      farPed.speed = 0;
      window.sim.focusPersonForTest?.(farPed.id, "jog");
      for (let i = 0; i < 120; i++) window.sim.step(1);
      const speed = farPed.speed;
      window.sim.clearPersonFocusForTest?.();
      return speed;
    });

    // 6. Cairo Traffic Auto -> Manual stale route cleared & hazard trajectories.
    await page.locator("#cairoChaosBtn").click();
    await page.waitForTimeout(200);
    await page.locator("#chaosTriggerGhorzBtn").click();
    await page.waitForTimeout(1600);
    await snap("09-cairo-traffic-auto-trajectories.png");
    await page.locator("#chaosDriverBtn").click();
    await page.waitForTimeout(220);
    const cairoManualRouteVisible = await page.evaluate(() => Boolean(window.sim.view.route?.visible && window.sim.routeAndTrajectoryDiagnostics?.()?.routeVertexCount > 0));
    await snap("10-cairo-traffic-manual-clean-route.png");
    await page.locator("#stopChaosBtn").click();
    await page.waitForTimeout(180);

    // 7. Chase RL PPO + reversible KeyI toggle + escape route preview.
    await page.waitForFunction(() => window.sim.defaultChaseReady === true, null, { timeout: 15_000 });
    await page.locator("#pakoBtn").click();
    await page.locator("#pursuitRunBtn").click();
    await page.waitForTimeout(1600);
    await snap("11-chase-rl-escape-corridor.png");
    await page.keyboard.press("KeyI");
    const afterFirstI = await page.evaluate(() => window.sim.world.pursuit?.frozenDriver?.status ?? null);
    await page.keyboard.press("KeyI");
    const afterSecondI = await page.evaluate(() => window.sim.world.pursuit?.frozenDriver?.status ?? null);
    await page.locator("#stopChaseBtn").click();
    await page.locator("#pakoBtn").click();

    // 8. Round-trips: PAKO Lab -> City closes slab; Running gear -> Chase restores body shell; Vehicle bay updates UI live.
    await page.locator("#pakoBtn").click();
    await page.locator("#pako-training").click();
    await page.waitForTimeout(250);
    await page.locator("#labBtn").click();
    await page.waitForTimeout(250);
    const settingsHiddenAfterLabReturn = await page.evaluate(() => document.querySelector("#settingsPanel")?.hidden === true);
    await snap("12-after-lab-return-no-black-slab.png");

    const roundTripDiag = await page.evaluate(async () => {
      window.sim.carActionForTest?.("view", "running-gear");
      const inRunningGearCutaway = window.sim.playerInspectionState?.()?.cutaway;
      window.sim.carActionForTest?.("view", "chase");
      const afterChaseCutaway = window.sim.playerInspectionState?.()?.cutaway;
      window.sim.carActionForTest?.("impact-bay");
      const diagBefore = document.querySelector("#diagnostics")?.textContent ?? "";
      window.sim.carActionForTest?.("heavy-impact-run");
      await new Promise((r) => setTimeout(r, 420));
      const diagAfter = document.querySelector("#diagnostics")?.textContent ?? "";
      const speedHudInVehicleBay = Number(document.querySelector("#speedVal")?.textContent ?? "0");
      window.sim.carActionForTest?.("return-city");
      const afterReturnSensors = window.sim.playerInspectionState?.()?.sensors;
      return {
        inRunningGearCutaway,
        afterChaseCutaway,
        nonMetroHudTicked: diagAfter !== diagBefore && (speedHudInVehicleBay > 0 || window.sim.world.tick > 5),
        afterReturnSensors,
      };
    });
    await page.waitForTimeout(220);
    await snap("13-after-running-gear-and-bay-roundtrip.png");

    report.summary = {
      pageErrors,
      rawHudTokens: [...rawHudTokens],
      routeIsRibbonMesh: selfDriveState.routeIsMesh,
      routeTrailingBehindM: selfDriveState.routeDiag?.trailingBehindM ?? 999,
      egoTrajectoryVisibleWhileDriving: Boolean(selfDriveState.routeDiag?.egoArcActive),
      sensorOverlaysClean: Boolean(selfDriveState.routeDiag?.sensorOverlaysClean),
      forecastsActiveInSelfDriving: (selfDriveState.forecastDiag?.count ?? 0) > 0,
      maxGhostHorizonCount: selfDriveState.routeDiag?.maxSupportedGhostHorizons ?? 0,
      forecastsSurvivePause: pausedForecastCount > 0,
      mintVanOvertookIdlePlayer: idleAndPickup.vanOvertook,
      crosswalkDeadlockCount: idleAndPickup.deadlockedCrosswalkPeds,
      focusedFarPedSpeedAfter2s,
      cockpitWheelLeftTurnsCCW: Boolean(steerLeftState && steerLeftState.steeringWheelRotZ < -0.02),
      cockpitWheelRightTurnsCW: Boolean(steerRightState && steerRightState.steeringWheelRotZ > 0.02),
      microbusCockpitHasInteriorPillars: Boolean(
        steerLeftState && steerLeftState.hasInteriorPillars && steerLeftState.frontCameraMountHidden
      ),
      trailingTruckClearedByCamera: Boolean(camDiag && camDiag.eyeY >= 3.95 && camDiag.trailingVehicleAvoided),
      parkedPickupHasDedicatedMesh: idleAndPickup.parkedPickupHasDedicatedMesh,
      selfDrivingFallbackMovedOnStandalone: selfDriveState.distanceM >= 18,
      cairoManualHidesStaleRoute: cairoManualRouteVisible === false,
      nonMetroUiUpdatedLive: Boolean(roundTripDiag.nonMetroHudTicked),
      labReturnClosedPakoSlab: settingsHiddenAfterLabReturn,
      runningGearRestoredBodyShell: roundTripDiag.inRunningGearCutaway === true && roundTripDiag.afterChaseCutaway === false && roundTripDiag.afterReturnSensors === false,
      chaseToggleIReversible: afterFirstI === "manual" && afterSecondI === "active",
    };

    verifyChecks(report.summary);
    report.passed = true;
    await writeFile(join(out, "browser-report.json"), JSON.stringify(report, null, 2) + "\n");
  } finally {
    await writeFile(join(out, "browser-report.json"), JSON.stringify(report, null, 2) + "\n").catch(() => {});
    await browser?.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
