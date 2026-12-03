"""Vision lifecycle orchestration, stream registration, and latest-frame admission.

Importing this module uses only the Python standard library (`python -S` safe).
`VisionService` depends on the `VisionWorkerRuntime` protocol via constructor
dependency injection (`runtime_factory=SubprocessVisionRuntime`).
"""

from collections.abc import Callable
import copy
import threading
import time

from .contracts import (
    CLOSE_TIMEOUT_S,
    MAX_SAFE_INTEGER,
    MAX_STREAMS,
    MODEL_PATH,
    RPC_TIMEOUT_S,
    STALE_AFTER_S,
    WORKER_PYTHON,
    build_model_descriptor,
    build_vision_envelope,
    validate_frame,
    validate_model_identity,
    validate_number,
    validate_stream_id,
    validate_worker_result,
)
from .transport import FrameInferenceError, SubprocessVisionRuntime, VisionWorkerRuntime


def capabilities() -> dict:
    """Report configuration, never readiness inferred from file existence."""
    missing = []
    if not WORKER_PYTHON.is_file():
        missing.append("existing perception interpreter is missing")
    if not MODEL_PATH.is_file():
        missing.append("pinned YOLOX-Tiny weights are missing")
    return build_vision_envelope(
        "disabled",
        False,
        build_model_descriptor(),
        "; ".join(missing) or None,
    )


