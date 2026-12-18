/**
 * Decodes a recorded WebM in Chromium (a <video> element on a throw-away local HTTP page) and samples frames, so
 * the verifier can state that the demonstration video is a playable, non-blank, changing recording. Side effects:
 * a short-lived local HTTP server and a headless browser; nothing is written.
 */
import http from "node:http";
import { readFileSync } from "node:fs";
import { chromium } from "playwright";

/**
 * @param {string} file path of the .webm
 * @param {{ sampleEveryS?: number, maxSamples?: number }} [options]
 * @returns {Promise<{ ran: boolean, decodable: boolean, error: string|null, durationS: number|null, width: number|null,
 *   height: number|null, samples: {t:number, meanLuma:number, diffVsPrev:number|null}[], blankSamples: number,
 *   changingFraction: number|null, meanLumaMin: number|null, meanLumaMax: number|null }>}
 */
export async function inspectWebm(file, { sampleEveryS = 1.5, maxSamples = 24 } = {}) {
  const out = { ran: false, decodable: false, error: null, durationS: null, width: null, height: null, samples: [], blankSamples: 0, changingFraction: null, meanLumaMin: null, meanLumaMax: null };
  let buf;
  try {
    buf = readFileSync(file);
  } catch (e) {
    out.error = `cannot read ${file}: ${e.message}`;
    return out;
  }
  const server = http.createServer((req, res) => {
    if (!req.url.startsWith("/video.webm")) {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<!doctype html><video id=v src='/video.webm' muted preload='auto'></video><canvas id=c></canvas>");
      return;
    }
    const range = req.headers.range;
    const m = range ? /bytes=(\d+)-(\d*)/.exec(range) : null;
    if (m) {
      const start = Number(m[1]);
      const end = m[2] ? Number(m[2]) : buf.length - 1;
      res.writeHead(206, { "Content-Type": "video/webm", "Content-Range": `bytes ${start}-${end}/${buf.length}`, "Accept-Ranges": "bytes", "Content-Length": end - start + 1 });
      res.end(buf.subarray(start, end + 1));
    } else {
      res.writeHead(200, { "Content-Type": "video/webm", "Content-Length": buf.length, "Accept-Ranges": "bytes" });
      res.end(buf);
    }
  });
  let browser = null;
  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    browser = await chromium.launch({ headless: true });
    out.ran = true;
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    const meta = await page.evaluate(
      () => new Promise((resolve, reject) => {
        const v = document.getElementById("v");
        v.onloadedmetadata = () => resolve({ duration: v.duration, width: v.videoWidth, height: v.videoHeight });
        v.onerror = () => reject(new Error(`video element error: ${v.error?.message ?? "unknown"}`));
        setTimeout(() => reject(new Error("timed out waiting for the video metadata")), 30000);
        v.load();
      }),
    );
    out.durationS = Math.round(meta.duration * 100) / 100;
    out.width = meta.width;
    out.height = meta.height;
    const step = Math.max(sampleEveryS, meta.duration / maxSamples);
    out.samples = await page.evaluate(
      async ({ duration, step }) => {
        const v = document.getElementById("v");
        const c = document.getElementById("c");
        c.width = 320;
        c.height = 180;
        const ctx = c.getContext("2d", { willReadFrequently: true });
        const rows = [];
        let prev = null;
        for (let t = 0.2; t < duration; t += step) {
          await new Promise((res) => {
            v.onseeked = res;
            v.currentTime = t;
          });
          await new Promise((r) => setTimeout(r, 60));
          ctx.drawImage(v, 0, 0, 320, 180);
          const d = ctx.getImageData(0, 0, 320, 180).data;
          let lum = 0;
          let diff = 0;
          for (let i = 0; i < d.length; i += 4) {
            lum += 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
            if (prev) diff += (Math.abs(d[i] - prev[i]) + Math.abs(d[i + 1] - prev[i + 1]) + Math.abs(d[i + 2] - prev[i + 2])) / 3;
          }
          const n = d.length / 4;
          rows.push({ t: Math.round(t * 100) / 100, meanLuma: Math.round((lum / n) * 10) / 10, diffVsPrev: prev ? Math.round((diff / n) * 100) / 100 : null });
          prev = Uint8ClampedArray.from(d);
        }
        return rows;
      },
      { duration: meta.duration, step },
    );
    const lumas = out.samples.map((s) => s.meanLuma);
    out.blankSamples = lumas.filter((l) => l < 5).length;
    const diffs = out.samples.map((s) => s.diffVsPrev).filter((d) => d !== null);
    out.changingFraction = diffs.length ? Math.round((diffs.filter((d) => d > 1).length / diffs.length) * 1000) / 1000 : null;
    out.meanLumaMin = lumas.length ? Math.min(...lumas) : null;
    out.meanLumaMax = lumas.length ? Math.max(...lumas) : null;
    out.decodable = out.samples.length >= 3;
  } catch (e) {
    out.error = String(e?.message ?? e).slice(0, 300);
  } finally {
    try {
      await browser?.close();
    } catch {
      // ignore
    }
    server.close();
  }
  return out;
}
