"""Verify the shipped Metro City in Chromium against an owned loopback server."""

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path
from urllib.request import ProxyHandler, Request, build_opener


ROOT = Path(__file__).resolve().parents[1]
BROWSER = ROOT / "tools" / "verify-unified-city-browser.mjs"
HTTP = build_opener(ProxyHandler({}))
READY = re.compile(r"Three\.js: (http://127\.0\.0\.1:[1-9][0-9]*/)")
ASSETS = {
    "/public/threejs/game.bundle.js": {"application/javascript", "text/javascript"},
    "/public/threejs/game.styles.css": {"text/css"},
    "/public/threejs/pursuit-lab-worker.bundle.js": {"application/javascript", "text/javascript"},
    "/public/threejs/pako-chase-ppo.json": {"application/json"},
}


def write_report(output, name, value):
    (output / name).write_text(json.dumps(value, indent=2) + "\n", encoding="utf-8")


def await_server(process, log_path):
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        for line in log_path.read_text(encoding="utf-8", errors="replace").splitlines():
            if match := READY.fullmatch(line):
                return match[1]
        if process.poll() is not None:
            raise RuntimeError(f"Standalone server exited with {process.returncode}; see {log_path}")
        time.sleep(0.1)
    raise TimeoutError(f"Standalone server did not announce loopback readiness; see {log_path}")


def check_http(base, report):
    def get(path, method="GET"):
        with HTTP.open(Request(base + path.lstrip("/"), method=method), timeout=10) as response:
            body = response.read()
            content_type = response.headers.get_content_type()
            report["requests"].append({
                "method": method, "path": path, "status": response.status,
                "contentType": content_type, "bytes": len(body),
                "sha256": hashlib.sha256(body).hexdigest(),
            })
            if response.status != 200 or response.geturl() != base + path.lstrip("/"):
                raise RuntimeError(f"Unexpected response for {method} {path}")
        return body, content_type

    raw, content_type = get("/api/health")
    health = report["health"] = json.loads(raw)
    if (content_type != "application/json" or health.get("ok") is not True
            or health.get("service") != "ya-rab-ostorha-threejs"
            or health.get("mode") != "threejs" or health.get("externalSimulator") is not False):
        raise RuntimeError(f"Wrong standalone server: {health!r}")

    html, content_type = get("/")
    if (content_type != "text/html" or html != (ROOT / "index.html").read_bytes()
            or b'dashboard.bundle.js' in html
            or b'src="/public/threejs/game.bundle.js"' not in html
            or b'href="/public/threejs/game.styles.css"' not in html):
        raise RuntimeError("The root route did not serve the standalone game entrypoint")
    if get("/", "HEAD")[0]:
        raise RuntimeError("HEAD / returned an unexpected body")
    for path, types in ASSETS.items():
        body, content_type = get(path)
        if not body or content_type not in types or body != (ROOT / path[1:]).read_bytes():
            raise RuntimeError(f"Incorrect bytes or content type for {path}")


def run_browser(base, output, args):
    node = shutil.which("node")
    if not node:
        raise RuntimeError("Node.js is required. Install the locked dependencies with npm ci.")
    env = {**os.environ, "THREEJS_URL": base, "PROVE_IT_OUTPUT_DIR": str(output)}
    command = [
        node, str(BROWSER), "--city-driver", args.city_driver,
        "--arrival-timeout", str(args.arrival_timeout),
    ]
    for name in ("headed", "software", "camera"):
        if getattr(args, name):
            command.append(f"--{name}")
    if args.negative_control:
        command.extend(("--negative-control", args.negative_control))
    return subprocess.run(command, cwd=ROOT, env=env, timeout=args.timeout, check=False).returncode


