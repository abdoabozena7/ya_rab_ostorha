import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";

const args = process.argv.slice(2);
let baseUrl = "http://127.0.0.1:8000/";
let outDir = ".";
let negativeControl = false;

for (let i = 0; i < args.length; i++) {
  if (args[i] === "--url" && args[i + 1]) baseUrl = args[++i];
  else if (args[i] === "--out" && args[i + 1]) outDir = args[++i];
  else if (args[i] === "--negative-control") negativeControl = true;
}

const consoleErrors = [];
const pageErrors = [];

const browser = await chromium.launch({
  headless: true,
  args: ["--use-gl=angle", "--use-angle=d3d11", "--ignore-gpu-blocklist"],
});

try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 45000 });
  await page.waitForFunction(() => Boolean(window.sim?.world && window.sim?.renderDiagnostics), null, {
    timeout: 45000,
  });

  // Wait for initial shader prewarm & rendered frame
  await page.waitForFunction(() => (window.sim.renderDiagnostics()?.renderedFrames ?? 0) >= 3, null, {
    timeout: 30000,
  });

  if (negativeControl) {
    // Negative control: verify that disabling SAFE_SPACE_PROFILE produces measurably tighter (< 1.2 m)
    // pedestrian AEB stopping clearance that our safe-space >= 2.0 m acceptance oracle rejects!
    const neg = await page.evaluate(() => {
      const WorldCtor = window.sim.world.constructor;
      const legacy = new WorldCtor(
        {
          cityVersion: 5,
          traffic: 0,
          pedestrians: 1,
          chaos: 0,
          terrainProfile: "flat",
          cityIntegrity: "city-integrity-v1",
          manualDriveProfile: "live-manual-v1",
          seed: "neg-control-seed",
        },
        "metro",
      );
      const ego = legacy.player;
      const ped = legacy.actors.find((a) => a.type === "pedestrian");
      const s = Math.sin(ego.heading);
      const c = Math.cos(ego.heading);
      ped.x = ego.x + s * 20;
      ped.z = ego.z + c * 20;
      ped.speed = 0;
      ped.motionMode = "stop";
      ped.target = { x: ped.x, z: ped.z };
      legacy.command({ type: "drive", targetSpeed: 8.5, steer: 0 });
      for (let i = 0; i < 400; i++) {
        legacy.step();
        ped.speed = 0;
      }
      const centerDist = Math.hypot(ped.x - ego.x, ped.z - ego.z);
      const approxGapM = centerDist - ego.length / 2 - (ped.radius ?? 0.38);
      return { approxGapM, safeSpaceProfile: legacy.config.safeSpaceProfile ?? null };
    });

    const payload = {
      schema: 1,
      mode: "negative-control",
      safeSpaceProfile: neg.safeSpaceProfile,
      legacyPedestrianStopGapM: Number(neg.approxGapM.toFixed(3)),
      oracleMinimumSafeGapM: 2.0,
      oracleRejectedLegacyCloseStop: neg.approxGapM < 2.0,
      unknownChaseConfigRejected: await page.evaluate(() => {
        try {
          window.sim.command({
            type: "street-pursuit-start",
            level: 5,
            variant: "gta",
            config: { ruleset: "dispatch-v1", unknownBrokenField: "bad" },
          });
          return false;
        } catch (err) {
          return String(err?.message || err).includes("Unknown GTA chase config field: unknownBrokenField");
        }
      }),
    };
    await writeFile(join(outDir, "negative-result.json"), JSON.stringify(payload, null, 2) + "\n", "utf8");
    if (neg.approxGapM < 2.0 && payload.unknownChaseConfigRejected) {
      console.error(`EXPECTED_NEGATIVE_CONTROL_DETECTED: legacy stop gap ${neg.approxGapM.toFixed(3)} m < 2.0 m and invalid GTA chase config rejected`);
      process.exitCode = 1;
      await browser.close();
      process.exit(1);
    }
    await browser.close();
    process.exit(0);
  }

  // 1. Verify live Metro City uses safeSpaceProfile === "safe-space-v1" and start Self Driving + crowd ahead
  const initialCheck = await page.evaluate(() => {
    const cfg = window.sim.world.config;
    return {
      environment: window.sim.world.environment,
      safeSpaceProfile: cfg.safeSpaceProfile ?? null,
      hasDirectorBtn: Boolean(document.getElementById("directorViewBtn")),
      directorBtnText: document.getElementById("directorViewBtn")?.textContent?.trim() ?? "",
    };
  });
  assert.equal(initialCheck.environment, "metro");
  assert.equal(initialCheck.safeSpaceProfile, "safe-space-v1");
  assert.equal(initialCheck.hasDirectorBtn, true);
  assert.match(initialCheck.directorBtnText, /Director View/i);

  // Start Self Driving and spawn pedestrians ahead to create active city traffic + people interactions
  await page.click("#selfDrivingBtn");
  await page.evaluate(() => {
    window.sim.spawnCrowdAhead(16);
    window.sim.step(180);
  });
  await page.waitForTimeout(350);

  // 2. Verify 360-degree mouse dragging on the main driving canvas
  const beforeOrbit = await page.evaluate(() => ({
    render: window.sim.renderDiagnostics(),
    director: window.sim.directorDiagnostics(),
  }));

  await page.mouse.move(720, 460);
  await page.mouse.down();
  await page.mouse.move(1140, 380, { steps: 14 });
  await page.mouse.up();
  await page.mouse.wheel(0, -240);
  await page.waitForTimeout(220);

  const afterMainOrbit = await page.evaluate(() => ({
    render: window.sim.renderDiagnostics(),
    director: window.sim.directorDiagnostics(),
    safeSpace: window.sim.safeSpaceDiagnostics(),
  }));
  assert.equal(afterMainOrbit.director.orbit.userActive, true, "mouse drag activates 360 orbit camera");
  assert.ok(
    Math.abs(afterMainOrbit.director.orbit.azimuthDeg) > 40,
    `expected significant 360 azimuth change from drag, got ${afterMainOrbit.director.orbit.azimuthDeg}`,
  );
  await page.screenshot({ path: join(outDir, "01-main-360-orbit-view.png") });

  // 3. Open the "Director View" tab and verify all 6 cameras & zooms render simultaneously!
  await page.click("#directorViewBtn");
  await page.waitForSelector("#directorPanel:not([hidden])", { timeout: 10000 });
  await page.waitForTimeout(350);

  const multiCamState = await page.evaluate(() => ({
    expanded: document.getElementById("directorViewBtn")?.getAttribute("aria-expanded"),
    director: window.sim.directorDiagnostics(),
    safeSpace: window.sim.safeSpaceDiagnostics(),
    render: window.sim.renderDiagnostics(),
  }));

  assert.equal(multiCamState.expanded, "true");
  assert.equal(multiCamState.director.open, true);
  assert.equal(multiCamState.director.activeCameraCount, 6);
  const fovsBeforeZoom = multiCamState.director.cameras.map((c) => c.fov);
  assert.ok(new Set(fovsBeforeZoom.map((v) => Math.round(v))).size >= 4, "simultaneous cameras cover multiple optical zooms");

  await page.screenshot({ path: join(outDir, "02-director-view-all-cameras.png") });

  // 4. Drag inside the 360 Orbit tile inside Director View AND adjust Master Zoom
  const orbitTileBox = await page.locator('[data-director-cam="orbit-360"]').boundingBox();
  assert.ok(orbitTileBox && orbitTileBox.width > 120 && orbitTileBox.height > 90);
  const azBeforeTileDrag = multiCamState.director.orbit.totalAzimuthDeg;
  await page.mouse.move(orbitTileBox.x + orbitTileBox.width * 0.35, orbitTileBox.y + orbitTileBox.height * 0.5);
  await page.mouse.down();
  await page.mouse.move(orbitTileBox.x + orbitTileBox.width * 0.82, orbitTileBox.y + orbitTileBox.height * 0.38, { steps: 10 });
  await page.mouse.up();

  // Set Master Zoom slider to 1.8x
  await page.evaluate(() => {
    const zInput = document.getElementById("directorMasterZoom");
    zInput.value = "1.8";
    zInput.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.waitForTimeout(250);

  const afterTileOrbitAndZoom = await page.evaluate(() => window.sim.directorDiagnostics());
  assert.ok(
    Math.abs(afterTileOrbitAndZoom.orbit.totalAzimuthDeg - azBeforeTileDrag) > 25,
    "dragging 360 tile inside Director View orbits camera",
  );
  assert.ok(Math.abs(afterTileOrbitAndZoom.masterZoom - 1.8) < 0.05);
  const teleCamBefore = multiCamState.director.cameras.find((c) => c.id === "bumper-tele-zoom");
  const teleCamAfter = afterTileOrbitAndZoom.cameras.find((c) => c.id === "bumper-tele-zoom");
  assert.ok(teleCamAfter.fov < teleCamBefore.fov - 2, "Master Zoom 1.8x tightens FOV across cameras");

  // 5. Reverse the timeline and control playback speed!
  const beforeReverse = await page.evaluate(() => window.sim.directorDiagnostics().timeline);
  assert.ok(beforeReverse.maxTick >= 150, `expected >= 150 recorded ticks, got ${beforeReverse.maxTick}`);

  await page.click('[data-director-speed="-1"]');
  const atReverseStart = await page.evaluate(() => window.sim.directorDiagnostics().timeline);
  await page.waitForTimeout(850);
  const duringReverse = await page.evaluate(() => ({
    timeline: window.sim.directorDiagnostics().timeline,
    audit: window.sim.audit(),
  }));
  assert.equal(duringReverse.timeline.mode, "review");
  assert.equal(duringReverse.timeline.speed, -1);
  assert.ok(
    duringReverse.timeline.tick < atReverseStart.tick - 12,
    `reverse -1x must rewind timeline tick (${duringReverse.timeline.tick} < ${atReverseStart.tick})`,
  );

  // Switch to slow-motion 0.25x and capture screenshot of rewound zoomed multi-cam investigation
  await page.click('[data-director-speed="0.25"]');
  await page.waitForTimeout(350);
  const duringSlowMo = await page.evaluate(() => window.sim.directorDiagnostics().timeline);
  assert.equal(duringSlowMo.mode, "review");
  assert.equal(duringSlowMo.speed, 0.25);
  await page.screenshot({ path: join(outDir, "03-director-rewound-zoomed-slowmo.png") });

  // Return to LIVE and verify clean simulation audit
  await page.click("#directorLiveBtn");
  await page.waitForTimeout(220);
  const afterLiveRestore = await page.evaluate(() => ({
    director: window.sim.directorDiagnostics(),
    safeSpace: window.sim.safeSpaceDiagnostics(),
    audit: window.sim.audit(),
  }));
  assert.equal(afterLiveRestore.director.timeline.mode, "live");
  assert.deepEqual(afterLiveRestore.audit, []);

  // 6. Close Director View, open Chase panel, and verify clicking "Start chase" (5 · Max, RL AI) & "Crazy Mode" succeed with ZERO errors!
  await page.click("#directorCloseBtn");
  await page.waitForFunction(() => Boolean(window.sim.defaultChaseReady), null, { timeout: 15000 });
  await page.click("#pakoBtn");
  await page.waitForSelector("#pursuitPanelHost:not([hidden]) #pursuitRunBtn", { timeout: 10000 });
  await page.click("#pursuitRunBtn");
  await page.waitForTimeout(550);

  const chaseRunningState = await page.evaluate(() => {
    const errEl = document.getElementById("pursuitError");
    const run = window.sim.world.pursuit;
    return {
      errorHidden: Boolean(!errEl || errEl.hidden),
      errorText: errEl?.textContent?.trim() ?? "",
      chaseBarVisible: !document.getElementById("chaseBar")?.hidden,
      phase: run?.phase ?? null,
      wantedLevel: run?.wantedLevel ?? 0,
      chaseWeavingProfile: run?.gta?.config?.chaseWeavingProfile ?? null,
      activePatrols: run?.patrols ? [...run.patrols].filter((p) => p.aiState !== "WRECKED").length : 0,
      rlDriverStatus: run?.frozenDriver?.status ?? null,
      rlDecisions: run?.frozenDriver?.decisions ?? 0,
      speedKmh: Math.round(Math.abs(window.sim.world.player.speed) * 3.6),
    };
  });
  assert.equal(chaseRunningState.errorText, "", `Chase panel showed unexpected error: ${chaseRunningState.errorText}`);
  assert.equal(chaseRunningState.errorHidden, true);
  assert.equal(chaseRunningState.phase, "running");
  assert.equal(chaseRunningState.wantedLevel, 5);
  assert.equal(chaseRunningState.chaseWeavingProfile, "asphalt-weave-v1");
  assert.ok(chaseRunningState.activePatrols > 0, "expected deployed active patrols in 5-star Chase");
  assert.equal(chaseRunningState.rlDriverStatus, "active");
  assert.equal(chaseRunningState.chaseBarVisible, true);
  await page.screenshot({ path: join(outDir, "04-chase-5star-rl-running.png") });

  // Also verify Crazy Mode starts cleanly without config errors, then end chase cleanly
  await page.click("#stopChaseBtn");
  await page.waitForTimeout(180);
  const panelHiddenAfterStop = await page.evaluate(() => Boolean(document.getElementById("pursuitPanelHost")?.hidden));
  if (panelHiddenAfterStop) {
    await page.click("#pakoBtn");
  }
  await page.waitForSelector("#pursuitPanelHost:not([hidden]) #pursuitCrazyBtn", { timeout: 10000 });
  await page.click("#pursuitCrazyBtn");
  await page.waitForTimeout(450);

  const crazyRunningState = await page.evaluate(() => {
    const errEl = document.getElementById("pursuitError");
    const run = window.sim.world.pursuit;
    return {
      errorText: errEl?.textContent?.trim() ?? "",
      phase: run?.phase ?? null,
      crazyActive: Boolean(run?.crazy),
      chaseWeavingProfile: run?.gta?.config?.chaseWeavingProfile ?? null,
    };
  });
  assert.equal(crazyRunningState.errorText, "", `Crazy Mode showed unexpected error: ${crazyRunningState.errorText}`);
  assert.equal(crazyRunningState.phase, "running");
  assert.equal(crazyRunningState.crazyActive, true);
  assert.equal(crazyRunningState.chaseWeavingProfile, "asphalt-weave-v1");
  await page.click("#stopChaseBtn");
  await page.waitForTimeout(150);

  assert.equal(consoleErrors.length, 0, `Unexpected console errors: ${consoleErrors.join("; ")}`);
  assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join("; ")}`);

  const summary = {
    schema: 1,
    accepted: true,
    safeSpaceProfile: initialCheck.safeSpaceProfile,
    directorTabLabel: initialCheck.directorBtnText,
    mainOrbitAzimuthDeg: Number(afterMainOrbit.director.orbit.azimuthDeg.toFixed(2)),
    activeCameraCount: multiCamState.director.activeCameraCount,
    cameraIds: multiCamState.director.cameras.map((c) => c.id),
    distinctFovCount: new Set(fovsBeforeZoom.map((v) => Math.round(v))).size,
    masterZoomApplied: afterTileOrbitAndZoom.masterZoom,
    telephotoFovBefore: Number(teleCamBefore.fov.toFixed(2)),
    telephotoFovAfter: Number(teleCamAfter.fov.toFixed(2)),
    timelineTickBeforeReverse: Number(atReverseStart.tick.toFixed(2)),
    timelineTickAfterReverse: Number(duringReverse.timeline.tick.toFixed(2)),
    slowMotionSpeed: duringSlowMo.speed,
    liveRestoredMode: afterLiveRestore.director.timeline.mode,
    chaseStartedPhase: chaseRunningState.phase,
    chaseWantedLevel: chaseRunningState.wantedLevel,
    chaseWeavingProfile: chaseRunningState.chaseWeavingProfile,
    chaseActivePatrols: chaseRunningState.activePatrols,
    chaseRlDriverStatus: chaseRunningState.rlDriverStatus,
    chaseErrorText: chaseRunningState.errorText,
    crazyModeStarted: crazyRunningState.crazyActive,
    nearestPedestrianM: afterLiveRestore.safeSpace?.nearestPedestrianM ?? null,
    nearestVehicleM: afterLiveRestore.safeSpace?.nearestVehicleM ?? null,
    worldAuditClean: afterLiveRestore.audit.length === 0,
    consoleErrorCount: consoleErrors.length,
    pageErrorCount: pageErrors.length,
  };
  await writeFile(join(outDir, "browser-journey.json"), JSON.stringify(summary, null, 2) + "\n", "utf8");
  console.log(JSON.stringify(summary, null, 2));
} finally {
  await browser.close();
}
