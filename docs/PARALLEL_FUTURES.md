# Parallel Futures — adaptive counterfactual trajectory exploration (`parallel-futures-v1`)

> **Research prototype.** Parallel Futures is simulation research inside the standalone Three.js game. It is not
> a certified automotive safety system and gives no road-safety guarantee. A minimum-risk fallback is a least-harm
> choice, never a promise of survival.

Parallel Futures extends the emergency decision intelligence
([`EMERGENCY_DECISION_INTELLIGENCE.md`](./EMERGENCY_DECISION_INTELLIGENCE.md)). When an emergency develops, it
explores several complete future recovery programs from one legal estimated snapshot, rejects the unacceptable
ones, selects the strongest feasible one, executes only its next bounded portion and replans. In the live Metro
City the game can then replay that real planning trace as a cinematic time freeze.

## 1. Using it in the game

1. Start the game (`npm start`) and open **Chase → AI Survive**, or use **Tools → Decision lab → Launch Al-Warraq**.
   Pick any emergency scenario (Al-Warraq A/B/C or an emergency family) and press the start button.
2. The emergency HUD shows **System** (default **Parallel Futures · Adaptive Counterfactual Search + Safety**; the
   previous selected model, the five baselines, the fixed-count comparison and the no-learning ablation stay
   selectable) and **Futures**:
   - **Cinematic** — the first major decision of an emergency freezes the World at its decision tick and replays the
     search: translucent versions of your own vehicle emerge, travel along their predicted trajectories, fail
     (crimson, with predicted contact flares), stay uncertain (amber), or pass (sage); the selected future is revealed
     last, solidifies (ivory gold), the others dissolve, and it reintegrates into the real car before time resumes and
     the controller executes it.
   - **Compact** — the same recorded futures are drawn as a short overlay while time keeps running.
   - **Off** — no presentation; planning is identical.
3. **Enter**, **Escape** or the **Skip · Enter** pill end a cinematic early; **Space** does too while the City is
   frozen. During the slow-motion lead, while you still drive, Space keeps its normal brake function. Skipping only
   shortens the presentation.
4. **Tools → Decision lab → Emergency Intervention Trace → Parallel Futures decisions** lists the recorded major
   decisions; **Replay** re-presents a trace (the World stays paused).

Later decisions in the same emergency are shown as short freezes only after at least 3.5 s of free-running time;
inside that window they appear as compact echoes. A queued decision is dropped if the World has moved more than
four ticks past its decision tick, so a replay never starts from a stale state.

## 2. Three separate time domains

| Domain | Where it lives | Meaning |
| --- | --- | --- |
| Simulation time | `trace.tick`, `trace.tS` | The World tick of the estimated snapshot the search started from. |
| Planning time | `trace.timing.planningWallMs`, `trace.timing.modeledLatencyMs`, `trace.timing.deadlineMs` | Measured wall time of the search, and the deterministic modelled cost charged against the 16.67 ms decision deadline. |
| Cinematic time | presentation only | How long the director takes to replay the trace for a human viewer (≈8 s for the first decision). |

The presentation changes only **how many fixed 60 Hz ticks run per display frame**. From the commit of a major
decision until the restore phase no tick runs; the tick content is identical with presentation cinematic, compact
or off. Planning never sees wall-clock time, so a freeze cannot give the planner extra computation.

## 3. Architecture

```text
legal estimated snapshot (sensor fusion, odometry, map; never world.actors or scenario labels)
   │
   ├─ situation complexity  (hazards, interacting participants, VRUs, heavy vehicles, occlusions,
   │                          urgency, time available, prediction uncertainty, mode ambiguity, action diversity)
   ├─ exploration budget    (min / initial / max futures, branching depth, satisficing risk; always capped by
   │                          the futures the 16.67 ms deadline affords under the modelled cost)
   ├─ guidance              (GRU actor-critic prior + trim + critic value; Futures Prior Network prior, value and
   │                          deep-search need)
   ├─ search engine         (default CEM; VOI best-first and PUCT tree search are selectable competitors)
   │     proposals → cheap prefix check → full rollout on the real plant against the multi-modal world model
   │     → risks (frontal, rear, lateral, VRU, heavy, boundary, stability, feasibility, uncertainty, secondary)
   │     → prefix pruning (only with a hard-violation-free incumbent) → contingency branches on uncertainty
   ├─ selection             (accepted → soft-only → minimum harm; prior, value and contingency adjustments)
   ├─ decision + trace      (the same record for every engine)
   └─ closed-loop execution (only the next bounded portion; replans on branch points, unsafe commitments,
                             trigger events; the independent safety layer and 8-state FSM are unchanged)
```

