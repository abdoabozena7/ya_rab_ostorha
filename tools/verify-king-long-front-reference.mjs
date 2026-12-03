import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";

const mode = process.argv[2] || "live";
const output = process.env.PROVE_IT_OUTPUT_DIR || join(process.cwd(), "tmp", "verify-king-long-front-reference");
await mkdir(output, { recursive: true });

export function evaluateFrontReferenceOracle(metrics) {
  const violations = [];
  if (!(metrics.hoodUpperSlopeDzDy >= 0.38 && metrics.hoodUpperSlopeDzDy <= 0.88)) {
    violations.push(`hoodUpperSlopeDzDy=${metrics.hoodUpperSlopeDzDy} outside [0.38, 0.88] (duckbill kink or flat wall)`);
  }
  if (!metrics.hoodMonotonicForward) {
    violations.push("hood centerline Z does not progress monotonically forward from cowl to bumper shelf");
  }
  if (!(metrics.grilleHeightM >= 0.200 && metrics.grilleHeightM <= 0.245)) {
    violations.push(`grilleHeightM=${metrics.grilleHeightM} outside [0.200, 0.245] (squished or oversized grille)`);
  }
  if (!(metrics.grilleBottomY >= 0.730 && metrics.grilleBottomY <= 0.772)) {
    violations.push(`grilleBottomY=${metrics.grilleBottomY} outside [0.730, 0.772]`);
  }
  if (!(metrics.headlightFlatBottomDeltaM <= 0.018)) {
    violations.push(`headlightFlatBottomDeltaM=${metrics.headlightFlatBottomDeltaM} > 0.018 (upward-slanted cat-eye bottom instead of flat horizontal bottom)`);
  }
  if (!(Math.abs(metrics.headlightBottomY - metrics.grilleBottomY) <= 0.022)) {
    violations.push(`headlightBottomY (${metrics.headlightBottomY}) misaligned with grilleBottomY (${metrics.grilleBottomY})`);
  }
  if (!(metrics.headlightInnerArchDropM >= 0.070)) {
    violations.push(`headlightInnerArchDropM=${metrics.headlightInnerArchDropM} < 0.070 (missing convex inner arch toward grille)`);
  }
  if (!(metrics.bumperShelfGapM >= 0.042 && metrics.bumperShelfGapM <= 0.088)) {
    violations.push(`bumperShelfGapM=${metrics.bumperShelfGapM} outside [0.042, 0.088] (excessive blank white cheek wall above rub strip)`);
  }
  if (!(metrics.headlightRecessDepthM >= 0.016)) {
    violations.push(`headlightRecessDepthM=${metrics.headlightRecessDepthM} < 0.016 (flat sticker headlight without 3D recessed crystal reflector)`);
  }
  if (!(metrics.lowerBumperWidthAt040M >= 1.64)) {
    violations.push(`lowerBumperWidthAt040M=${metrics.lowerBumperWidthAt040M} < 1.64 (tapered boat-hull lower bumper corners)`);
  }
  if (!(metrics.lowerChinSetbackAt038M <= 0.034)) {
    violations.push(`lowerChinSetbackAt038M=${metrics.lowerChinSetbackAt038M} > 0.034 (bulbous tucked chin instead of flat lower bumper skirt)`);
  }
  if (!(metrics.fogCenterY >= 0.505 && metrics.fogCenterY <= 0.585 && metrics.fogInlineAlignmentDeltaM <= 0.038)) {
    violations.push(`fogCenterY=${metrics.fogCenterY}, delta=${metrics.fogInlineAlignmentDeltaM} (fog lamps not inline with slotted lower intake)`);
  }
  if (metrics.missingReferenceParts?.length) {
    violations.push(`missingReferenceParts: ${metrics.missingReferenceParts.join(", ")}`);
  }
  if (!metrics.exteriorChaseSensorStalksHidden) {
    violations.push("front/side sensor whisker stalks remain visible during exterior chase culling");
  }
  if (!metrics.inspectionSensorMountsVisible) {
    violations.push("sensor mounts are missing when inspection mode is active");
  }
  return violations;
}

