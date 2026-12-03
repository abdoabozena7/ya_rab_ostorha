"""Thread-safe bounded telemetry and camera preview store for the Three.js server."""

from __future__ import annotations

import threading
import time
from typing import Any

STATE_STALE_SECONDS = 2.0
ALLOWED_STATE_FIELDS = frozenset({
    "speedKmh",
    "fuel",
    "mode",
    "safety",
    "position",
    "onRoad",
    "sensorsM",
    "light",
    "destination",
    "actors",
})
DEFAULT_TELEMETRY_STATE: dict[str, Any] = {
    "connected": False,
    "speedKmh": 0,
    "fuel": 100,
    "mode": "manual",
}


class TelemetryStore:
    """Hold bounded latest vehicle telemetry, raw camera JPEG, and admitted vision preview."""

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.state: dict[str, Any] = dict(DEFAULT_TELEMETRY_STATE)
        self.state_at: float = 0.0
        self.frame: bytes = b""
        self.frame_id: int = 0
        self.vision_frame: bytes = b""
        self.vision_metadata: dict[str, Any] | None = None
        self.vision_registration: tuple[str, int] | None = None

    def clear_vision(self) -> None:
        """Reset stream-admitted vision preview bytes and metadata (caller holds lock or inits)."""
        self.vision_frame = b""
        self.vision_metadata = None
        self.vision_registration = None

    def update_state(self, data: dict[str, Any]) -> None:
        """Validate and replace the bounded vehicle telemetry snapshot."""
        if set(data) - ALLOWED_STATE_FIELDS:
            raise ValueError("Unknown state field")
        with self.lock:
            self.state = {**data, "connected": True}
            self.state_at = time.monotonic()

    def read_state(self) -> dict[str, Any]:
        """Return a fresh copy of telemetry state with live connection staleness applied."""
        with self.lock:
            snapshot = self.state.copy()
            snapshot["connected"] = bool(
                snapshot["connected"] and (time.monotonic() - self.state_at < STATE_STALE_SECONDS)
            )
        return snapshot

    def record_camera_frame(self, frame: bytes) -> int:
        """Replace the latest raw camera preview JPEG and return its monotonic frame ID."""
        with self.lock:
            self.frame = frame
            self.frame_id += 1
            return self.frame_id

    def read_camera_frame(self) -> tuple[bytes, int]:
        """Return the latest raw camera preview JPEG bytes and frame ID."""
        with self.lock:
            return self.frame, self.frame_id

    def read_vision_frame(self) -> tuple[bytes, dict[str, Any] | None]:
        """Return the latest stream-admitted front vision JPEG and its metadata copy."""
        with self.lock:
            metadata = None if self.vision_metadata is None else self.vision_metadata.copy()
            return self.vision_frame, metadata


Store = TelemetryStore
