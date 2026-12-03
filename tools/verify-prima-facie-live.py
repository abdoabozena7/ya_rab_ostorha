"""Deterministic Prove It verifier for all prima facie live visual, motion, camera, traffic, and UX fixes."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import sys
import time
from urllib.request import ProxyHandler, Request, build_opener


ROOT = Path(__file__).resolve().parents[1]
BROWSER_SCRIPT = ROOT / "tools" / "verify-prima-facie-browser.mjs"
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
            "node-standalone-and-prima-facie",
            [
                node,
                "--test",
                "--test-skip-pattern=spatial queries",
                "tests/core.test.js",
                "tests/city-controls.test.js",
                "tests/city-realism-physics.test.js",
                "tests/city-surfaces-physics.test.js",
                "tests/metro-dense-layout.test.js",
                "tests/embedded-pursuit-world.test.js",
                "tests/metro-audit-driver.test.js",
                "tests/metro-audit-render.test.js",
                "tests/metro-audit-world.test.js",
                "tests/camera-transport.test.js",
                "tests/camera-readback.test.js",
                "tests/prima-facie-fixes.test.js",
            ],
        ),
    ]
    all_ok = True
    for name, cmd in commands:
        started = time.monotonic()
        completed = subprocess.run(
            cmd, cwd=ROOT, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=420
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


def run_live_prima_facie(out_dir: Path, negative_control: bool = False) -> int:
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

            # Verify exclusive port binding: a second server targeting the same port must fail visibly.
            dup = subprocess.run(
                [sys.executable, "-B", "-S", "-m", "backend.threejs.server", "--host", "127.0.0.1", "--port", str(port)],
                cwd=ROOT,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=15,
            )
            exclusive_port_ok = dup.returncode != 0

            with HTTP.open(Request(base_url + "api/health"), timeout=10) as resp:
                health = json.loads(resp.read())

            browser_cmd = [node, str(BROWSER_SCRIPT), "--url", base_url, "--output", str(out_dir)]
            if negative_control:
                browser_cmd.append("--negative-control")
            completed = subprocess.run(
                browser_cmd, cwd=ROOT, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=480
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
                and exclusive_port_ok
                and bool(health.get("ok"))
                and bool(browser_report and browser_report.get("passed") is True)
            )
            if negative_control and browser_report:
                accepted = accepted and bool(browser_report.get("faultsRejected") is True)

            result = {
                "schema": 1,
                "mode": "negative-control" if negative_control else "live-prima-facie",
                "accepted": accepted,
                "exclusivePortRejectedDuplicateBind": exclusive_port_ok,
                "duplicateBindExitCode": dup.returncode,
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
        default=Path(os.environ.get("PROVE_IT_OUTPUT_DIR", str(ROOT / "output" / "prima-facie-check"))),
    )
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)

    if args.check == "unit":
        return run_unit_and_parity(args.output)
    if args.check == "live":
        return run_live_prima_facie(args.output, negative_control=False)
    if args.check == "release":
        return run_release_journey(args.output)
    return run_live_prima_facie(args.output, negative_control=True)


if __name__ == "__main__":
    raise SystemExit(main())