if (mode === "negative-control") {
  const preFixBrokenMetrics = {
    hoodUpperSlopeDzDy: 1.375,
    hoodMonotonicForward: true,
    grilleHeightM: 0.172,
    grilleBottomY: 0.834,
    headlightBottomY: 0.838,
    headlightFlatBottomDeltaM: 0.048,
    headlightInnerArchDropM: 0.105,
    bumperShelfGapM: 0.145,
    headlightRecessDepthM: 0.004,
    lowerBumperWidthAt040M: 1.528,
    lowerChinSetbackAt038M: 0.098,
    fogCenterY: 0.473,
    fogInlineAlignmentDeltaM: 0.062,
    missingReferenceParts: [
      "king-long-right-headlight-reflector",
      "king-long-right-corner-amber",
      "king-long-lower-intake-struts",
      "king-long-front-plate-slots",
      "king-long-hood-shutline",
    ],
    exteriorChaseSensorStalksHidden: false,
    inspectionSensorMountsVisible: true,
  };
  const violations = evaluateFrontReferenceOracle(preFixBrokenMetrics);
  await writeFile(join(output, "negative-control.json"), JSON.stringify({
    faultInjected: "pre-fix-king-long-front-shape",
    violationCount: violations.length,
    violations,
  }, null, 2));
  console.error("NEGATIVE_CONTROL_FRONT_SHAPE_VIOLATIONS:", violations.join(" | "));
  assert.ok(violations.length >= 9, `Expected >= 9 detected front-shape violations, got ${violations.length}`);
  process.exit(1);
}

async function ensureServer() {
  const configured = process.env.THREEJS_URL || "http://127.0.0.1:8000";
  try {
    const res = await fetch(`${configured}/api/health`, { signal: AbortSignal.timeout(2500) });
    if (res.ok) {
      const data = await res.json();
      if (data?.mode === "threejs") return { base: configured, ownedChild: null };
    }
  } catch {}
  const port = 8891;
  const py = existsSync(join(process.cwd(), ".venv-carla", "Scripts", "python.exe"))
    ? join(process.cwd(), ".venv-carla", "Scripts", "python.exe")
    : "python";
  const child = spawn(py, ["-m", "backend.threejs.server", "--host", "127.0.0.1", "--port", String(port)], {
    cwd: process.cwd(),
    stdio: "ignore",
  });
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) return { base, ownedChild: child };
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  child.kill();
  throw new Error("Timed out starting standalone Three.js server");
}

const req = createRequire(import.meta.url);
function resolvePlaywright() {
  const candidates = [process.env.PLAYWRIGHT_MODULE, "playwright"].filter(Boolean);
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    const npxDir = join(localAppData, "npm-cache", "_npx");
    if (existsSync(npxDir)) {
      for (const entry of readdirSync(npxDir)) {
        candidates.push(join(npxDir, entry, "node_modules", "playwright"));
      }
    }
  }
  let fallback = null;
  for (const candidate of candidates) {
    try {
      const mod = req(candidate);
      if (!fallback) fallback = mod;
      const exe = mod.chromium?.executablePath?.();
      if (exe && existsSync(exe)) return mod;
    } catch {}
  }
  if (fallback) return fallback;
  throw new Error("Could not locate Playwright module.");
}

const { base, ownedChild } = await ensureServer();
const { chromium } = resolvePlaywright();
const launchOpts = { headless: true };
if (!existsSync(chromium.executablePath()) && process.env.LOCALAPPDATA) {
  const mpw = join(process.env.LOCALAPPDATA, "ms-playwright");
  if (existsSync(mpw)) {
    const dirs = readdirSync(mpw).filter((d) => d.startsWith("chromium-")).sort().reverse();
    for (const d of dirs) {
      const exe = join(mpw, d, "chrome-win64", "chrome.exe");
      if (existsSync(exe)) {
        launchOpts.executablePath = exe;
        break;
      }
    }
  }
}

const browser = await chromium.launch(launchOpts);
const report = { passed: false, base, errors: [], shots: [], metrics: null, violations: [], journey: null };