class VisionService:
    """Explicit model lifecycle and a single replaceable pending RGB frame."""

    def __init__(
        self,
        runtime_factory: Callable[[], VisionWorkerRuntime] = SubprocessVisionRuntime,
    ):
        if not callable(runtime_factory):
            raise TypeError("runtime_factory must be callable")
        self._runtime_factory = runtime_factory
        self._lock = threading.RLock()
        self._lifecycle = threading.RLock()
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._runtime: VisionWorkerRuntime | None = None
        self._inference_lock = None
        self._thread = None
        self._model = build_model_descriptor()
        self._model_ready = False
        self._status = "disabled"
        self._error = None
        self._pending = None
        self._result = None
        self._result_admitted_at = None
        self._last_admitted_at = None
        self._stream = None
        self._retired = set()
        self._registered_generation = None
        self._last_id = -1
        self._last_time = -1
        self._epoch = 0

    def start(self) -> dict:
        with self._lifecycle:
            with self._lock:
                if self._model_ready and self._runtime is not None and self._runtime.alive:
                    # Starting a client acknowledges the warm worker, not a frame
                    # from a previous (possibly stale) camera stream.
                    return build_vision_envelope("ready", True, self._model)
            self.close()
            with self._lock:
                self._status = "loading"
                self._stop = threading.Event()
                self._wake = threading.Event()
                runtime = self._runtime_factory()
                self._runtime = runtime
                self._inference_lock = threading.Lock()
            try:
                model = runtime.start()
                validate_model_identity(model)
                with self._lock:
                    self._model = model
                    self._model_ready = True
                    self._status = "ready"
                    self._error = None
                    self._thread = threading.Thread(
                        target=self._run,
                        name="vision-latest-frame",
                        daemon=True,
                    )
                    self._thread.start()
            except Exception as error:
                runtime.close()
                with self._lock:
                    self._runtime = None
                    self._inference_lock = None
                    self._model_ready = False
                    self._status = "error"
                    self._error = str(error)[:2000]
            return self.snapshot(self._stream)

    def _require_worker(self, operation: str) -> None:
        if not self._model_ready or self._runtime is None or not self._runtime.alive:
            raise RuntimeError(f"Start an available local vision worker before {operation}")

    def _switch_stream(self, stream: str) -> None:
        if stream in self._retired:
            raise ValueError("Retired stream cannot be resumed; register a fresh streamId")
        if len(self._retired) >= MAX_STREAMS - 1:
            raise ValueError("Stream limit reached; explicitly restart local vision")
        if self._stream is not None:
            self._retired.add(self._stream)
        self._stream = stream
        self._last_id = self._last_time = -1
        self._last_admitted_at = self._result_admitted_at = None
        self._pending = self._result = None
        self._status, self._error = "loading", None
        self._epoch += 1

    def register_stream(self, stream_id: str, generation: int) -> dict:
        """Select a stream for this worker lifetime without admitting any frame."""
        validate_stream_id(stream_id)
        validate_number(generation, "generation", 0, MAX_SAFE_INTEGER, integer=True)
        acknowledgment = {"streamId": stream_id, "generation": generation}
        with self._lock:
            self._require_worker("registering streams")
            if self._registered_generation is not None:
                if generation == self._registered_generation and stream_id == self._stream:
                    return acknowledgment
                if generation <= self._registered_generation:
                    raise ValueError("Stream generation must increase monotonically")
                if stream_id == self._stream:
                    raise ValueError("A new stream generation requires a fresh streamId")
            if stream_id != self._stream:
                self._switch_stream(stream_id)
            self._registered_generation = generation
        return acknowledgment

    def _admit(self, frame: dict):
        self._require_worker("submitting frames")
        stream = frame["streamId"]
        if stream != self._stream:
            if stream in self._retired:
                raise ValueError("Retired stream cannot be resumed; register a fresh streamId")
            if self._stream is not None:
                raise ValueError("Frame streamId is not current; register a new stream")
            # Validated raw probes can establish the first stream, but never replace one.
            self._switch_stream(stream)
        if frame["frameId"] <= self._last_id or frame["simulationTimeS"] < self._last_time:
            raise ValueError("Frame identity/time must increase monotonically within its stream")
        self._last_id = frame["frameId"]
        self._last_time = frame["simulationTimeS"]
        self._last_admitted_at = time.monotonic()
        self._status = "loading" if self._result is None else self._status
        self._error = None
        return frame, self._epoch, self._last_admitted_at, self._runtime, self._inference_lock

    def submit(self, frame: dict) -> dict:
        admitted, _ = validate_frame(frame)
        with self._lock:
            self._pending = self._admit(admitted)
            self._wake.set()
        return {
            "accepted": True,
            "streamId": admitted["streamId"],
            "frameId": admitted["frameId"],
        }

    def _execute(self, pending) -> dict:
        frame, epoch, admitted_at, runtime, inference_lock = pending
        try:
            if not inference_lock.acquire(timeout=RPC_TIMEOUT_S):
                raise RuntimeError("Vision worker is busy beyond the bounded RPC wait")
            try:
                # Do not let an obsolete dequeued frame switch the child back
                # after a newer stream has begun inference.
                with self._lock:
                    if epoch != self._epoch or runtime is not self._runtime:
                        raise FrameInferenceError(
                            "Vision result was discarded after stream reset/close"
                        )
                result = validate_worker_result(runtime.infer(frame), frame)
            finally:
                inference_lock.release()
        except Exception as error:
            with self._lock:
                if epoch == self._epoch and runtime is self._runtime:
                    self._status = "error"
                    self._error = str(error)[:2000]
                    self._result = None
            raise
        with self._lock:
            if epoch != self._epoch or runtime is not self._runtime:
                raise FrameInferenceError("Vision result was discarded after stream reset/close")
            if (
                time.monotonic() - admitted_at >= STALE_AFTER_S
                or self._last_time - frame["simulationTimeS"] >= STALE_AFTER_S
            ):
                self._status = "stale"
                self._error = "Camera frame expired during processing"
                self._result = None
                raise FrameInferenceError(self._error)
            if self._result is None or result["frameId"] > self._result["frameId"]:
                self._result = copy.deepcopy(result)
                self._result_admitted_at = admitted_at
                self._status = "ready"
                self._error = None
        return result

    def process_frame(self, frame: dict) -> dict:
        admitted, _ = validate_frame(frame)
        with self._lock:
            pending = self._admit(admitted)
            self._pending = None
        return self._execute(pending)

    def _run(self) -> None:
        while not self._stop.is_set():
            self._wake.wait()
            self._wake.clear()
            if self._stop.is_set():
                return
            with self._lock:
                pending = self._pending
                self._pending = None
            if pending is None:
                continue
            try:
                self._execute(pending)
            except Exception:
                # The exact error is retained by _execute; a later valid frame
                # can recover a decoder error without fabricating clear road.
                pass

    def snapshot(self, stream_id: str | None = None) -> dict:
        with self._lock:
            status, error, result = self._status, self._error, None
            available = self._model_ready
            if available and (self._runtime is None or not self._runtime.alive):
                self._status = status = "error"
                self._error = error = "Vision worker disconnected"
                self._model_ready = available = False
                self._result = None
            if status in ("disabled", "error"):
                return build_vision_envelope(status, False, self._model, error)
            if stream_id != self._stream:
                return build_vision_envelope(
                    "stale",
                    False,
                    self._model,
                    "No observation for the requested stream",
                )
            if self._result is not None:
                if (
                    time.monotonic() - self._result_admitted_at >= STALE_AFTER_S
                    or self._last_time - self._result["simulationTimeS"] >= STALE_AFTER_S
                ):
                    status, available, error = (
                        "stale",
                        False,
                        "Camera observation is older than 750ms",
                    )
                else:
                    result = self._result
            elif (
                self._last_admitted_at is not None
                and time.monotonic() - self._last_admitted_at >= STALE_AFTER_S
            ):
                status, available, error = "stale", False, "No fresh camera observation"
            if status == "stale":
                available = False
            return build_vision_envelope(status, available, self._model, error, result)

    def close(self) -> None:
        with self._lifecycle:
            with self._lock:
                self._stop.set()
                self._wake.set()
                runtime, thread = self._runtime, self._thread
                self._runtime = self._thread = self._inference_lock = None
                self._epoch += 1
                self._pending = self._result = None
                self._stream = None
                self._retired.clear()
                self._registered_generation = None
                self._last_id = self._last_time = -1
                self._last_admitted_at = self._result_admitted_at = None
                self._model = build_model_descriptor()
                self._model_ready = False
                self._status, self._error = "disabled", None
            if runtime is not None:
                runtime.close()
            if thread is not None and thread is not threading.current_thread():
                thread.join(timeout=RPC_TIMEOUT_S + CLOSE_TIMEOUT_S)
                if thread.is_alive():
                    with self._lock:
                        self._status = "error"
                        self._error = "Owned vision thread did not stop"
