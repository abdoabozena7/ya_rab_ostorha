"""Evaluation-only full-frame YOLOX baseline, never used by the game server.

Run from the checkout root with the installed perception Python:
    python -B -u -m tools.metro_vision_fullframe_worker --worker
Measure request-to-publication wall time in the caller, not from latencyMs.
"""

import os
import sys
import time

from backend.computer_vision.contracts import MAX_STREAMS, validate_frame
from backend.computer_vision.focus_fusion import merge_view_detections
from backend.computer_vision.worker import (
    PixelDetector,
    run_worker as run_detector_worker,
)


FULL_FRAME_METHOD = "onnxruntime-yolox-tiny-416-full"


class FullFrameDetector(PixelDetector):
    def __init__(self):
        super().__init__()
        self.model = dict(self.model, method=FULL_FRAME_METHOD)

    def process(self, frame):
        started = time.perf_counter()
        admitted, jpeg = validate_frame(frame)
        stream = admitted["streamId"]
        if stream in self.retired:
            raise ValueError("Worker rejected a retired stream")
        if stream != self.stream:
            if len(self.retired) >= MAX_STREAMS - 1:
                raise ValueError("Worker stream limit reached")
            if self.stream is not None:
                self.retired.add(self.stream)
            self.stream = stream
            self.last_id = self.last_time = -1
        if admitted["frameId"] <= self.last_id or admitted["simulationTimeS"] < self.last_time:
            raise ValueError("Worker rejected nonmonotonic frame identity/time")
        self.last_id, self.last_time = admitted["frameId"], admitted["simulationTimeS"]

        image = self.detector.decode_image(jpeg)
        tensor, ratio, width, height = self.detector.image_tensor(image)
        if (width, height) != (admitted["camera"]["width"], admitted["camera"]["height"]):
            raise ValueError("Decoded JPEG dimensions disagree with camera metadata")
        full = self._infer_view(tensor, ratio, width, height)
        detections = merge_view_detections([(full, (0, 0))], width, height)
        return {
            "streamId": stream, "frameId": admitted["frameId"],
            "simulationTimeS": admitted["simulationTimeS"],
            "camera": admitted["camera"], "ego": admitted["ego"],
            "width": width, "height": height,
            "latencyMs": round((time.perf_counter() - started) * 1000, 3),
            "model": self.model, "detections": detections, "status": "ready",
        }


def run_worker():
    return run_detector_worker(FullFrameDetector)


if __name__ == "__main__":
    if sys.argv[1:] != ["--worker"]:
        print("Use --worker for the isolated full-frame evaluation subprocess.", file=sys.stderr)
        raise SystemExit(2)
    os.environ.update({"OMP_NUM_THREADS": "2", "MKL_NUM_THREADS": "1"})
    raise SystemExit(run_worker())
