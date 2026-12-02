"""Compatibility import; implementation lives in backend.threejs.computer_vision.detector."""
import sys
from importlib import import_module
sys.modules[__name__] = import_module("backend.threejs.computer_vision.detector")