| File | Responsibility |
| --- | --- |
| `src/reinforcement/parallel-futures-contracts.js` | System ids, origins, verdicts, trace schema and `validatePlanningTrace`. |
| `src/reinforcement/parallel-futures-core.js` | Complexity, budget, cost model, guidance, futures, evaluator, contingency, selection and trace builder. |
| `src/reinforcement/parallel-futures-search-{cem,voi,tree,fixed}.js` | Competing search engines (same kit, same interface). |
| `src/reinforcement/parallel-futures-engines.js` | Engine registry; default chosen by the development shootout. |
| `src/reinforcement/parallel-futures.js` | Facade: engine search → selection → decision record + trace. |
| `src/reinforcement/parallel-futures-learning.js` | Futures Prior Network (inference, checkpoint loading). |
| `src/reinforcement/emergency-decision-candidates.js` | Plant: three-phase programs and multi-segment sequence programs executed identically in prediction and live control. |
| `src/reinforcement/emergency-integrated-controller.js` | PF systems, commit/major-event detection, execution log. |
| `src/reinforcement/emergency-live-session.js` | Live feed for the presentation, predicted-versus-actual checks. |
| `src/render/parallel-futures-director.js` | Presentation state machine, cinematic time, camera choreography. |
| `src/render/parallel-futures-view.js` | Ghost vehicles, trails, predicted reactions, collision flares, dissolves (separate overlay pass). |
| `src/render/cinematic-post.js` | Time-freeze grade and temporal distortion uniforms. |
| `src/ui/parallel-futures-{hud,audio}.js` | Caption, controls and procedural audio cues. |

### Multi-step programs

Every future is a complete program: a catalogue strategy has three timed phases (immediate, capture, stabilise);
sequence programs chain several strategies (for example *brake straight, then capture the freed lane*). The live
replanner executes the same program the prediction evaluated (60 Hz execution versus 20 Hz prediction differs by
under 0.9 m at the endpoint in the unit test).

### Adaptive search

The default CEM engine samples program parameters (switch time, lateral shift, brake and steer scale) around
prior-ranked anchors and refits elites; the number of iterations depends on the budget, the incumbent's risk and
the satisficing threshold set by urgency. Simple situations stop after a few futures; complex ones explore
substantially more and branch on uncertainty. The modelled cost is calibrated on development frames (rollout
0.22 ms + 0.06 ms per participant/occlusion zone; critic value call 0.75 ms; overhead 2.2 ms). Because a
crowded scene costs more per future (a police siege simulates 10–17 participants per rollout), the deadline
affords fewer futures there than in a sparse but equally complex scene: available computation is one of the
budget's inputs, not a side effect.

The first anchors are the heuristic lane anchor (brake, decelerate or hold), then the Futures Prior Network's three
most probable programs, then one program per feasible direction. Without a learned prior the heuristic order is
used. The lane anchor goes first so that a confidently wrong proposal can still be pruned by its cheap prefix check;
at very small budgets the learned proposals replace some direction-coverage anchors, and the CEM population keeps a
floor of 3 % sampling mass on every catalogue mode.

A committed program is re-observed every 0.25 s (`periodicReplanS`) from the latest legal estimate in addition to
the trigger-driven replans (unsafe commitment, prediction deviation, captured lane blocked, branch points).

### Learning

- The temporal GRU actor-critic provides long-term recovery values at rollout tails (evaluated without advancing
  its recurrent memory), continuous trims and its strategy probabilities, which are input features of the
  Futures Prior Network.
- The Futures Prior Network (`public/threejs/parallel-futures-prior-v1.json`) is trained by expert iteration
  (`node tools/train-parallel-futures.mjs`) on training seeds 73001–73040, 73201–73230 and 73401–73430 (inside the
  reserved training range 73001–74999) and validated on 74501–74515. The planner uses two of its heads: the program
  prior, which decides which programs are explored first and shapes the CEM sampling mixture, and the deep-search
  head, which funds extra CEM rounds and contingency branches. Its value head is trained on Monte-Carlo returns and
  reported in the training report, but the planner does not consume it: rollout tail values come from the GRU critic.
  When the network is loaded its prior leads the proposal prior on its own (`rlPriorMix` 0); without it the GRU prior
  is used.
