"""Standalone Reinforcement Learning backend contracts and training lifecycle."""

from __future__ import annotations

from .contracts import (
    CHASE_PPO_CHECKPOINT_REL,
    LAB_Q_POLICY_REL,
    MAX_CHECKPOINT_BYTES,
    PRIMARY_PPO_MODEL_ID,
    RELEASE_ALLOWLIST_REL,
    ROOT,
    describe_rl_architecture,
    inspect_ppo_checkpoint,
    verify_ppo_checkpoint,
)
from .training_service import (
    PolicyTrainingService,
    TrainingJob,
    WEIGHTS,
    _claim_target,
    claim_file_lease,
)

__all__ = [
    "CHASE_PPO_CHECKPOINT_REL",
    "LAB_Q_POLICY_REL",
    "MAX_CHECKPOINT_BYTES",
    "PRIMARY_PPO_MODEL_ID",
    "PolicyTrainingService",
    "RELEASE_ALLOWLIST_REL",
    "ROOT",
    "TrainingJob",
    "WEIGHTS",
    "claim_file_lease",
    "describe_rl_architecture",
    "inspect_ppo_checkpoint",
    "verify_ppo_checkpoint",
]
