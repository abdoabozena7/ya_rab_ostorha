"""Compatibility import and worker entry; implementation lives in backend.threejs.computer_vision.vision_tracking."""
import sys
from importlib import import_module

_module = import_module("backend.threejs.computer_vision.vision_tracking")
if __name__ == "__main__":
    if sys.argv[1:] != ["--worker"]:
        print("Use --worker for the owned local pixel-detector subprocess.", file=sys.stderr)
        raise SystemExit(2)
    raise SystemExit(_module.run_worker())
sys.modules[__name__] = _module
