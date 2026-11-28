"""Collect issue-specific evidence for the Metro integrity repair gate."""

import json
import os
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
CORE_ISSUES = {
    2, 3, 4, 8, 9, 10, 11, 12, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23,
    24, 25, 26, 27, 28, 29, 31, 33, 37, 40, 41, 44, 45, 46, 47, 49, 50, 51, 52, 53,
}
API_ISSUES = {5, 6, 30, 34, 43}
APP_ISSUES = {13, 32, 35, 36, 42, 48}


def run(output, name, args):
    log = output / f"{name}.log"
    with log.open("w", encoding="utf-8") as file:
        result = subprocess.run(args, cwd=ROOT, stdout=file, stderr=subprocess.STDOUT,
                                text=True, check=False)
    text = log.read_text(encoding="utf-8", errors="replace")
    if result.returncode:
        print(f"{name} exited {result.returncode}:\n{text[-3500:]}", file=sys.stderr)
    return result.returncode, text


def check_test_results(status, stdout, expected, success, failure):
    observed = {int(number) for number in re.findall(success, stdout, re.MULTILINE)}
    failed = {int(number) for number in re.findall(failure, stdout, re.MULTILINE)} & expected
    return {"accepted": status == 0 and not failed and expected <= observed, "exitCode": status,
            "passedIssues": sorted(expected & observed - failed), "failedIssues": sorted(failed),
            "missingIssues": sorted(expected - observed - failed)}


def tap_results(status, stdout, expected):
    subject = r" \d+ - .*?audit (?:\\)?#(\d+)\b"
    return check_test_results(status, stdout, expected, r"^ok" + subject, r"^not ok" + subject)


def browser(output, negative=False):
    sys.path.insert(0, str(ROOT / "scripts"))
    from verify_car_quality import run_browser

    return run_browser(output, negative, driver="verify-metro-audit-controls.mjs", timeout=250)


def verify(mode, output):
    py = [sys.executable, "-S"]
    if mode == "core":
        patterns = (
            "*metro-audit*.test.js", "city-realism-physics.test.js", "district-navigation.test.js",
            "visual-prediction.test.js", "signal_processing.test.js", "camera-transport.test.js",
            "camera-evidence.test.js",
            "district-behavior.test.js", "street-chaos-core.test.js", "metro-crazy-mode.test.js",
            "elevated-roads-and-hud.test.js",
        )
        files = sorted({str(path) for pattern in patterns for path in (ROOT / "tests").glob(pattern)})
        status, stdout = run(output, "scenario-tests",
                             ["node", "--test", "--test-concurrency=1", "--test-name-pattern=audit #", *files])
        return tap_results(status, stdout, CORE_ISSUES)
    if mode == "api":
        status, stdout = run(output, "api-tests",
                             [*py, "-m", "unittest", "discover", "-s", "tests", "-p", "test_threejs_*.py", "-v", "-b"])
        subject = r"^test_audit_(\d+)_.*\.\.\. "
        return check_test_results(status, stdout, API_ISSUES, subject + r"ok\b", subject + r"(?:FAIL|ERROR)\b")
    if mode == "browser":
        controls_exit = browser(output)
        controls = json.loads((output / "audit-controls.json").read_text(encoding="utf-8"))
        render_mode = "--headed" if os.environ.get("METRO_AUDIT_HEADED") == "1" else "--software"
        journey_exit, _ = run(output, "public-journey",
                              [*py, "scripts/verify_unified_city.py", render_mode,
                               "--output", str(output / "journey")])
        covered = set(controls.get("passedIssues", []))
        return {"accepted": controls_exit == journey_exit == 0 and APP_ISSUES <= covered,
                "controlsExit": controls_exit, "journeyExit": journey_exit,
                "passedIssues": sorted(covered), "missingIssues": sorted(APP_ISSUES - covered)}
    if mode == "model":
        return run_model(output)
    if mode == "negative":
        baseline = """
import { World } from './src/core/world.js';
import { overlaps } from './src/core/geometry.js';
const w = new World({cityVersion: 5, seed:'cairo-42', traffic:0, pedestrians:0}, 'metro');
const wall=w.statics.find(a=>a.id==='qasr-diagonal-grand-n-0');
Object.assign(w.player,{x:-510.429,z:137.245,heading:2.301476,speed:12});
if (overlaps(w.player,wall)) throw Error('Invalid baseline pose');
w.mode='manual';
w.step();
if (!overlaps(w.player,wall) || w.player.vehicle?.contact?.hitId)
  throw Error('Expected legacy collision counterexample not detected');
console.log('Legacy center-only blocker missed the swept body');
"""
        status, stdout = run(output, "legacy-contact", ["node", "--input-type=module", "-e", baseline])
        browser_exit = browser(output, True)
        return {"accepted": status == 0 and "missed the swept body" in stdout and browser_exit == 3,
                "legacyContactExit": status, "missingBundleExit": browser_exit}
    raise ValueError(f"Unknown verification mode: {mode}")


def run_model(output):
    status, stdout = run(output, "model-regressions",
                         ["node", "--test", "--test-concurrency=1",
                          "tests/metro-audit-model-release.test.js", "tests/metro-audit-vision-labels.test.js"])
    regression = tap_results(status, stdout, {7, 38, 39})
    comparison_exit, _ = run(output, "comparison-worker-regression",
                             [sys.executable, "-S", "-m", "unittest", "discover", "-s", "tests",
                              "-p", "test_metro_vision_fullframe_worker.py", "-v"])
    tool = ["node", "tools/verify-metro-audit-models.mjs"]
    probe_exit, probe_log = run(output, "retained-pixel-probe", [*tool, "probe-retained"])
    fields = {
        "manifest": "METRO_AUDIT_HOLDOUT_MANIFEST",
        "manifestSha": "METRO_AUDIT_HOLDOUT_MANIFEST_SHA256",
        "recording": "METRO_AUDIT_HOLDOUT_RECORDING",
        "recordingSha": "METRO_AUDIT_HOLDOUT_RECORDING_SHA256",
    }
    inputs = {field: os.environ[name] for field, name in fields.items() if os.environ.get(name)}
    if inputs and len(inputs) != len(fields):
        raise ValueError(f"Missing held-out evidence inputs: {sorted(set(fields) - set(inputs))}")
    args = [*tool, "score", *(arg for key, value in inputs.items() for arg in (f"--{key}", value))] if inputs else tool
    score_exit, score_log = run(output, "held-out-metro-score", args)
    score = json.loads(score_log)
    probe = json.loads(probe_log) if probe_exit == 0 else {"status": "BLOCKED"}
    return {"accepted": regression["accepted"] and comparison_exit == score_exit == 0 and
            score.get("status") == "MEASURED" and score.get("eligibleRenderedEvidence") is True,
            "regression": regression, "comparisonWorkerExit": comparison_exit,
            "retainedProbe": probe, "score": score}


if __name__ == "__main__":
    evidence = Path(os.environ["PROVE_IT_OUTPUT_DIR"]).resolve()
    report = verify(sys.argv[1], evidence)
    (evidence / "result.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(json.dumps(report))
    sys.exit(0 if report["accepted"] else 1)
