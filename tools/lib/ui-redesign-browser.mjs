import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import net from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright";

export const ASSETS = {
  "/": "index.html",
  "/index.html": "index.html",
  "/public/threejs/game.bundle.js": "game.bundle.js",
  "/public/threejs/game.styles.css": "game.styles.css",
};
export const ASSET_NAMES = [...new Set(Object.values(ASSETS))];
const TYPES = { ".html": "text/html", ".js": "application/javascript", ".css": "text/css" };
const GPU_ARGS = [
  "--use-angle=d3d11", "--force_high_performance_gpu", "--enable-webgl", "--ignore-gpu-blocklist",
  "--mute-audio", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
  "--disable-background-timer-throttling", "--disable-features=CalculateNativeWinOcclusion",
];
const READY = () => Boolean(window.sim?.emergencyIntelligence && window.sim?.emergencyModelsReady &&
  window.sim?.parallelFutures && window.sim?.world);
export const errorText = (error) => String(error?.message ?? error).split("\n").slice(0, 7).join(" ").slice(0, 700);
const digest = (body) => createHash("sha256").update(body).digest("hex");

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const socket = net.createServer();
    socket.once("error", reject);
    socket.listen(0, "127.0.0.1", () => {
      const { port } = socket.address();
      socket.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

export async function startServer(root) {
  const port = await getFreePort();
  const url = `http://127.0.0.1:${port}`;
  const python = spawn(process.env.PYTHON || "python",
    ["-m", "backend.threejs.server", "--host", "127.0.0.1", "--port", String(port)], {
      cwd: root, windowsHide: true, env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
  let stopped = false;
  let log = "";
  let failed;
  const collect = (data) => { log = `${log}${data}`.slice(-8000); };
  python.stdout.on("data", collect);
  python.stderr.on("data", collect);
  python.once("error", (e) => { failed = e; stopped = true; });
  python.once("exit", (code) => { failed = new Error(`server exited (${code})`); stopped = true; });
  const stop = async () => {
    if (stopped) return;
    await new Promise((resolve) => {
      python.once("exit", resolve);
      python.kill();
    });
  };
  try {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      if (failed) throw failed;
      const response = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(2000) }).catch(() => null);
      if (response?.ok) return { url, stop, log: () => log };
      await sleep(250);
    }
    throw new Error("health endpoint did not become ready");
  } catch (e) {
    await stop();
    throw new Error(`Three.js server at ${url}: ${errorText(e)}\n${log}`);
  }
}

export async function readBaseline(dir) {
  const assets = Object.fromEntries(await Promise.all(
    ASSET_NAMES.map(async (name) => [name, await readFile(join(dir, name))]),
  ));
  const commit = await readFile(join(dir, "COMMIT.txt"), "utf8").catch(() => null);
  return { dir, assets, commit: commit?.trim() ?? null };
}

export async function fingerprintAssets(url, baseline) {
  const paths = ["/", "/public/threejs/game.bundle.js", "/public/threejs/game.styles.css"];
  return Object.fromEntries(await Promise.all(paths.map(async (path) => {
    const name = ASSETS[path];
    if (baseline) return [name, digest(baseline.assets[name])];
    const response = await fetch(new URL(path, url), { cache: "no-store", signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`${path} returned ${response.status()}`);
    return [name, digest(Buffer.from(await response.arrayBuffer()))];
  })));
}

export async function launchBrowser(headed = process.env.PW_HEADED === "1") {
  const args = [...GPU_ARGS];
  if (process.env.UI_ANGLE) args[0] = `--use-angle=${process.env.UI_ANGLE}`;
  if (!headed) args.unshift("--use-gl=angle");
  return chromium.launch({ headless: !headed, args });
}

export async function openPage(browser, url, viewport, mobile, baseline, report) {
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 2 : 1,
  });
  const page = await context.newPage();
  const source = mobile ? "mobile" : "desktop";
  const info = report.browser[source] = { assets: {} };
  const pending = new Set();
  page.setDefaultTimeout(15000);
  const log = (kind, message, location) =>
    report.errors.push({ kind, message: String(message).slice(0, 1000), source, location, elapsedMs: Date.now() - report.startedMs });
  page.on("pageerror", (e) => log("pageerror", e.message));
  page.on("console", (m) => { if (m.type() === "error") log("console.error", m.text(), m.location()); });
  page.on("crash", () => { info.crashed = true; log("crash", "Chromium page crashed"); });
  page.on("response", (response) => {
    const assetUrl = new URL(response.url());
    const file = ASSETS[assetUrl.pathname];
    if (assetUrl.origin !== url || typeof file !== "string") return;
    const hash = response.body().then((body) => {
      info.assets[file] = { url: assetUrl.pathname, status: response.status(), sha256: digest(body), bytes: body.length };
    }).catch((e) => log("asset-read", errorText(e), assetUrl.pathname));
    pending.add(hash);
    void hash.finally(() => pending.delete(hash));
  });
  try {
    if (baseline) {
      for (const [pathname, file] of Object.entries(ASSETS)) {
        await page.route((requestUrl) => requestUrl.origin === url && requestUrl.pathname === pathname,
          (route) => route.fulfill({ contentType: TYPES[file.slice(file.lastIndexOf("."))], body: baseline.assets[file] }));
      }
    }
    const started = Date.now();
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 120_000 });
    await page.waitForFunction(READY, null, { timeout: Number(process.env.UI_READY_TIMEOUT_MS) || 480_000 });
    await page.evaluate(() => { window.__uiInitialVehicle = window.sim.world.player.vehicleModel ?? null; });
    await Promise.all([...pending]);
    info.loadMs = Date.now() - started;
    info.environment = await page.evaluate(() => {
      const { renderer, backend, graphicsAdapter, gpuTier } = window.sim.renderDiagnostics();
      return { userAgent: navigator.userAgent, renderer, backend, graphicsAdapter, gpuTier };
    });
    const cdp = await context.newCDPSession(page);
    return { page, context, cdp, info, viewport };
  } catch (e) {
    await context.close().catch(() => {});
    throw e;
  }
}

