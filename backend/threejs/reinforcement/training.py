"""Run the local JS simulation trainer as an isolated background process."""

import errno
import json
import os
import shutil
import subprocess
import threading
import time
from pathlib import Path

if os.name == "nt":
    import msvcrt
else:
    import fcntl

ROOT = Path(__file__).resolve().parents[3]
WEIGHTS = ROOT / "output" / "policy-lab.json"


def _claim_target(path):
    # Keep the lock file at a stable path/inode even after releasing the claim.
    lease = path.open("a+b")
    try:
        if os.name == "nt":
            lease.seek(0)
            msvcrt.locking(lease.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError as error:
        lease.close()
        if error.errno in (errno.EACCES, errno.EAGAIN):
            return None
        raise
    return lease


class TrainingJob:
    def __init__(self, weights=WEIGHTS):
        self.lock = threading.Lock()
        self.process = None
        self.weights = weights.resolve()
        self.report = self.weights.with_name(self.weights.stem + "-evaluation.json")
        self.log = self.weights.with_name(self.weights.stem + "-training.log")
        self._lease = None
        self._closed = False

    def _running(self):
        running = self.process is not None and self.process.poll() is None
        if not running and self._lease is not None:
            self._lease.close()
            self._lease = None
        return running

    def _watch(self, process):
        while True:
            with self.lock:
                if self.process is not process or not self._running():
                    return
            time.sleep(0.1)

    def snapshot(self):
        with self.lock:
            running = self._running()
            exit_code = None if self.process is None or running else self.process.returncode
        episodes = None
        if self.weights.exists():
            try:
                episodes = json.loads(self.weights.read_text(encoding="utf-8")).get("episodes")
            except (OSError, ValueError):
                pass
        report = None
        if self.report.exists() and not running:
            try:
                saved = json.loads(self.report.read_text(encoding="utf-8"))
                if saved.get("trainEpisodes") == episodes:
                    report = {"baseline": saved["baseline"], "trained": saved["trained"],
                              "evaluationSeeds": saved["evaluationSeeds"]}
            except (OSError, ValueError, KeyError):
                pass
        return {"schemaVersion": 1, "running": running, "exitCode": exit_code,
                "episodes": episodes, "weightsReady": self.weights.exists(), "report": report}

    def start(self):
        with self.lock:
            if self._closed:
                raise RuntimeError("The training owner is shutting down")
            if self._running():
                return False
            node = shutil.which("node")
            if not node:
                raise RuntimeError("Node.js is required for training")
            try:
                self.weights.parent.mkdir(parents=True, exist_ok=True)
                self._lease = _claim_target(self.weights.with_suffix(".lock"))
                if self._lease is None:
                    return False
                command = [node, str(ROOT / "tools" / "train-policy.mjs"),
                           str(self.weights), "24", "8"]
                if self.weights.exists():
                    command.append("--resume")
                with self.log.open("w", encoding="utf-8") as stream:
                    self.process = subprocess.Popen(
                        command, cwd=ROOT, stdout=stream, stderr=subprocess.STDOUT,
                        creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
                        start_new_session=os.name != "nt",
                    )
                threading.Thread(target=self._watch, args=(self.process,), daemon=True).start()
            except BaseException as error:
                self._stop()
                if isinstance(error, OSError):
                    raise RuntimeError(f"Could not start training: {error}") from error
                raise
        return True

    def _stop(self):
        if not self._running():
            return False
        try:
            self.process.terminate()
            try:
                self.process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait(timeout=5)
        except (OSError, subprocess.TimeoutExpired) as error:
            raise RuntimeError(f"Could not stop and reap the owned training worker: {error}") from error
        finally:
            self._running()
        return True

    def stop(self):
        with self.lock:
            return self._stop()

    def close(self):
        with self.lock:
            self._closed = True
            self._stop()
