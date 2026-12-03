"""Deterministic Prove It verifier for Round 3 zero-pass-through solid collisions, prop sync, no-store headers, and asphalt-first smart weaving."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time
from urllib.request import ProxyHandler, Request, build_opener


ROOT = Path(__file__).resolve().parents[1]
BROWSER_SCRIPT = ROOT / "tools" / "verify-solid-and-weaving-round3-browser.mjs"
UNIFIED_CITY_SCRIPT = ROOT / "scripts" / "verify_unified_city.py"
HTTP = build_opener(ProxyHandler({}))
READY_RE = re.compile(r"Three\.js: (http://127\.0\.0\.1:([1-9][0-9]*)/)")


def write_json(path: Path, payload: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def await_server(process: subprocess.Popen, log_path: Path) -> tuple[str, int]:
    deadline = time.monotonic() + 30.0
    while time.monotonic() < deadline:
        if log_path.exists():
            for line in log_path.read_text(encoding="utf-8", errors="replace").splitlines():
                match = READY_RE.fullmatch(line.strip())
                if match:
                    return match.group(1), int(match.group(2))
        if process.poll() is not None:
            raise RuntimeError(f"Standalone server exited early with {process.returncode}")
        time.sleep(0.1)
    raise TimeoutError("Standalone server did not announce loopback readiness in time")


def run_unit_and_parity(out_dir: Path) -> int:
    node = shutil.which("node")
    if not node:
        raise RuntimeError("Node.js is required on PATH")

    steps = []
    commands = [
        ("bundle-parity", [node, "scripts/build-dashboard.js", "--check"]),
        (
            "python-threejs-suite",
            [sys.executable, "-B", "-S", "-m", "unittest", "discover", "-s", "tests", "-p", "test_threejs_*.py"],
        ),
        (
            "node-round3-and-golden-suites",
            [
                node,
                "--test",
                "--test-skip-pattern=spatial queries",
                "tests/solid-collisions-and-city-weaving-round3.test.js",
                "tests/chase-asphalt-weaving-round3.test.js",
                "tests/visual-collider-sync-round3.test.js",
                "tests/live-movement-core-round2.test.js",
                "tests/live-movement-render-round2.test.js",
                "tests/live-movement-ui-round2.test.js",
                "tests/king-long-physics.test.js",
                "tests/metro-dense-layout.test.js",
                "tests/pako-city-v5-evasion.test.js",
                "tests/pako-los-breaker.test.js",
                "tests/smart-nitro-evasive-rl.test.js",
                "tests/unified-driver-solid.test.js",
                "tests/district-vision.test.js",
                "tests/metro-audit-driver.test.js",
                "tests/metro-audit-render.test.js",
                "tests/metro-audit-world.test.js",
                "tests/metro-audit-pursuit.test.js",
                "tests/metro-audit-chase.test.js",
            ],
        ),
    ]
    all_ok = True
    for name, cmd in commands:
        started = time.monotonic()
        completed = subprocess.run(
            cmd, cwd=ROOT, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=540
        )
        duration_s = round(time.monotonic() - started, 3)
        (out_dir / f"{name}.log").write_text(
            (completed.stdout or "") + ("\n--- STDERR ---\n" + completed.stderr if completed.stderr else ""),
            encoding="utf-8",
        )
        ok = completed.returncode == 0
        all_ok = all_ok and ok
        steps.append({"name": name, "exitCode": completed.returncode, "passed": ok, "durationS": duration_s})
        if not ok:
            break

    result = {"schema": 1, "mode": "unit", "accepted": all_ok, "steps": steps}
    write_json(out_dir / "result.json", result)
    print(json.dumps(result, indent=2))
    return 0 if all_ok else 1


def run_live_suite(out_dir: Path, negative_control: bool = False) -> int:
    node = shutil.which("node")
    if not node:
        raise RuntimeError("Node.js is required on PATH")

    log_path = out_dir / "server.log"
    cmd = [sys.executable, "-B", "-S", "-u", "-m", "backend.threejs.server", "--host", "127.0.0.1", "--port", "0"]
    process = None
    try:
        with log_path.open("w", encoding="utf-8") as log_handle:
            process = subprocess.Popen(cmd, cwd=ROOT, stdout=log_handle, stderr=subprocess.STDOUT)
            base_url, _port = await_server(process, log_path)

            with HTTP.open(Request(base_url + "api/health"), timeout=10) as resp:
                health = json.loads(resp.read())

            req = Request(
                base_url + "public/threejs/game.bundle.js",
                headers={"If-Modified-Since": "Wed, 21 Oct 2035 07:28:00 GMT"},
            )
            with HTTP.open(req, timeout=15) as bundle_resp:
                bundle_status = bundle_resp.status
                cache_control = bundle_resp.headers.get("Cache-Control", "")

            no_store_ok = bundle_status == 200 and "no-store" in cache_control.lower()

            browser_cmd = [node, str(BROWSER_SCRIPT), "--url", base_url, "--output", str(out_dir)]
            if negative_control:
                browser_cmd.append("--negative-control")

            completed = subprocess.run(
                browser_cmd, cwd=ROOT, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=540
            )
            (out_dir / "browser.log").write_text(
                (completed.stdout or "") + ("\n--- STDERR ---\n" + completed.stderr if completed.stderr else ""),
                encoding="utf-8",
            )
            browser_report_path = out_dir / "browser-report.json"
            browser_report = (
                json.loads(browser_report_path.read_text(encoding="utf-8")) if browser_report_path.exists() else None
            )

            accepted = (
                completed.returncode == 0
                and bool(health.get("ok"))
                and (True if negative_control else no_store_ok)
                and bool(browser_report and browser_report.get("passed") is True)
            )
            if negative_control and browser_report:
                accepted = accepted and bool(browser_report.get("faultsRejected") is True)

            result = {
                "schema": 1,
                "mode": "negative-control" if negative_control else "live-solid-and-weaving-round3",
                "accepted": accepted,
                "noStoreAssetHeaders": no_store_ok,
                "bundleStatusWithFutureIMS": bundle_status,
                "cacheControl": cache_control,
                "browserExitCode": completed.returncode,
                "summary": browser_report.get("summary") if isinstance(browser_report, dict) else None,
            }
            write_json(out_dir / "result.json", result)
            print(json.dumps(result, indent=2))
            return 0 if accepted else 1
    finally:
        if process is not None and process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=5)


def run_release_journey(out_dir: Path) -> int:
    journey_dir = out_dir / "journey"
    journey_dir.mkdir(parents=True, exist_ok=True)
    cmd = [
        sys.executable,
        "-B",
        "-S",
        str(UNIFIED_CITY_SCRIPT),
        *(["--software"] if sys.platform != "win32" else []),
        "--city-driver",
        "sensors-only",
        "--output",
        str(journey_dir),
    ]
    completed = subprocess.run(
        cmd, cwd=ROOT, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=900
    )
    (out_dir / "release-journey.log").write_text(
        (completed.stdout or "") + ("\n--- STDERR ---\n" + completed.stderr if completed.stderr else ""),
        encoding="utf-8",
    )
    report_path = journey_dir / "unified-browser.json"
    report = json.loads(report_path.read_text(encoding="utf-8")) if report_path.exists() else {}
    accepted = completed.returncode == 0 and report.get("passed") is True
    result = {
        "schema": 1,
        "mode": "release-journey",
        "accepted": accepted,
        "exitCode": completed.returncode,
        "stage": report.get("stage"),
        "replayMatched": bool(
            report.get("replay") and report["replay"].get("before") == report["replay"].get("after")
        ),
    }
    write_json(out_dir / "result.json", result)
    print(json.dumps(result, indent=2))
    return 0 if accepted else 1


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("check", choices=["unit", "live", "release", "negative"])
    parser.add_argument(
        "--output",
        type=Path,
        default=Path(os.environ.get("PROVE_IT_OUTPUT_DIR", str(ROOT / "output" / "solid-weaving-round3"))),
    )
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    if args.check == "unit":
        return run_unit_and_parity(args.output)
    if args.check == "live":
        return run_live_suite(args.output, negative_control=False)
    if args.check == "negative":
        return run_live_suite(args.output, negative_control=True)
    return run_release_journey(args.output)


if __name__ == "__main__":
    raise SystemExit(main())