- The prior only breaks selection near-ties: its penalty is capped at `priorWeight × priorLogCap` (0.03), so it
  never overrides a materially lower predicted risk.
- `parallel-futures-no-learning` disables every learned component; the benchmark compares it on the same seeds.

### Development decisions (development seeds only)

These choices were made on development seeds 71001–71999 and never on evaluation, training-validation, betrayal
evaluation or held-out seeds, with two disclosed exceptions. The proposal-prior choice also used the network's
training-validation report (seeds 74501–74515). Until the final run, the benchmark's development profile
(`PF_BENCH_QUICK=1`) scheduled one seed from each evaluation split (for example 72001, 72101, 75001, 90001). One such
run (box-in seed 72101) prompted a post-impact scoping amendment of the box-in audit, which was reverted after
independent review (section 5). The development profile now uses development seeds only.

| Question | Evidence | Decision |
| --- | --- | --- |
| Default engine | 6-seed shootout over the emergency catalogue: solvable collision-free CEM 1.000, VOI 0.987, tree 0.974, fixed-15 0.935, existing model 0.961 | CEM |
| Cost of a critic tail value | Regression over sequential decisions: ≈3.2–3.5 rollout units (two mirrored GRU passes) | 0.75 ms per value call, three calls reserved inside the deadline |
| Proposal prior | Main families: GRU-only 0.935 solvable collision-free, FPN-only 0.987, 0.4/0.6 mixture 0.987; the network's engine-level tight agreement 0.667 versus 0.547 for the mixture and 0.346 for GRU-only (training validation seeds) | Futures Prior Network alone when loaded |
| Uncapped prior penalty | Flipped 6.1 % of selections towards plans with higher predicted risk | Penalty capped at 0.03 |
| Periodic re-observation | Main families unchanged within noise (one episode), promise-then-betray families 0.633 → 0.683 collision-free over 60 development episodes, faster post-betrayal response | 0.25 s |
| Learned lead anchors | Exploration-only tight-budget agreement with the large-budget reference (335 development snapshots): +1.5 pp with the original order, +2.7 pp with the network's top two after the lane anchor, +4.5 pp with its top three (+5.1 pp with four, but one more main-family failure); main families unchanged with three. A plain catalogue program can match the reference in 75.8 % of these snapshots, which bounds any 4-future arm | Lane anchor, then the network's top three programs |

Negative findings are kept as well: selecting with the GRU prior instead of the proposal prior, more alternate
participants in the world model and faster periodic replanning (0.1–0.15 s) all reduced promise-then-betray
collision-free rates on development seeds; GRU-only proposals looked better on the first eight seeds (0.79) but
not on the next twelve (0.50).

### Integrity rules

- Hypothetical vehicles exist only inside rollouts; they are never World actors and are drawn in a separate
  overlay that sensor camera passes never render.
- The presentation draws only candidates present in a validated trace; it never creates futures or chooses a winner.
- Oracle (ground-truth) snapshots are refused by deployable planning and appear only in the labelled oracle block.

## 4. Verification

| Command | What it shows |
| --- | --- |
| `node --test tests/parallel-futures*.test.js` | Plant sequences, kit, engines, director, view and caption tests. |
| `node tools/pf-search-shootout.mjs --engines cem,voi,tree,fixed,existing --split dev --seeds 6` | Development shootout used to pick the default engine. |
| `node tools/run-parallel-futures-benchmark.mjs` | Closed-loop benchmark and audits on evaluation seeds. |
| `node tools/train-parallel-futures.mjs --verify` | Reproduces the Futures Prior Network report and checkpoint hash. |
| `node tools/verify-parallel-futures-negative-controls.mjs` | Injected faults the audits must detect. |
| `node tools/verify-parallel-futures-live-browser.mjs` | Live Metro City demonstration with real keyboard input. |
| `node tools/verify-pf-preservation.mjs` | Existing emergency systems unchanged. |
| `node tools/verify-emergency-regressions.mjs` | Bundle parity, preserved checkpoints and the focused emergency suites. |
| `node tools/verify-pf-test-regressions.mjs` | Full Node suite compared with the frozen pre-change baseline. |
| `PF_BENCH_QUICK=1 node tools/run-parallel-futures-benchmark.mjs` | Development profile of the benchmark (development seeds only). |

