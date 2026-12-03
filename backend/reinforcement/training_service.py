"""Isolated subprocess service for offline Tabular Q-Learning lab policy training."""

from __future__ import annotations

import errno
import json
import os
import shutil
import subprocess
import threading
import time
from pathlib import Path
from typing import Any, BinaryIO, Callable

from .contracts import LAB_Q_POLICY_REL, ROOT

if os.name == "nt":
    import msvcrt
else:
    import fcntl

WEIGHTS = ROOT / LAB_Q_POLICY_REL
DEFAULT_TRAINER_SCRIPT = ROOT / "tools" / "train-policy.mjs"
DEFAULT_TRAIN_EPISODES = 24
DEFAULT_EVAL_EPISODES = 8
DEFAULT_STOP_TIMEOUT_S = 5.0
WATCH_POLL_INTERVAL_S = 0.1


def claim_file_lease(path: Path) -> BinaryIO | None:
    """Acquire a non-blocking exclusive OS file lock without unlinking the lock inode."""
    lease = Path(path).open("a+b")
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


_claim_target = claim_file_lease


def _read_episodes_and_report(
    weights_path: Path,
    report_path: Path,
    *,
    running: bool,
) -> tuple[int | None, dict[str, Any] | None]:
    episodes: int | None = None
    if weights_path.exists():
        try:
            raw_episodes = json.loads(weights_path.read_text(encoding="utf-8")).get("episodes")
            if type(raw_episodes) is int:
                episodes = raw_episodes
        except (OSError, ValueError, AttributeError):
            pass

    report: dict[str, Any] | None = None
    if report_path.exists() and not running:
        try:
            saved = json.loads(report_path.read_text(encoding="utf-8"))
            if isinstance(saved, dict) and saved.get("trainEpisodes") == episodes:
                report = {
                    "baseline": saved["baseline"],
                    "trained": saved["trained"],
                    "evaluationSeeds": saved["evaluationSeeds"],
                }
        except (OSError, ValueError, KeyError, TypeError):
            pass

    return episodes, report


class PolicyTrainingService:
    """Own at most one isolated Node.js lab-policy trainer backed by an OS file lease."""

    def __init__(
        self,
        weights: Path = WEIGHTS,
        *,
        trainer_script: Path = DEFAULT_TRAINER_SCRIPT,
        train_episodes: int = DEFAULT_TRAIN_EPISODES,
        eval_episodes: int = DEFAULT_EVAL_EPISODES,
        stop_timeout_s: float = DEFAULT_STOP_TIMEOUT_S,
        node_locator: Callable[[], str | None] | None = None,
        popen_factory: Callable[..., subprocess.Popen[Any]] | None = None,
    ) -> None:
        self.lock = threading.Lock()
        self.process: subprocess.Popen[Any] | None = None
        self.weights = Path(weights).resolve()
        self.report = self.weights.with_name(f"{self.weights.stem}-evaluation.json")
        self.log = self.weights.with_name(f"{self.weights.stem}-training.log")
        self.trainer_script = Path(trainer_script)
        self.train_episodes = train_episodes
        self.eval_episodes = eval_episodes
        self.stop_timeout_s = stop_timeout_s
        self._node_locator = node_locator
        self._popen_factory = popen_factory
        self._lease: BinaryIO | None = None
        self._closed = False

    def _release_lease_unlocked(self) -> None:
        if self._lease is not None:
            self._lease.close()
            self._lease = None

    def _running(self) -> bool:
        running = self.process is not None and self.process.poll() is None
        if not running:
            self._release_lease_unlocked()
        return running

    def _watch(self, process: subprocess.Popen[Any]) -> None:
        while True:
            with self.lock:
                if self.process is not process or not self._running():
                    return
            time.sleep(WATCH_POLL_INTERVAL_S)

    def snapshot(self) -> dict[str, Any]:
        with self.lock:
            running = self._running()
            exit_code = None if self.process is None or running else self.process.returncode
        episodes, report = _read_episodes_and_report(
            self.weights,
            self.report,
            running=running,
        )
        return {
            "schemaVersion": 1,
            "running": running,
            "exitCode": exit_code,
            "episodes": episodes,
            "weightsReady": self.weights.exists(),
            "report": report,
        }

    def _resolve_node_binary(self) -> str:
        node = (
            self._node_locator()
            if self._node_locator is not None
            else shutil.which("node")
        )
        if not node:
            raise RuntimeError("Node.js is required for training")
        return node

    def _build_command(self, node_binary: str) -> list[str]:
        command = [
            node_binary,
            str(self.trainer_script),
            str(self.weights),
            str(self.train_episodes),
            str(self.eval_episodes),
        ]
        if self.weights.exists():
            command.append("--resume")
        return command

    def start(self) -> bool:
        with self.lock:
            if self._closed:
                raise RuntimeError("The training owner is shutting down")
            if self._running():
                return False
            node_binary = self._resolve_node_binary()
            popen = self._popen_factory if self._popen_factory is not None else subprocess.Popen
            try:
                self.weights.parent.mkdir(parents=True, exist_ok=True)
                self._lease = claim_file_lease(self.weights.with_suffix(".lock"))
                if self._lease is None:
                    return False
                command = self._build_command(node_binary)
                with self.log.open("w", encoding="utf-8") as stream:
                    self.process = popen(
                        command,
                        cwd=ROOT,
                        stdout=stream,
                        stderr=subprocess.STDOUT,
                        creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
                        start_new_session=os.name != "nt",
                    )
                threading.Thread(
                    target=self._watch,
                    args=(self.process,),
                    name="rl-policy-training-watch",
                    daemon=True,
                ).start()
            except BaseException as error:
                self._stop_unlocked()
                if isinstance(error, OSError):
                    raise RuntimeError(f"Could not start training: {error}") from error
                raise
        return True

    def _stop_unlocked(self) -> bool:
        if not self._running():
            return False
        assert self.process is not None
        try:
            self.process.terminate()
            try:
                self.process.wait(timeout=self.stop_timeout_s)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait(timeout=self.stop_timeout_s)
        except (OSError, subprocess.TimeoutExpired) as error:
            raise RuntimeError(
                f"Could not stop and reap the owned training worker: {error}"
            ) from error
        finally:
            self._running()
        return True

    def stop(self) -> bool:
        with self.lock:
            return self._stop_unlocked()

    def close(self) -> None:
        with self.lock:
            self._closed = True
            self._stop_unlocked()


TrainingJob = PolicyTrainingService
