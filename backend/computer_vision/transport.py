"""Bounded JSON-lines RPC transport and worker runtime protocol for Computer Vision.

Importing this module uses only the Python standard library (`python -S` safe).
"""

from collections import deque
import json
import os
from pathlib import Path
import queue
import subprocess
import threading
from typing import Protocol, runtime_checkable

from .contracts import (
    CLOSE_TIMEOUT_S,
    DEFAULT_WORKER_THREADS,
    MAX_REPLY_CHARS,
    MODEL_PATH,
    ROOT,
    RPC_TIMEOUT_S,
    STARTUP_TIMEOUT_S,
    WORKER_PYTHON,
    validate_model_identity,
)


class FrameInferenceError(RuntimeError):
    """Per-frame validation, decoding, or staleness error that leaves the worker alive."""


@runtime_checkable
class VisionWorkerRuntime(Protocol):
    """Dependency-inverted runtime abstraction consumed by `VisionService`."""

    @property
    def alive(self) -> bool:
        """Return True while the worker runtime is connected and operational."""

    def start(self) -> dict:
        """Start the worker, verify tensor readiness, and return the model descriptor."""

    def infer(self, frame: dict) -> dict:
        """Run detector inference on one admitted camera frame."""

    def close(self) -> None:
        """Terminate any underlying worker resources idempotently."""


def build_worker_command(worker_python: Path | None = None) -> list[str]:
    """Return the canonical subprocess command for the isolated pixel detector worker."""
    executable = WORKER_PYTHON if worker_python is None else worker_python
    return [str(executable), "-B", "-u", "-m", "backend.computer_vision.worker", "--worker"]


def _reject_nonfinite_worker_json(value: str):
    raise ValueError(f"Nonfinite worker JSON: {value}")


