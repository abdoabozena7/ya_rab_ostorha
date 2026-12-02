"""Compatibility import; implementation lives in backend.threejs.reinforcement.training."""
import sys
from importlib import import_module
sys.modules[__name__] = import_module("backend.threejs.reinforcement.training")
