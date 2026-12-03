"""Deterministic Prove It verifier for Safe Space profile, 360 mouse-drag camera, reversible timeline, and simultaneous multi-camera Director View."""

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
BROWSER_SCRIPT = ROOT / "tools" / "verify-director-view-browser.mjs"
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
            "node-director-and-golden-suites",
            [
                node,
                "--test",
                "tests/director-view-and-safe-space.test.js",
                "tests/visual-collider-sync-round3.test.js",
                "tests/metro-audit-chase.test.js",
                "tests/pursuit-panel-chase.test.js",
                "tests/unified-driver-solid.test.js",
                "tests/metro-audit-driver.test.js",
                "tests/king-long-physics.test.js",
                "tests/neural-network-visualizer.test.js",
                "tests/city-controls.test.js",
            ],
        ),
    ]
    all_ok = True
    for name, cmd in commands:
        started = time.monotonic()
        completed = subprocess.run(
            cmd, cwd=ROOT, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=480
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

    result = {"schema": 1, "mode": "unit-and-parity", "accepted": all_ok, "steps": steps}
    write_json(out_dir / "unit-result.json", result)
    print(json.dumps(result, indent=2))
    return 0 if all_ok else 1


def run_live_browser(out_dir: Path, negative_control: bool = False) -> int:
    node = shutil.which("node")
    if not node:
        raise RuntimeError("Node.js is required on PATH")

    log_path = out_dir / "server.log"
    cmd = [sys.executable, "-B", "-S", "-u", "-m", "backend.threejs.server", "--host", "127.0.0.1", "--port", "0"]
    process = None
    try:
        with log_path.open("w", encoding="utf-8") as log_handle:
            process = subprocess.Popen(cmd, cwd=ROOT, stdout=log_handle, stderr=subprocess.STDOUT)
            base_url, port = await_server(process, log_path)
            with HTTP.open(Request(base_url + "api/health"), timeout=10) as resp:
                health = json.loads(resp.read())
            if not health.get("ok"):
                raise RuntimeError(f"Unhealthy standalone server response: {health}")

            pw_args = [node, str(BROWSER_SCRIPT), "--url", base_url, "--out", str(out_dir)]
            if negative_control:
                pw_args.append("--negative-control")
            completed = subprocess.run(
                pw_args, cwd=ROOT, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=180
            )
            (out_dir / "playwright.log").write_text(
                (completed.stdout or "") + ("\n--- STDERR ---\n" + completed.stderr if completed.stderr else ""),
                encoding="utf-8",
            )
            if completed.stdout:
                print(completed.stdout, end="")
            if completed.stderr:
                print(completed.stderr, file=sys.stderr, end="")
            write_json(out_dir / "server-lifecycle.json", {"baseUrl": base_url, "port": port, "exitCode": completed.returncode})
            return completed.returncode
    finally:
        if process is not None and process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=8)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=4)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mode", choices=["unit", "live", "negative"], required=True)
    args = parser.parse_args()
    out_dir = Path(os.environ.get("PROVE_IT_OUTPUT_DIR", ".")).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    if args.mode == "unit":
        return run_unit_and_parity(out_dir)
    if args.mode == "negative":
        return run_live_browser(out_dir, negative_control=True)
    return run_live_browser(out_dir, negative_control=False)


if __name__ == "__main__":
    raise SystemExit(main())