export async function resize(session, viewport) {
  if (session.viewport.id === viewport.id) return;
  await session.page.setViewportSize({ width: viewport.width, height: viewport.height });
  session.viewport = viewport;
  await animationFrames(session.page);
}

export async function animationFrames(page, count = 2) {
  await page.evaluate((n) => new Promise((resolve) => {
    const next = () => (--n <= 0 ? resolve() : requestAnimationFrame(next));
    requestAnimationFrame(next);
  }), count);
}

export async function screenshot(session) {
  try {
    const { data } = await session.cdp.send("Page.captureScreenshot", {
      format: "png", fromSurface: true, optimizeForSpeed: true,
    });
    return { data: Buffer.from(data, "base64"), method: "cdp" };
  } catch (e) {
    if (session.info.crashed) throw e;
    return { data: await session.page.screenshot({ type: "png", timeout: 30_000 }), method: "playwright" };
  }
}

export async function writeJson(file, value) {
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

export async function visible(page, selector) {
  return page.locator(selector).evaluateAll((els, check) => {
    return els.some((el) => el.checkVisibility(check) && el.getClientRects().length);
  }, { opacityProperty: true, visibilityProperty: true });
}

export async function clickControl(locator) {
  function probePoint(el) {
    if (el.matches(":disabled") || el.closest('[aria-disabled="true"]')) return null;
    const r = el.getBoundingClientRect();
    const left = Math.max(0, r.left), right = Math.min(document.documentElement.clientWidth, r.right);
    const top = Math.max(0, r.top), bottom = Math.min(document.documentElement.clientHeight, r.bottom);
    if (right <= left || bottom <= top) return null;
    for (const [dx, dy] of [[.5, .5], [.2, .5], [.8, .5], [.5, .2], [.5, .8], [.2, .2], [.8, .8]]) {
      const x = left + (right - left) * dx, y = top + (bottom - top) * dy;
      const hit = document.elementFromPoint(x, y);
      if (hit && el.contains(hit)) return { x, y, touch: navigator.maxTouchPoints > 0 };
    }
    return null;
  }
  const point = await locator.evaluate(probePoint, undefined, { timeout: 30_000 });
  if (!point) return locator.click({ noWaitAfter: true, timeout: 30_000 });
  const page = locator.page();
  if (point.touch) {
    await page.touchscreen.tap(point.x, point.y);
    return "hit-tested-touch";
  }
  await page.mouse.click(point.x, point.y);
  return "hit-tested-mouse";
}

export async function reveal(page, selector) {
  const steps = [];
  const attempted = new Set();
  let waitedForPaint = false;
  for (let i = 0; i < 10; i++) {
    const plan = await page.locator(selector).evaluateAll((elements) => {
      const visible = (el, opacity = true) => el?.checkVisibility({ opacityProperty: opacity, visibilityProperty: true }) &&
        [...el.getClientRects()].some((r) => r.width > 0 && r.height > 0);
      if (!elements.length) return { missing: true };
      const shown = elements.findIndex((el) => visible(el));
      if (shown >= 0) return { shown };
      const diagnostic = (el) => {
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        const hit = document.elementFromPoint(x, y);
        const style = getComputedStyle(el);
        return { name: el.id ? `#${el.id}` : el.localName, hidden: el.hidden, display: style.display,
          opacity: style.opacity, rect: [r.left, r.top, r.width, r.height],
          hit: hit ? hit.id ? `#${hit.id}` : hit.localName : null };
      };
      const disclosures = [];
      const settling = elements.some((el) => el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0);
      for (const target of elements) {
        const ancestors = [];
        for (let el = target; el && el !== document.body; el = el.parentElement) ancestors.unshift(el);
        for (const el of ancestors) {
          if (el !== target && el.matches("details")) {
            const details = el.id ? `#${CSS.escape(el.id)}` : `details:nth-of-type(${
              [...el.parentElement.children].filter((child) => child.tagName === "DETAILS").indexOf(el) + 1})`;
            const summary = el.querySelector(":scope > summary");
            const disclosure = summary && { via: details, open: el.open, ...diagnostic(summary) };
            if (disclosure) disclosures.push(disclosure);
            if (!el.open && visible(summary, false)) {
              const summaries = [...document.querySelectorAll("details > summary")];
              return { kind: "details", button: "details > summary", index: summaries.indexOf(summary), via: details, disclosure };
            }
          }
          if (!el.id) continue;
          const buttonSelector = `button[aria-controls~="${CSS.escape(el.id)}"][aria-expanded="false"]`;
          const buttons = [...document.querySelectorAll(buttonSelector)];
          const index = buttons.findIndex((button) => visible(button, false));
          if (index >= 0 && !visible(el)) return { kind: "aria-controls", button: buttonSelector, index, via: `#${el.id}`,
            disclosure: diagnostic(buttons[index]) };
        }
      }
      return { hidden: true, settling, diagnostic: { targets: elements.map(diagnostic), disclosures } };
    });
    if (plan.shown !== undefined) return { reachable: true, steps, target: page.locator(selector).nth(plan.shown) };
    if (plan.hidden && (plan.settling || steps.length) && !waitedForPaint) {
      waitedForPaint = true;
      const painted = await page.waitForFunction((selector) => [...document.querySelectorAll(selector)].some((el) =>
        el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
        [...el.getClientRects()].some((r) => r.width > 0 && r.height > 0)), selector, { timeout: 8000 }).catch(() => null);
      if (painted) {
        await painted.dispose();
        continue;
      }
    }
    if (plan.missing || plan.hidden) return { reachable: false, steps,
      reason: plan.missing ? "missing" : "hidden; no visible disclosure", diagnostic: plan.diagnostic };
    const controlKey = `${plan.kind}:${plan.button}:${plan.index}`;
    if (attempted.has(controlKey)) return { reachable: false, steps, reason: `still hidden after opening ${plan.via}` };
    attempted.add(controlKey);
    try {
      const method = await clickControl(page.locator(plan.button).nth(plan.index));
      steps.push({ kind: plan.kind, via: plan.via, method: method ?? "playwright-no-wait", disclosure: plan.disclosure });
    } catch (e) {
      return { reachable: false, steps, reason: `disclosure ${plan.via}: ${errorText(e)}`, diagnostic: plan.disclosure };
    }
  }
  return { reachable: false, steps, reason: "disclosure depth exceeded" };
}

export async function action(page, selector, perform = clickControl) {
  const { target, ...disclosure } = await reveal(page, selector);
  if (!target) throw new Error(`${selector}: ${disclosure.reason}${disclosure.diagnostic ? ` ${JSON.stringify(disclosure.diagnostic)}` : ""}`);
  await perform(target);
  return disclosure.steps;
}

export async function closeDetails(page, selector) {
  const summary = page.locator(`${selector}[open] > summary`).first();
  if (await summary.isVisible()) await clickControl(summary);
}

export async function pageInventory(page, selectors) {
  return page.evaluate((optional) => {
    const counts = Object.create(null);
    for (const el of document.body.querySelectorAll("[id]")) counts[el.id] = (counts[el.id] ?? 0) + 1;
    const ids = Object.keys(counts).sort();
    return {
      ids,
      duplicateIds: ids.filter((id) => counts[id] > 1).map((id) => ({ id, count: counts[id] })),
      optional: Object.fromEntries(optional.map((selector) => [selector, document.querySelectorAll(selector).length])),
    };
  }, selectors);
}

export async function measureWindow(session, exercise, durationMs = 5000) {
  const { page, cdp } = session;
  const names = ["LayoutCount", "RecalcStyleCount", "LayoutDuration", "RecalcStyleDuration"];
  const getMetrics = async () => {
    const { metrics } = await cdp.send("Performance.getMetrics");
    return Object.fromEntries(metrics.filter(({ name }) => names.includes(name)).map(({ name, value }) => [name, value]));
  };
  await cdp.send("Performance.enable", { timeDomain: "timeTicks" });
  try {
    const layoutBefore = await getMetrics();
    const before = await page.evaluate(() => {
      const supported = PerformanceObserver.supportedEntryTypes.includes("longtask");
      const entries = [];
      const observer = supported ? new PerformanceObserver((list) => entries.push(...list.getEntries())) : null;
      observer?.observe({ type: "longtask", buffered: false });
      window.__uiRedesignLongTasks = { observer, entries, supported };
      const { renderedFrames, lastFrameWorkMs } = window.sim.fastFrameMetrics();
      const { frontPreviewRenders } = window.sim.renderDiagnostics();
      return { now: performance.now(), renderedFrames, lastFrameWorkMs, frontPreviewRenders, tick: window.sim.world.tick };
    });
    const start = Date.now();
    const actions = await exercise(start + durationMs);
    await sleep(Math.max(0, start + durationMs - Date.now()));
    const after = await page.evaluate(() => {
      const { observer, entries, supported } = window.__uiRedesignLongTasks;
      if (observer) {
        entries.push(...observer.takeRecords());
        observer.disconnect();
      }
      delete window.__uiRedesignLongTasks;
      const { renderedFrames, lastFrameWorkMs } = window.sim.fastFrameMetrics();
      const { frontPreviewRenders } = window.sim.renderDiagnostics();
      return {
        now: performance.now(), renderedFrames, lastFrameWorkMs, frontPreviewRenders, tick: window.sim.world.tick,
        longTasks: supported ? {
          count: entries.length, durationMs: entries.reduce((sum, entry) => sum + entry.duration, 0),
        } : null,
      };
    });
    const layoutAfter = await getMetrics();
    return {
      durationMs: after.now - before.now, fps: (after.renderedFrames - before.renderedFrames) * 1000 / (after.now - before.now),
      before, after, longTasks: after.longTasks, actions: actions ?? [],
      cdp: Object.fromEntries(names.map((name) => [name, name in layoutBefore && name in layoutAfter
        ? layoutAfter[name] - layoutBefore[name] : null])),
    };
  } finally {
    await cdp.send("Performance.disable");
  }
}