try {
  const page = await browser.newPage({ viewport: { width: 1360, height: 860 }, deviceScaleFactor: 1.5 });
  page.setDefaultTimeout(75_000);
  page.on("pageerror", (e) => report.errors.push(e.stack || e.message));
  page.on("response", (res) => {
    if (res.status() >= 400 && !res.url().endsWith("/favicon.ico")) {
      report.errors.push(`${res.status()} ${res.url()}`);
    }
  });

  await page.goto(base, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(
    () => window.sim?.defaultChaseReady && window.sim.view.actorDiagnostics().ready,
    null,
    { timeout: 120_000 },
  );
  await page.evaluate(() => {
    window.sim.pause(true);
    window.sim.step(2);
  });

  // Hide the floating Front Camera PIP card while taking clean exterior reference shots, then restore it
  await page.evaluate(() => {
    const camBtn = document.querySelector("#cameraBtn");
    const camPanel = document.querySelector("#cameraPanel, .camera-card, #frontCameraCard");
    if (camBtn && /hide camera/i.test(camBtn.textContent || "")) camBtn.click();
    else if (camPanel && !camPanel.hidden) camBtn?.click();
  });

  const setRelCam = (pos, lookAt, fov = null) => page.evaluate(({ pos, lookAt, fov }) => {
    const { world, view } = window.sim;
    const p = world.player;
    const root = view.roots.get("player").root;
    const s = Math.sin(p.heading), c = Math.cos(p.heading);
    const xform = ([lx, ly, lz]) => ({
      x: root.position.x + c * lx + s * lz,
      y: root.position.y + ly,
      z: root.position.z - s * lx + c * lz,
    });
    if (fov && view.camera) {
      if (!window.__origFov) window.__origFov = view.camera.fov;
      view.camera.fov = fov;
      view.camera.updateProjectionMatrix();
    } else if (window.__origFov && view.camera) {
      view.camera.fov = window.__origFov;
      view.camera.updateProjectionMatrix();
    }
    window.sim.setFreeCameraShot({ pos: xform(pos), lookAt: xform(lookAt) });
  }, { pos, lookAt, fov });

  const shot = async (name) => {
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const bytes = await page.screenshot({ path: join(output, name), scale: "css", timeout: 90_000 });
    report.shots.push({ name, sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length });
  };

  // Measure independent 3D reference geometry metrics directly from the live Three.js player rig
  const metrics = await page.evaluate(() => {
    const { world, vehicleRig } = window.sim;
    const root = vehicleRig.root;
    root.updateMatrixWorld(true);
    const invRoot = root.matrixWorld.clone().invert();

    const localBox = (name) => {
      const obj = root.getObjectByName(name);
      if (!obj) return null;
      obj.updateMatrixWorld(true);
      const min = [Infinity, Infinity, Infinity];
      const max = [-Infinity, -Infinity, -Infinity];
      const visit = (node) => {
        if (node.isMesh && node.geometry?.attributes?.position) {
          const pos = node.geometry.attributes.position;
          const m = node.matrixWorld.clone().premultiply(invRoot);
          const e = m.elements;
          for (let i = 0; i < pos.count; i++) {
            const vx = pos.getX(i), vy = pos.getY(i), vz = pos.getZ(i);
            const lx = e[0] * vx + e[4] * vy + e[8] * vz + e[12];
            const ly = e[1] * vx + e[5] * vy + e[9] * vz + e[13];
            const lz = e[2] * vx + e[6] * vy + e[10] * vz + e[14];
            if (lx < min[0]) min[0] = lx;
            if (ly < min[1]) min[1] = ly;
            if (lz < min[2]) min[2] = lz;
            if (lx > max[0]) max[0] = lx;
            if (ly > max[1]) max[1] = ly;
            if (lz > max[2]) max[2] = lz;
          }
        }
        for (const ch of node.children || []) visit(ch);
      };
      visit(obj);
      return min[0] === Infinity ? null : { min, max };
    };

    const fascia = root.getObjectByName("king-long-front-fascia");
    const bumper = root.getObjectByName("king-long-front-bumper");
    const rightLens = root.getObjectByName("king-long-right-headlight-lens");
    const rightRefl = root.getObjectByName("king-long-right-headlight-reflector");

    const sampleMaxZNear = (mesh, xTarget, xTol, yLo, yHi) => {
      if (!mesh?.geometry?.attributes?.position) return null;
      const pos = mesh.geometry.attributes.position;
      const m = mesh.matrixWorld.clone().premultiply(invRoot);
      const e = m.elements;
      let bestZ = -Infinity;
      for (let i = 0; i < pos.count; i++) {
        const vx = pos.getX(i), vy = pos.getY(i), vz = pos.getZ(i);
        const lx = e[0] * vx + e[4] * vy + e[8] * vz + e[12];
        const ly = e[1] * vx + e[5] * vy + e[9] * vz + e[13];
        const lz = e[2] * vx + e[6] * vy + e[10] * vz + e[14];
        if (Math.abs(lx - xTarget) <= xTol && ly >= yLo && ly <= yHi && lz > bestZ) bestZ = lz;
      }
      return bestZ === -Infinity ? null : bestZ;
    };

    const sampleYBoundsAtX = (mesh, xLo, xHi) => {
      if (!mesh?.geometry?.attributes?.position) return null;
      const pos = mesh.geometry.attributes.position;
      const m = mesh.matrixWorld.clone().premultiply(invRoot);
      const e = m.elements;
      let minY = Infinity, maxY = -Infinity, maxZ = -Infinity;
      for (let i = 0; i < pos.count; i++) {
        const vx = pos.getX(i), vy = pos.getY(i), vz = pos.getZ(i);
        const lx = e[0] * vx + e[4] * vy + e[8] * vz + e[12];
        const ly = e[1] * vx + e[5] * vy + e[9] * vz + e[13];
        const lz = e[2] * vx + e[6] * vy + e[10] * vz + e[14];
        if (lx >= xLo && lx <= xHi) {
          if (ly < minY) minY = ly;
          if (ly > maxY) maxY = ly;
          if (lz > maxZ) maxZ = lz;
        }
      }
      return minY === Infinity ? null : { minY, maxY, maxZ };
    };

    const sampleXSpanAtY = (mesh, yLo, yHi) => {
      if (!mesh?.geometry?.attributes?.position) return 0;
      const pos = mesh.geometry.attributes.position;
      const m = mesh.matrixWorld.clone().premultiply(invRoot);
      const e = m.elements;
      let minX = Infinity, maxX = -Infinity;
      for (let i = 0; i < pos.count; i++) {
        const vx = pos.getX(i), vy = pos.getY(i), vz = pos.getZ(i);
        const lx = e[0] * vx + e[4] * vy + e[8] * vz + e[12];
        const ly = e[1] * vx + e[5] * vy + e[9] * vz + e[13];
        if (ly >= yLo && ly <= yHi) {
          if (lx < minX) minX = lx;
          if (lx > maxX) maxX = lx;
        }
      }
      return minX === Infinity ? 0 : maxX - minX;
    };

    const z123 = sampleMaxZNear(fascia, 0, 0.08, 1.21, 1.26) ?? 0;
    const z115 = sampleMaxZNear(fascia, 0, 0.08, 1.13, 1.18) ?? 0;
    const z105 = sampleMaxZNear(fascia, 0, 0.08, 1.03, 1.08) ?? 0;
    const z097 = sampleMaxZNear(fascia, 0, 0.08, 0.95, 0.99) ?? 0;
    const hoodUpperSlopeDzDy = Number(((z115 - z123) / 0.085).toFixed(4));
    const hoodMonotonicForward = z115 > z123 && z105 > z115 && z097 >= z105;

    const grilleBox = localBox("king-long-grille-chrome-surround");
    const stripBox = localBox("king-long-front-bumper-strip");
    const intakeBox = localBox("king-long-lower-pill-intake");
    const fogBox = localBox("king-long-right-fog-lamp");

    const hlInner = sampleYBoundsAtX(rightLens, 0.50, 0.57);
    const hlMid = sampleYBoundsAtX(rightLens, 0.58, 0.66);
    const hlOuter = sampleYBoundsAtX(rightLens, 0.72, 0.81);
    const reflMid = sampleYBoundsAtX(rightRefl, 0.56, 0.74);

    const grilleHeightM = grilleBox ? Number((grilleBox.max[1] - grilleBox.min[1]).toFixed(4)) : 0;
    const grilleBottomY = grilleBox ? Number(grilleBox.min[1].toFixed(4)) : 0;
    const headlightBottomY = hlMid ? Number(hlMid.minY.toFixed(4)) : 0;
    const headlightFlatBottomDeltaM = (hlMid && hlOuter) ? Number(Math.abs(hlOuter.minY - hlMid.minY).toFixed(4)) : 1;
    const headlightInnerArchDropM = (hlInner && hlOuter) ? Number((hlOuter.maxY - hlInner.maxY).toFixed(4)) : 0;
    const stripTopY = stripBox ? stripBox.max[1] : 0;
    const bumperShelfGapM = Number((Math.min(grilleBottomY, headlightBottomY) - stripTopY).toFixed(4));
    const headlightRecessDepthM = (hlMid && reflMid) ? Number((hlMid.maxZ - reflMid.maxZ).toFixed(4)) : 0.004;

    const lowerBumperWidthAt040M = Number(sampleXSpanAtY(bumper, 0.38, 0.42).toFixed(4));
    const zChin = sampleMaxZNear(bumper, 0, 0.08, 0.365, 0.405) ?? 0;
    const lowerChinSetbackAt038M = Number((2.42 - zChin).toFixed(4));

    const fogCenterY = fogBox ? Number(((fogBox.min[1] + fogBox.max[1]) / 2).toFixed(4)) : 0;
    const intakeCenterY = intakeBox ? Number(((intakeBox.min[1] + intakeBox.max[1]) / 2).toFixed(4)) : 0;
    const fogInlineAlignmentDeltaM = Number(Math.abs(fogCenterY - intakeCenterY).toFixed(4));

    const requiredParts = [
      "king-long-right-headlight-reflector",
      "king-long-left-headlight-reflector",
      "king-long-right-corner-amber",
      "king-long-left-corner-amber",
      "king-long-right-headlight-divider",
      "king-long-left-headlight-divider",
      "king-long-lower-intake-struts",
      "king-long-front-plate-slots",
      "king-long-front-tow-port",
      "king-long-hood-shutline",
      "king-long-cowl-clips",
      "king-long-grille-chrome-surround",
      "king-long-front-emblem",
    ];
    const missingReferenceParts = requiredParts.filter((n) => !root.getObjectByName(n));

    let exteriorChaseSensorStalksHidden = false;
    const stalkNames = [
      "range-mount-center",
      "range-mount-left-outer",
      "range-mount-right-outer",
      "range-support-center",
      "range-support-left-outer",
      "range-support-right-outer",
    ];
    vehicleRig.withExteriorChaseCulling(() => {
      exteriorChaseSensorStalksHidden = stalkNames.every((n) => root.getObjectByName(n)?.visible === false);
    });
    const inspectionSensorMountsVisible = stalkNames.every((n) => root.getObjectByName(n)?.visible === true);

    return {
      vehicleModel: world.player.vehicleModel,
      hoodUpperSlopeDzDy,
      hoodMonotonicForward,
      grilleHeightM,
      grilleBottomY,
      headlightBottomY,
      headlightFlatBottomDeltaM,
      headlightInnerArchDropM,
      bumperShelfGapM,
      headlightRecessDepthM,
      lowerBumperWidthAt040M,
      lowerChinSetbackAt038M,
      fogCenterY,
      intakeCenterY,
      fogInlineAlignmentDeltaM,
      missingReferenceParts,
      exteriorChaseSensorStalksHidden,
      inspectionSensorMountsVisible,
    };
  });

  report.metrics = metrics;
  report.violations = evaluateFrontReferenceOracle(metrics);

  // Angle 1: Exact match to Pasted Image 1 (3/4 front-right commercial catalog angle, longer focal length ~34 deg FOV)
  await setRelCam([2.95, 1.06, 4.55], [-0.08, 1.02, 0.72], 32);
  await shot("01-ref1-front-right-three-quarter.png");

  // Angle 2: Exact match to Pasted Image 2 (dead-on front elevation at waist height ~1.05 m, 28 deg telephoto FOV)
  await setRelCam([0, 1.06, 6.65], [0, 1.04, 1.40], 28);
  await shot("02-ref2-front-elevation.png");

  // Angle 3: 3/4 front-left view
  await setRelCam([-3.35, 1.22, 4.45], [0, 1.02, 0.55], 36);
  await shot("03-front-left-three-quarter.png");

  // Angle 4: Close-up on crystal headlight, corner lamp, 4-slot chrome grille, rub strip, and 2-row slotted bumper
  await setRelCam([1.48, 0.96, 3.65], [0.08, 0.80, 1.95], 34);
  await shot("04-front-fascia-optics-closeup.png");

  // Restore normal camera & FOV, then exercise live driving + vehicle switch round-trip + sensor inspection
  await setRelCam([0, 2, -5], [0, 1, 0], null);
  await page.evaluate(() => window.sim.setFreeCameraShot(null));

  const journey = await page.evaluate(() => {
    const { world, view } = window.sim;
    const initialActors = world.actors.length;
    const startZ = world.player.z, startX = world.player.x;
    world.command({ type: "manual", throttle: 1, steer: 0.12 });
    window.sim.step(60);
    const movedDist = Math.hypot(world.player.x - startX, world.player.z - startZ);
    world.command({ type: "manual", brake: 1, throttle: 0, steer: 0 });
    window.sim.step(90);
    const stoppedSpeed = world.player.speed;
    const swToSuv = world.command({ type: "player-vehicle", model: "jetour-t2" });
    const swBack = world.command({ type: "player-vehicle", model: "king-long-microbus" });
    return {
      environment: world.environment,
      initialActors,
      afterActors: world.actors.length,
      movedDist: Number(movedDist.toFixed(3)),
      stoppedSpeed: Number(stoppedSpeed.toFixed(3)),
      switchedToSuv: Boolean(swToSuv?.ok),
      switchedBackToKingLong: Boolean(swBack?.ok),
      activeModel: world.player.vehicleModel,
      sameScene: Boolean(view.scene),
    };
  });
  report.journey = journey;
  await shot("05-live-driving-and-switch-check.png");

  // Open Tools -> Car -> Sensors to verify virtual sensors render cleanly in Inspection mode
  if (!await page.locator("#carPanel").isVisible()) {
    if (!await page.locator("#carToggleBtn").isVisible()) {
      await page.locator("#cityTools > summary").click();
    }
    await page.locator("#carToggleBtn").click();
  }
  const sensorToggle = page.locator("#carSensorsToggle, [data-car-sensors], input[type='checkbox']").first();
  if (await sensorToggle.count()) {
    await sensorToggle.check().catch(() => {});
  }
  await shot("06-car-sensor-inspection.png");

  const journeyFailures = [];
  if (journey.environment !== "metro") journeyFailures.push(`wrong env ${journey.environment}`);
  if (!(journey.movedDist > 0.5)) journeyFailures.push(`microbus did not move (${journey.movedDist})`);
  if (journey.afterActors !== journey.initialActors) journeyFailures.push("ambient actor count changed across vehicle switch");
  if (!journey.switchedToSuv || !journey.switchedBackToKingLong || journey.activeModel !== "king-long-microbus") {
    journeyFailures.push("vehicle selector round-trip failed");
  }

  const allFailures = [
    ...report.errors.map((e) => `page_or_http_error: ${e}`),
    ...report.violations,
    ...journeyFailures,
  ];
  report.passed = allFailures.length === 0;
  report.failures = allFailures;
  await writeFile(join(output, "front-reference-report.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  if (!report.passed) process.exit(1);
} finally {
  await browser.close().catch(() => {});
  if (ownedChild) {
    try { ownedChild.kill(); } catch {}
  }
}
