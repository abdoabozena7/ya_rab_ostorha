"""Compatibility import; implementation lives in backend.reinforcement.teacher."""
import sys
from importlib import import_module
sys.modules[__name__] = import_module("backend.reinforcement.teacher")
