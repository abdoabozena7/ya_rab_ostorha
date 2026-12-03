"""Reinforcement learning checkpoint verification and architecture contracts.

All helpers in this module rely strictly on the Python standard library so
`python -S` entrypoints and lightweight health checks incur zero third-party
import overhead.
"""

from __future__ import annotations

import copy
import hashlib
import json
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
CHASE_PPO_CHECKPOINT_REL = "public/threejs/pako-chase-ppo.json"
RELEASE_ALLOWLIST_REL = "config/pako-release-policies.json"
LAB_Q_POLICY_REL = "output/policy-lab.json"
MAX_CHECKPOINT_BYTES = 2_000_000
PRIMARY_PPO_MODEL_ID = "metro-dispatch-ppo-v2"
DEFAULT_PPO_PARAMETER_COUNT = 14116


def _empty_checkpoint_inspection(status: str) -> dict[str, Any]:
    return {
        "path": CHASE_PPO_CHECKPOINT_REL,
        "ready": False,
        "status": status,
        "sha256": None,
        "algorithm": None,
        "observation": None,
        "updates": None,
        "transitions": None,
        "parameterCount": None,
    }


def _is_allowlisted(allowlist_path: Path, digest: str, observation: str) -> bool:
    try:
        manifest = json.loads(allowlist_path.read_text(encoding="utf-8"))
        verified = manifest["verified"]
        if not isinstance(verified, list):
            return False
        return any(
            isinstance(entry, dict)
            and entry.get("sha256") == digest
            and entry.get("observation") == observation
            for entry in verified
        )
    except (OSError, ValueError, KeyError, TypeError, RecursionError):
        return False


def inspect_ppo_checkpoint(
    checkpoint_path: Path | None = None,
    allowlist_path: Path | None = None,
) -> dict[str, Any]:
    """Inspect and verify the shipped PPO pursuit checkpoint without executing weights."""
    target_checkpoint = (
        Path(checkpoint_path)
        if checkpoint_path is not None
        else ROOT / CHASE_PPO_CHECKPOINT_REL
    )
    target_allowlist = (
        Path(allowlist_path)
        if allowlist_path is not None
        else ROOT / RELEASE_ALLOWLIST_REL
    )

    try:
        with target_checkpoint.open("rb") as stream:
            raw = stream.read(MAX_CHECKPOINT_BYTES + 1)
    except FileNotFoundError:
        return _empty_checkpoint_inspection("missing")
    except OSError:
        return _empty_checkpoint_inspection("unreadable")

    if len(raw) > MAX_CHECKPOINT_BYTES:
        return _empty_checkpoint_inspection("invalid")

    try:
        payload = json.loads(raw)
        if not isinstance(payload, dict):
            return _empty_checkpoint_inspection("invalid")
        observation = payload["observation"]
        if not isinstance(observation, str):
            return _empty_checkpoint_inspection("invalid")
    except (ValueError, KeyError, TypeError, RecursionError):
        return _empty_checkpoint_inspection("invalid")

    digest = hashlib.sha256(raw).hexdigest()
    status = "ready" if _is_allowlisted(target_allowlist, digest, observation) else "unapproved"
    algorithm = payload.get("algorithm")
    updates = payload.get("updates")
    transitions = payload.get("transitions")
    weights = payload.get("weights")

    return {
        "path": CHASE_PPO_CHECKPOINT_REL,
        "ready": status == "ready",
        "status": status,
        "sha256": digest,
        "algorithm": algorithm if isinstance(algorithm, str) else None,
        "observation": observation,
        "updates": updates if type(updates) is int else None,
        "transitions": transitions if type(transitions) is int else None,
        "parameterCount": len(weights) if isinstance(weights, list) else None,
    }


def verify_ppo_checkpoint(
    checkpoint_path: Path | None = None,
    allowlist_path: Path | None = None,
) -> str:
    """Return checkpoint verification state: ready, missing, unreadable, invalid, or unapproved."""
    return str(
        inspect_ppo_checkpoint(
            checkpoint_path=checkpoint_path,
            allowlist_path=allowlist_path,
        )["status"]
    )


def describe_rl_architecture(
    training_snapshot: dict[str, Any] | None = None,
    *,
    root: Path = ROOT,
) -> dict[str, Any]:
    """Return structured, read-only reinforcement learning architecture metadata."""
    resolved_root = Path(root)
    checkpoint_info = inspect_ppo_checkpoint(
        checkpoint_path=resolved_root / CHASE_PPO_CHECKPOINT_REL,
        allowlist_path=resolved_root / RELEASE_ALLOWLIST_REL,
    )
    return {
        "domain": "reinforcement_learning",
        "role": (
            "Closed-loop tactical pursuit evasion (continuous PPO Actor-Critic MLP) "
            "and discrete maneuver/speed optimization (Tabular Q-Learning) under a "
            "deterministic physical safety shield."
        ),
        "primaryModel": {
            "id": PRIMARY_PPO_MODEL_ID,
            "architecture": (
                "583 ego-scan/route inputs -> 24 tanh hidden neurons -> "
                "4 linear heads (steer, effort, brake, value)"
            ),
            "parameterCount": checkpoint_info.get("parameterCount") or DEFAULT_PPO_PARAMETER_COUNT,
            "checkpointPath": CHASE_PPO_CHECKPOINT_REL,
            "status": checkpoint_info["status"],
            "ready": checkpoint_info["ready"],
            "sha256": checkpoint_info["sha256"],
            "observation": checkpoint_info["observation"],
            "updates": checkpoint_info["updates"],
            "transitions": checkpoint_info["transitions"],
        },
        "secondaryPolicy": {
            "id": "tabular-q-learning",
            "variants": [
                "pack-driving-q-v2 (135 states x 14 tactical maneuvers in src/reinforcement/pack-driving.js)",
                "lab-speed-v1 (36 states x 4 speed caps trained via backend/reinforcement/training_service.py)",
            ],
            "trainingJob": copy.deepcopy(training_snapshot),
        },
        "observationBoundary": [
            "10 Hz first-return PursuitScanner range rays (src/signal_processing/pursuit-scanner.js)",
            "ego kinematics & road-graph route clearance context (src/reinforcement/pursuit-route-context.js)",
            "observed corridor memory without hidden LOS police coordinates (src/reinforcement/observed-corridor-memory.js)",
        ],
        "safetyAuthority": [
            "src/reinforcement/pursuit-shield.js: deterministic collision & curb guard",
            "src/reinforcement/pursuit-controller.js: integrates CV pedestrian crossing brake & PED SAFE Nitro hold",
        ],
    }
