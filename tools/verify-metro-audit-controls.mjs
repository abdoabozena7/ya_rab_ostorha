import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const { THREEJS_URL: url, PROVE_IT_OUTPUT_DIR: output } = process.env;
const negative = process.argv.includes("--negative-control");
assert.ok(url && output, "Run this browser check through verify-metro-audit.py");
const headless = process.env.METRO_AUDIT_HEADED !== "1";
const browser = await chromium.launch({
  headless,
  ...(headless ? { executablePath: chromium.executablePath(),
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] } : {}),
});
const report = { headless, passedIssues: [], consoleErrors: [] };
const watch = page => page.on("pageerror", error => report.consoleErrors.push(error.message));
const wait = (page, predicate, argument) => page.waitForFunction(predicate, argument, { timeout: 20000, polling: 150 });
const keyboardButton = (page, selector) => page.locator(selector).press("Space");
const evidence = (page, name) => page.screenshot({ path: join(output, name), timeout: 20000 });

try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 }, deviceScaleFactor: 1.5 });
  watch(page);
  if (negative) {
    let blocked = false;
    await page.route("**/public/threejs/game.bundle.js", route => {
      blocked = true;
      return route.abort();
    });
    await page.goto(url);
    assert.ok(blocked && await page.locator("#loadingStatus").isVisible() &&
      await page.evaluate(() => !window.sim));
    report.expectedFailure = "missing game bundle prevented a live World";
    process.exitCode = 3;
  } else {
    await page.addInitScript(() => {
      const raf = requestAnimationFrame.bind(window);
      let nativeTick = null, synthetic = null;
      window.auditFrameCadence = () => { synthetic = performance.now(); };
      window.requestAnimationFrame = callback => raf(time => {
        if (synthetic === null) return callback(time);
        if (nativeTick !== time) synthetic += 40;
        nativeTick = time;
        callback(synthetic);
      });
      const setter = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, "height");
      window.auditBuffers = [];
      Object.defineProperty(HTMLCanvasElement.prototype, "height", { ...setter, set(height) {
        setter.set.call(this, height);
        if (this.classList.contains("scene")) window.auditBuffers.push(this.width * this.height);
      } });
    });
    let releaseCheckpoint;
    const pausedCheckpoint = new Promise(resolve => { releaseCheckpoint = resolve; });
    await page.route("**/public/threejs/pako-chase-ppo.json", async route => {
      await pausedCheckpoint;
      await route.continue();
    });
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await wait(page, () => window.sim?.world.tick > 0);
    report.profile = await page.evaluate(() => ({ ...window.sim.world.capacity,
      integrity: window.sim.world.config.cityIntegrity }));
    assert.deepEqual(report.profile, { traffic: 128, pedestrians: 280, integrity: "city-integrity-v1" });

    await keyboardButton(page, "#cairoChaosBtn");
    await wait(page, () => window.sim.world.streetChaos?.active);
    await keyboardButton(page, "#pakoBtn");
    await wait(page, () => !document.querySelector("#pursuitPanelHost").hidden);
    assert.ok(await page.evaluate(() => window.sim.world.streetChaos?.active));
    await keyboardButton(page, "#pakoDriverManual");
    assert.equal(await page.locator("#pakoDriverManual").getAttribute("aria-pressed"), "true");
    releaseCheckpoint();
    await wait(page, () => window.sim.defaultChaseReady);
    assert.equal(await page.locator("#pakoDriverManual").getAttribute("aria-pressed"), "true");
    report.passedIssues.push(13);
    await keyboardButton(page, "#pakoBtn");
    assert.ok(await page.locator("#pursuitPanelHost").isHidden());
    assert.ok(await page.evaluate(() => window.sim.world.streetChaos?.active));
    report.passedIssues.push(32);

    await page.evaluate(() => {
      const scene = document.querySelector("canvas.scene");
      const bounds = scene.getBoundingClientRect.bind(scene);
      window.auditBuffers.length = 0;
      scene.getBoundingClientRect = () => ({ width: 3840, height: 2160 });
      dispatchEvent(new Event("resize"));
      scene.getBoundingClientRect = () => ({ width: 1280, height: 800 });
      dispatchEvent(new Event("resize"));
      scene.getBoundingClientRect = bounds;
      dispatchEvent(new Event("resize"));
    });
    report.resizeAllocations = await page.evaluate(() => window.auditBuffers);
    assert.equal(report.resizeAllocations.length, 3);
    assert.ok(Math.max(...report.resizeAllocations) <= 3840 * 2160);
    report.passedIssues.push(35);

    await page.evaluate(() => {
      window.auditWorld = window.sim.world;
      window.auditContext = document.querySelector("canvas.scene").getContext("webgl2")
        .getExtension("WEBGL_lose_context");
      window.auditContext.loseContext();
    });
    await wait(page, () => window.sim.renderDiagnostics().graphicsSuspended);
    const frozen = () => page.evaluate(() => {
      const { renderedFrames, visionCaptureFrames, frontPreviewFrames } = window.sim.renderDiagnostics();
      return [window.sim.world.tick, renderedFrames, visionCaptureFrames, frontPreviewFrames];
    });
    report.graphicsSuspended = await frozen();
    assert.ok(report.graphicsSuspended[3] > 0, "The raw sensor preview rendered before loss");
    await page.waitForTimeout(500);
    assert.deepEqual(await frozen(), report.graphicsSuspended);
    assert.match(await page.locator("#safetyStatus").textContent(), /graphics lost/i);
    await page.evaluate(() => window.auditContext.restoreContext());
    await wait(page, tick => window.sim.world === window.auditWorld &&
      !window.sim.renderDiagnostics().graphicsSuspended && window.sim.world.tick > tick,
    report.graphicsSuspended[0]);
    report.passedIssues.push(36);

    await keyboardButton(page, "#pakoBtn");
    await keyboardButton(page, "#pursuitCrazyBtn");
    await wait(page, () => window.sim.world.pursuit?.phase === "running" && window.sim.world.pursuit?.crazy?.parking);
    assert.ok(await page.evaluate(() => !window.sim.world.pursuit.frozenDriver &&
      !window.sim.world.streetChaos?.active));
    const frameStart = await page.evaluate(() => {
      window.auditFrameCadence();
      return window.sim.renderDiagnostics().renderedFrames;
    });
    await wait(page, start => window.sim.renderDiagnostics().renderedFrames >= start + 24, frameStart);
    report.firstOrdinaryStepCount = await page.evaluate(() => new Promise(resolve => {
      window.sim.pause(true);
      document.querySelector("#stopChaseBtn").click();
      const tick = window.sim.world.tick;
      window.sim.pause(false);
      requestAnimationFrame(() => resolve(window.sim.world.tick - tick));
    }));
    assert.equal(report.firstOrdinaryStepCount, 2);
    report.passedIssues.push(48);
    await evidence(page, "audit-desktop.png");
    await page.close();

    const touch = await browser.newPage({ viewport: { width: 390, height: 844 },
      isMobile: true, hasTouch: true, deviceScaleFactor: 1 });
    watch(touch);
    await touch.goto(url, { waitUntil: "domcontentloaded" });
    await wait(touch, () => window.sim?.world.tick > 0);
    await touch.locator("#cairoChaosBtn").tap();
    await touch.locator("#chaosDriverBtn").tap();
    const throttle = touch.locator("#pursuitTouchThrottle");
    const [bounds, left] = await Promise.all([
      throttle.boundingBox(), touch.locator("#pursuitTouchLeft").boundingBox(),
    ]);
    assert.ok(bounds && left && await touch.locator("#pursuitTouchBrake").isVisible());
    const touchSession = await touch.context().newCDPSession(touch);
    const touchPoints = [bounds, left].map(({ x, y, width, height }, id) => ({
      x: x + width / 2, y: y + height / 2, id,
    }));
    await touchSession.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints });
    try {
      await wait(touch, () => window.sim.world.mode === "manual" &&
        window.sim.world.player.speed > 0.3 && window.sim.world.input.steer > 0);
      report.touchSpeed = await touch.evaluate(() => window.sim.world.player.speed);
    } finally {
      await touchSession.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    }
    await wait(touch, () => window.sim.world.input.targetSpeed === 0 && window.sim.world.input.steer === 0);
    report.passedIssues.push(42);
    await evidence(touch, "audit-touch.png");
    assert.deepEqual(report.consoleErrors, []);
  }
} finally {
  await writeFile(join(output, "audit-controls.json"), JSON.stringify(report, null, 2));
  await browser.close();
}