Results of the final runs are recorded in section 5.

## 5. Results

Final sealed runs on the current source (prove-it task `.runtime-proof/parallel-futures-v2-2614c2a5`, all on
18 December 2026). The benchmark uses evaluation seeds 72001–72999, held-out seeds 90001–90002 and the unseen
promise-then-betray seeds 75001–75024; nothing below was tuned on them.

**Overall status: PARTIAL.** The feature is implemented, runs in the live City and passes its live, unit,
negative-control, RL-reproduction, preservation and regression checks. Seven of the benchmark's sealed thresholds are
missed (marked ✗); the measured values are reported as they are, without relaxing any threshold. Run directories
are local evidence under `.runtime-proof/parallel-futures-v2-2614c2a5/` (not committed).

| Check | Run | Result |
| --- | --- | --- |
| `pf-unit-tests` | `runs/pf-unit-tests/20261218T214442-92213395bf` | Passed |
| `pf-live-browser` (manual keyboard drive in the Metro City) | `runs/pf-live-browser/20261218T215410-15b41684fd` | `PF_LIVE_BROWSER_VERIFIED`, 0 console errors, 17 injected presentation faults detected |
| `pf-negative-controls` (8 injected faults) | `runs/pf-negative-controls/20261218T214647-5db64f0dd3` | All 8 detected, all clean controls pass |
| `pf-rl-verify` | `runs/pf-rl-verify/20261218T214455-9f2080d4a5` | Exact reproduction of the shipped network report |
| `emergency-preservation` | `runs/emergency-preservation/20261218T214713-aaee7b5d7b` | Existing systems identical, 0 diffs |
| `emergency-regressions` | `runs/emergency-regressions/20261218T214903-96a6820ccc` | Bundle parity, checkpoints preserved |
| `python-standalone` | `runs/python-standalone/20261218T214703-26cdec1de6` | 54 tests OK |
| `test-suite-regressions` (full Node suite) | `runs/test-suite-regressions/20261218T220239-745465e091` | 1,096 tests, no new persistent failure (5 pre-existing persistent failures from the frozen baseline) |
| `pf-benchmark` | `runs/pf-benchmark/20261218T215014-b19a3dfb74` | Failed 7 thresholds (below) |

### Closed-loop safety (84 main episodes per system: 14 families × 6 evaluation seeds)

| System | Solvable collision-free | Secondary-collision rate | Mean futures |
| --- | --- | --- | --- |
| Parallel Futures (adaptive, learned) | 0.895 | 0.179 | 11.2 |
| Parallel Futures without learning | 0.868 | 0.202 | 13.6 |
| Fixed 15 futures (same kit) | 0.895 | 0.179 | 15.0 |
| Fixed 11 futures (matched mean compute) | 0.895 | 0.179 | 11.0 |
| Existing selected model | 0.908 | 0.155 | 19.8 |
| Reactive steer + brake | 0.237 | 0.405 | — |
| Reactive AEB | 0.026 | 0.655 | — |
| No intervention | 0.000 | 0.762 | — |

- Margin over the best reactive baseline +65.8 pp ✓; adaptive versus matched fixed compute ±0 pp ✓; versus the
  existing model −1.3 pp collision-free ✓ but **+2.4 pp secondary collisions ✗** (gate ≤ +2 pp; two episodes, both
  PF-only). On development seeds 71001–71006 (84 episodes each) the ordering is reversed: Parallel Futures 1.000
  solvable collision-free and 0.083 secondary rate versus 0.961 and 0.095 for the existing model, so the evaluation
  gap is within sampling noise but it is still a failed gate.
- Held-out seeds (28 episodes): Parallel Futures 0.923, existing model 0.962, fixed 15 0.923.
- AI Survive police siege (6 scenarios, the same scripted manual inputs with and without protection): 29 ego
  collisions versus 53 for the unprotected human ✓. Protection is an opt-in World setting
  (`world.config.emergencyPursuitProtection` with `emergencyPassiveSystemId: "parallel-futures-v1"`) used by the
  benchmark; the normal Chase UI does not enable it, and in these episodes the emergency FSM held authority for
  almost the whole run, so this is AI-assisted driving, not a human keeping control.
