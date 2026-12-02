"""Compatibility import; implementation lives in backend.reinforcement.baselines."""
import sys
from importlib import import_module
sys.modules[__name__] = import_module("backend.reinforcement.baselines")