class SubprocessVisionRuntime:
    """Bounded JSON-lines RPC subprocess transport over stdin/stdout pipes."""

    def __init__(
        self,
        *,
        command: list[str] | None = None,
        worker_python: Path | None = None,
        model_path: Path | None = None,
        startup_timeout_s: float | None = None,
        rpc_timeout_s: float | None = None,
        close_timeout_s: float | None = None,
    ):
        self._command = list(command) if command is not None else None
        self._worker_python = worker_python
        self._model_path = model_path
        self._startup_timeout_s = startup_timeout_s
        self._rpc_timeout_s = rpc_timeout_s
        self._close_timeout_s = close_timeout_s

        self.process = None
        self.threads = []
        self.replies = queue.Queue(maxsize=2)
        self.requests = queue.Queue(maxsize=1)
        self.stderr = deque(maxlen=16)
        self.stopped = threading.Event()
        self.rpc_lock = threading.Lock()
        self.close_lock = threading.Lock()
        self.sequence = 0

    @property
    def alive(self) -> bool:
        return (
            self.process is not None
            and self.process.poll() is None
            and not self.stopped.is_set()
        )

    def _publish(self, message: dict) -> None:
        try:
            self.replies.put_nowait(message)
        except queue.Full:
            pass

    def _read(self) -> None:
        try:
            while not self.stopped.is_set():
                line = self.process.stdout.readline(MAX_REPLY_CHARS + 1)
                if not line:
                    break
                if len(line) > MAX_REPLY_CHARS or not line.endswith("\n"):
                    raise ValueError("Worker reply exceeded the protocol limit")
                message = json.loads(line, parse_constant=_reject_nonfinite_worker_json)
                if type(message) is not dict:
                    raise ValueError("Worker reply must be an object")
                self._publish(message)
        except (OSError, ValueError) as error:
            self._publish({"type": "transport-error", "error": str(error)})
        finally:
            self._publish({"type": "transport-error", "error": "Vision worker disconnected"})

    def _read_errors(self) -> None:
        try:
            while not self.stopped.is_set():
                line = self.process.stderr.readline(1024)
                if not line:
                    break
                self.stderr.append(line.rstrip())
        except (OSError, ValueError):
            pass

    def _write(self) -> None:
        while not self.stopped.is_set():
            message = self.requests.get()
            if message is None:
                return
            try:
                serialized = json.dumps(message, allow_nan=False, separators=(",", ":"))
                self.process.stdin.write(serialized + "\n")
                self.process.stdin.flush()
            except (OSError, ValueError) as error:
                self._publish({"type": "transport-error", "error": str(error)})
                return

    def _receive(self, timeout: float, phase: str) -> dict:
        try:
            reply = self.replies.get(timeout=timeout)
        except queue.Empty as error:
            detail = " ".join(self.stderr)[-1500:]
            raise RuntimeError(
                f"Vision worker {phase} timed out after {timeout:g}s. {detail}"
            ) from error
        if reply.get("type") == "transport-error":
            detail = " ".join(self.stderr)[-1500:]
            raise RuntimeError(f"{reply.get('error', 'Worker transport failed')}. {detail}")
        return reply

    def start(self) -> dict:
        worker_python = WORKER_PYTHON if self._worker_python is None else self._worker_python
        model_path = MODEL_PATH if self._model_path is None else self._model_path
        startup_timeout = (
            STARTUP_TIMEOUT_S if self._startup_timeout_s is None else self._startup_timeout_s
        )
        command = (
            build_worker_command(worker_python) if self._command is None else list(self._command)
        )

        if not worker_python.is_file():
            raise RuntimeError(f"Existing perception interpreter is missing: {worker_python}")
        if not model_path.is_file():
            raise RuntimeError(f"Pinned YOLOX-Tiny weights are missing: {model_path}")

        thread_count = str(DEFAULT_WORKER_THREADS)
        environment = os.environ.copy()
        environment.update({
            "PYTHONDONTWRITEBYTECODE": "1",
            "OMP_NUM_THREADS": thread_count,
            "MKL_NUM_THREADS": thread_count,
            "HF_HUB_OFFLINE": "1",
            "TRANSFORMERS_OFFLINE": "1",
            "HF_HUB_DISABLE_TELEMETRY": "1",
        })
        try:
            self.process = subprocess.Popen(
                command,
                cwd=ROOT,
                env=environment,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                bufsize=1,
            )
            for name, target in (
                ("read", self._read),
                ("stderr", self._read_errors),
                ("write", self._write),
            ):
                thread = threading.Thread(target=target, name=f"vision-rpc-{name}", daemon=True)
                self.threads.append(thread)
                thread.start()
            reply = self._receive(startup_timeout, "startup")
            if reply.get("type") != "ready":
                raise RuntimeError(str(reply.get("error", "Vision worker was not ready"))[:2000])
            validate_model_identity(reply.get("model"))
            reply_threads = reply.get("threads")
            valid_threads = (
                isinstance(reply_threads, int)
                and not isinstance(reply_threads, bool)
                and 1 <= reply_threads <= 16
            )
            if (
                reply.get("inputShape") != [1, 3, 416, 416]
                or reply.get("outputShape") != [1, 3549, 85]
                or not valid_threads
            ):
                raise RuntimeError("Vision worker did not validate the selected tensors/threads")
            return reply["model"]
        except Exception:
            self.close()
            raise

    def infer(self, frame: dict) -> dict:
        rpc_timeout = RPC_TIMEOUT_S if self._rpc_timeout_s is None else self._rpc_timeout_s
        if not self.rpc_lock.acquire(timeout=rpc_timeout):
            raise RuntimeError("Vision worker is busy beyond the bounded RPC wait")
        try:
            if not self.alive:
                raise RuntimeError("Vision worker is not running")
            self.sequence += 1
            request_id = self.sequence
            self.requests.put_nowait({"type": "frame", "requestId": request_id, "frame": frame})
            reply = self._receive(rpc_timeout, "inference")
            if reply.get("requestId") != request_id:
                raise RuntimeError("Vision worker returned an unrelated request")
            if reply.get("type") == "error":
                raise FrameInferenceError(str(reply.get("error", "Frame inference failed"))[:2000])
            if reply.get("type") != "result":
                raise RuntimeError("Vision worker returned an invalid response")
            return reply.get("result")
        except FrameInferenceError:
            raise
        except Exception:
            self.close()
            raise
        finally:
            self.rpc_lock.release()

    def close(self) -> None:
        close_timeout = CLOSE_TIMEOUT_S if self._close_timeout_s is None else self._close_timeout_s
        with self.close_lock:
            self.stopped.set()
            self._publish({"type": "transport-error", "error": "Vision worker was closed"})
            try:
                self.requests.put_nowait(None)
            except queue.Full:
                pass
            process = self.process
            if process is not None:
                if process.poll() is None:
                    process.terminate()
                    try:
                        process.wait(timeout=close_timeout)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait(timeout=close_timeout)
                for pipe in (process.stdin, process.stdout, process.stderr):
                    if pipe is not None:
                        pipe.close()
            for thread in self.threads:
                if thread is not threading.current_thread():
                    thread.join(timeout=close_timeout)