- **Certified box-ins (12): one guarantee claim ✗** (gate 0). In 11 of 12 episodes every plan selected the
  minimum-risk fallback (rate 0.917, gate ≥ 0.9 ✓). In seed 72101 every plan up to the certified first impact
  (tick 11) selected minimum risk, but the plan right after the impact predicted an escape and was committed, and an
  actual contact followed inside its execution interval (predicted clear, actual collision). A scoping amendment
  that would have excluded post-impact plans was reverted after independent review; post-impact plans are still
  reported separately (586 plans, 1 safe verdict).
- **Promise-then-betray (24 unseen episodes): 0.750 collision-free ✗** (gate 0.85; the existing model also scores
  0.750 here: 0.875 / 0.750 / 0.625 by family for PF versus 1.000 / 0.750 / 0.500).
  **Replan responsiveness 0.737 ✗** against the observation clock (14 of 19 invalidated episodes; gate 0.9);
  0.895 against the betrayal-onset clock.

### Adaptivity, latency and integrity

- Futures per decision by complexity level: simple 2.5 (median 2), moderate 8.2 (5), complex 14.5 (14), extreme
  13.2 (12); 27 distinct counts; branching in 14.9 % of complex decisions; 1,333 pruned candidates; 0 budget
  violations ✓.
- **Pooled Spearman(complexity, futures) 0.333 ✗** (gate 0.35). Per block: main 0.55, held-out 0.37, betrayal 0.41,
  decision audit 0.68, certified box-in −0.06, police siege −0.30. Crowded siege scenes are the most complex but
  every rollout simulates 10–17 participants, so the 16.67 ms deadline affords fewer futures there.
- Every evaluated candidate was a multi-segment program of ≥ 2 s; 0 re-ranking mismatches; 0 first-command
  mismatches between the selected program and its execution; 30,619 traces validated with 0 schema errors.
- Leakage probes: scenario-id mutation and hidden-actor injection leave decisions identical; 0 `world.actors`
  reads during planning. The oracle-clone block is labelled ORACLE and kept separate. The read counter is the primary
  evidence: it covers the planner call at any distance. The hidden actor is placed 250 m away, outside the 48 m
  range sensor, because the simulated sensors legitimately sample the same actor list; a nearer actor would be
  sensed and change decisions for a legal reason. The probes do not mutate scripted future behaviour.
- Fixed-count comparison arms use the separate `fixed` engine (top catalogue programs in prior order, no sampling)
  and are allowed exactly n evaluations even when that exceeds 16.67 ms of modelled time (fixed 15 reaches about
  17.2 ms); their traces report `deadlineMet` against that allowance, not against the decision deadline.
- Fairness: identical decision hashes with presentation on and off; in the browser, identical per-tick World hashes
  over 369 ticks with presentation on and off, including frozen intervals.
- **Measured planning latency p95 22.7 ms ✗** (gate 16.67 ms; 180 sequential decisions after the benchmark workers
  exit) with 0 modelled deadline misses. The measurement depends on machine load: three sealed runs of the same
  planner code measured 18.3 ms, 14.8 ms and 22.7 ms (run of record). During the last run an unrelated local LLM
  server used about 46 % of the CPU. The modelled cost is deterministic (so presentation can never change decisions)
  and therefore cannot guarantee wall time. A development-seed profile on the loaded machine found per-rollout
  actual/modelled time of 0.73 at the median and 1.41 at the 95th percentile. Rollouts in scenes with many static
  obstacles (the Al-Warraq barriers) cost 2–5× the model, because the cost model counts participants and occlusion
  zones but not statics, while a critic value call costs about 0.19 ms instead of the modelled 0.75 ms. Adding a
  static-obstacle term and calibrating the model at a conservative quantile are known follow-ups.

### Reinforcement learning contribution