def run(output, args):
    log_path = output / "server.log"
    command = [
        sys.executable, "-B", "-S", "-u", "-m", "backend.threejs.server",
        "--host", "127.0.0.1", "--port", "0",
    ]
    http = {"schemaVersion": 1, "passed": False, "requests": []}
    lifecycle = {"schemaVersion": 1, "command": command, "sitePackagesDisabled": True}
    process = base = None
    result = 1
    with log_path.open("w", encoding="utf-8") as log:
        try:
            process = subprocess.Popen(command, cwd=ROOT, stdout=log, stderr=subprocess.STDOUT)
            lifecycle["ownedPid"] = process.pid
            base = await_server(process, log_path)
            lifecycle["url"] = http["url"] = base
            check_http(base, http)
            http["passed"] = True
            result = 0 if args.http_only else run_browser(base, output, args)
            if not args.http_only:
                lifecycle["browserExitCode"] = result
        except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as error:
            lifecycle["failure"] = str(error)
            if not http["passed"]:
                http["failure"] = str(error)
            print(f"Unified City verification failed: {error}", file=sys.stderr)
        finally:
            write_report(output, "standalone-http.json", http)
            if process is not None:
                try:
                    if process.poll() is None and base and not args.http_only and (
                            args.city_driver == "vision-first" or args.camera):
                        with HTTP.open(Request(base + "api/vision/stop", data=b"", method="POST"),
                                       timeout=15) as response:
                            lifecycle["visionStopStatus"] = json.load(response)["status"]
                except (OSError, ValueError, KeyError) as error:
                    lifecycle["visionStopError"] = str(error)
                    print(f"Owned vision worker cleanup failed: {error}", file=sys.stderr)
                    if not result:
                        result = 1
                finally:
                    if process.poll() is None:
                        process.terminate()
                        try:
                            process.wait(timeout=10)
                        except subprocess.TimeoutExpired:
                            process.kill()
                            process.wait(timeout=5)
                    lifecycle["stopped"] = process.poll() is not None
                    lifecycle["serverExitCode"] = process.returncode
            write_report(output, "server-lifecycle.json", lifecycle)
    print(f"Unified City evidence: {output}", flush=True)
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=Path(os.environ.get(
        "PROVE_IT_OUTPUT_DIR", str(ROOT / "output" / "unified-browser"))),
        help="Fresh evidence directory (default: PROVE_IT_OUTPUT_DIR or output/unified-browser)")
    parser.add_argument("--http-only", action="store_true", help="Only verify the real standalone HTTP entrypoint")
    parser.add_argument("--negative-control", choices=["wrong-profile"],
                        help="Use Settings to load 28/32 and require rejection by the shipped-profile oracle")
    parser.add_argument("--city-driver", choices=["sensors-only", "vision-first"], default="sensors-only",
                        help="Phone autopilot; vision-first requires the real installed CPU worker and model")
    parser.add_argument("--headed", action="store_true", help="Show the Chromium window")
    parser.add_argument("--software", action="store_true",
                        help="Use Chromium SwiftShader and the game's Performance graphics preset")
    parser.add_argument("--camera", action="store_true", default=os.environ.get("METRO_VERIFY_CAMERA") == "1",
                        help="Also exercise exact raw/detection frame pairing with the real detector")
    parser.add_argument("--arrival-timeout", type=int, default=480, help="Wall seconds allowed for the Phone trip")
    parser.add_argument("--timeout", type=int, default=900, help="Maximum wall seconds for the entire browser run")
    args = parser.parse_args()
    if args.timeout <= 0 or args.arrival_timeout <= 0:
        parser.error("timeouts must be positive")
    if not (args.http_only or args.negative_control) and args.arrival_timeout >= args.timeout:
        parser.error("the live journey requires --arrival-timeout < --timeout")
    if args.negative_control and (args.http_only or args.camera or args.city_driver != "sensors-only"):
        parser.error("--negative-control wrong-profile is a browser opening check without the detector")
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=True)
    for name in ("server.log", "standalone-http.json", "server-lifecycle.json", "unified-browser.json"):
        if (output / name).exists():
            parser.error(f"{output} already contains evidence; choose a fresh --output directory")
    return run(output, args)


if __name__ == "__main__":
    sys.exit(main())