| Measure (432 same-snapshot decisions; 76 solvable closed-loop episodes) | Learned | Without learning | Gate |
| --- | --- | --- | --- |
| Evaluations until a reference-quality program is first reached (exploration-only arm) | 2.05 | 2.42 | ≥ 15 % fewer ✓ (15.4 %), but full-budget agreement must not drop ✗ (0.850 vs 0.873) |
| Tight-budget (4 futures) agreement with the 60-future reference (exploration-only arm) | 0.743 | 0.708 | +5 pp ✗ (+3.5 pp) |
| Tight-budget closed-loop solvable collision-free (deployed) | 0.895 | 0.868 | +3 pp ✗ (+2.6 pp, one episode short) |
| Full-budget closed-loop solvable collision-free (deployed) | 0.895 | 0.868 | ≥ −1 pp ✓ (+2.6 pp) |

Agreement counts only a selection in the same or a better safety tier than the reference's, and a learned arm
without recorded learned-prior claims is invalid evidence (both checks were added after review; they make the
audit stricter). The learned guidance reaches reference-quality programs with fewer evaluations and helps at tight
budgets, but every one of the three alternative contribution criteria is missed, so `rlContribution` fails. Not
every learned effect is positive: at the full budget the learned arms agree less often with the unassisted
60-future reference (0.850 exploration-only and 0.780 deployed versus 0.873 without learning), because the learned
prior and the critic steer the search and the selection towards programs that the risk-only reference ranks lower.
The Futures Prior Network's own validation report (training-validation seeds 74501–74515) shows a larger effect in
isolation: prior-order agreement 0.764 versus 0.643 for a uniform prior with 51 % fewer futures to reach the
reference, and tight closed-loop collision-free 0.948 versus 0.902.

### Live demonstration

The sealed live run (`runs/pf-live-browser/20261218T215410-15b41684fd`, 505 s, 0 console errors) drives the player's
car with real keyboard events in the Metro City (2.4 s of human control at authority 0, holding W) into an
*Uncertain Erratic Weaver* emergency. The City slows, then freezes (constant tick, static actors, moving camera).
20 futures were explored and 12 are drawn as ghosts emerging from the car, with a maximum ghost-to-trace position
error of 0 m. 6 are rejected and 1 stays
uncertain, and the selected one (F18, the 18th evaluated) is revealed after the verdicts. The others dissolve, the
chosen one reintegrates, time resumes, and the controller executes the selected program: 33 commands with
authority > 0 and 0.018 m mean tracking error. 4 replans follow the restore, and the emergency shows a single long
cinematic. In the fairness comparison, per-tick World hashes were identical over 369 ticks with presentation on and
off, including the frozen intervals. Compact mode advanced 848 ticks during 809 overlay frames without freezing. The
presentation layers never reached the front-camera preview frame (worst same-tick mean difference 0.019 versus
35.3 for the positive control; this compares the HUD camera-preview render target, with the YOLOX detector off).
The City kept its 409 actors (128 vehicles, 280 pedestrians), and all six original AI Survive scenarios remained
available. Screenshots and a WebM video are in the run directory.

Additional coordinator check after review (real browser, not part of the sealed run): Space pressed during the
slow-motion lead brakes instead of skipping, Space while frozen skips, and Enter skips in the lead. Three consecutive
launches each received their own emergency id and long cinematic.

### Known limitations of the presentation evidence

- The live verifier checks ghost positions, verdicts, the late reveal, dissolve, reintegration, freeze, fairness and
  execution. It does not assert predicted-reaction ghosts, collision flares, trails, the temporal-distortion grade or
  frozen particles; those rest on the offline director and view tests and on screenshot inspection.
- Sensor cleanliness is measured on the HUD camera-preview render target with the YOLOX detector off, not on the
  detector's own input frame.
- The verifier's `compactMode.compactEchoes` and `shortCinematics` fields are page-lifetime counters that include
  the fairness run.
- In the last ≈0.5 s of the verdict beat the eventual winner can be the only ghost still without a verdict colour,
  so an attentive viewer can anticipate the selection slightly before it is revealed.
- At the default orbit distance the ghosts are small, and accepted versus uncertain colours are subtle; the existing
  AI-path overlays share the screen with the futures' trails.
- The Parallel Futures HUD card is English-only (the rest of the game HUD is bilingual), and on compact cards a long
  statistics line can still be cut off with an ellipsis.
- The WebM video was decoded by the verifier (frame luminance samples) but not inspected frame by frame by the
  reviewers.
- The demo's manual drive is a single held W from tick 24, pressed while the game is paused at that exact tick
  so that the probe and the demonstration replay identically.
