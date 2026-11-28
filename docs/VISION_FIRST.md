# Vision-first Egyptian-street prototype

The active application remains the local Three.js game. No external simulator,
new model download, model-client delegation or training job is required.

## What makes a visual brake

The prediction path accepts real front-camera JPEG pixels, camera calibration,
frame identity/time and the vehicle's own odometry. It does **not** accept other
actors, simulator coordinates for people, future paths, scenario names or
scripted crossing flags.

The installed detector produces image boxes. A lightweight temporal tracker
projects observed footpoints onto the flat road, estimates motion and uncertainty,
and tests whether an incoming lateral trajectory conflicts with the car's lane
and arrival time. A confident fresh visual conflict can reduce requested speed
to zero. The ordinary independent safety controller can still brake separately.
Its intervention is never counted as a visual prediction.

A genuinely qualified hazard starts a bounded stopping episode. Slowing the
car changes its arrival time; that alone must not cancel the original brake
before the physical stop completes. Fresh associated observations support the
stop, and release requires positive observed clearance. Original qualification,
current confidence, actual braking progress and finite expiry remain distinct.
Stale or lost evidence is explicitly unavailable, not a confirmed visual stop
or a clear-road result.

This predicts a continuation of **visible motion**, not a person's private
intention before any evidence exists. A person waiting at a curb is not proof
that they will cross. The test matrix therefore includes similar noncrossing
scenes and missing/stale-camera controls, not only convenient positive examples.

Ground truth is used only after a run to compare the forecast with later actual
movement and proximity-trigger timing. It is not fed back into the detector or
prediction decision. Saved visual observations are replay data, not a new live
inference.

The opt-in [Egyptian district](EGYPT_DISTRICT.md) composes graded visual
speed requests with a **separate static-map blind-corner prior**. The map
channel receives fixed geometry and ego pose only, never hidden population or
crossing intent. It is labelled as map caution, not camera perception. Applied
source attribution follows the independent safety guard, so a stricter
geometric intervention cannot be credited to the neural forecast.

## Existing models: selection and limits

The local capability probe actually executed both existing CPU adapters on
retained rendered pixels:

| Existing candidate | Observed retained-pixel latency | Decision |
| --- | --- | --- |
| YOLOX-Tiny, 416 input, CPU, two threads | Front inset median 38.5 ms, p95 43.7 ms | Lightweight current candidate |
| YOLOv8s-640, existing multi-view adapter | Roughly 300-416 ms median across tested views | Not selected for this low-latency path |

These are installed **pipeline** measurements, not equal-FLOP model benchmarks,
current live-camera guarantees or recall/precision certification. The first
actual full-frame live attempt detected the approaching person too late and
**failed** predictive-braking acceptance. A measured refinement now evaluates
the whole image plus one fixed central half-width/half-height road view, maps
real findings back to the original pixels and applies ordinary duplicate NMS.
The same weights and score threshold are retained; no scene label, actor data,
clothing marker or invented confidence enters the detector.

On clean retained current camera JPEGs this added a real 0.638 person finding
at three seconds that the full-frame-only view missed; the one/two-second
images were still missed. Its measured median/p95 processing was 84.3/99.8 ms,
versus 42.1/45.3 ms for the single view. These are development measurements, not
a substitute for the complete current public positive/noncrossing matrix.
YOLOX still misses some traffic/small people. A missed or stale result is not
a guaranteed clear road.

The selected file is checked in at `.cache/models/cv/yolox_tiny.onnx`, SHA-256
`427cc366d34e27ff7a03e2899b5e3671425c262ea2291f88bb942bc1cc70b0f7`.
The existing `.venv-perception` provides OpenCV, NumPy and ONNX Runtime. The
ordinary Python HTTP server stays standard-library-safe; the explicitly started
perception worker uses that existing interpreter and owns its process lifecycle.
No replacement weights or packages are fetched automatically.

The saved tabular Q policy and GRU safety export take range/state features,
not raw camera pixels. Existing Trajectron++ **does run** on CPU: three explicitly
synthetic one/two-object API calls measured 175 ms cold, then 33/25 ms warm,
after roughly seven seconds of adapter loading. It returns 25 unranked
alternatives per object, with no calibrated mode probabilities. Those calls
used four seconds of metric history; they do not prove accuracy on short,
noisy, pixel-derived tracks or that a crossing alternative will actually occur.
Metric input alone is not a reason to reject a learned forecaster, but neither
runtime compatibility nor selecting a convenient mode establishes a safe stop.

The installed Trajectron++ adapter was also tried offline on retained
camera-track histories from the newer City experiment. Of two mirrored
crossings, only one had its required half-second history available by the
camera brake. It produced 25 unranked paths for that track; in the sampled
parallel and stationary controls none entered the driving corridor. This
small result does not establish a reliable brake threshold or universal
superiority of either forecaster. The live controller uses the shorter
history when supported, with explicit uncertainty and stopping-room checks.

## Held-out Metro measurement (audit #38)

The retained City and Vision lab examples above are development evidence;
only a score from the frozen capture below is held-out evidence.
An installed CPU worker can still be checked without a browser:

```powershell
node .\tools\verify-metro-audit-models.mjs probe-retained
node .\tools\verify-metro-audit-models.mjs identity
```

The probe runs the actual pinned worker five times on the **same historical
640×360 rendered JPEG** and reports worker latency and box counts. It is not
camera-to-controller latency, class accuracy, or a fresh driving run. The
worker receives only image bytes, calibration, frame identity/time and ego
odometry. Offline truth must not be sent to it or to the controller.

For a real score, have a custodian freeze the case manifest and externally
record its SHA-256 before capture. Freeze the map/vehicle/camera and detector
preprocessing with `identity` (which includes current source, bundle and asset
hashes). Use withheld seeds and specify the scenario, target motion, duration,
and planned sample ticks before either arm drives. Capture paired
`camera-first` and `sensors-only` runs with identical initial conditions and
stimulus, and keep the independent guard enabled in both. The matrix requires:

- Left-to-right and right-to-left lane entries in the current public
  `king-long-microbus` City, including flat, sloped and occluded sites.
- A lighter-density Metro v5 control, plus parallel, stationary and empty
  controls that do not enter the ego lane. Positives must actually enter the
  lane in **both** arms; spawning people ahead is not lane-entry evidence.
- Missing and stale streams with actual crossing stimuli and separate
  unavailable holds. Do not treat either hold as a visual prediction.

Export the `metro-vision-frozen-v1` manifest with `origin: "live-rendered-metro"`,
the identity JSON and cases keyed by unique `id` and `seed`. Each case records
`kind`, `population` (`public` or `lighter-control`), `tags`, `stimulusSha256`,
`durationTicks` and ordered `sampleTicks`. Export `metro-vision-pairs-v1` with
the same origin and identity, `manifestSha256`, and matching cases with both
arms. Each arm records its measured opening hash, frozen stimulus hash,
population, target ID (null when empty) and tick-by-tick physical trace. Trace
samples preserve `targetInLane`, `bumperClearanceM`, simulation `tick`, monotonic
wall time (`atMs`), actual `speedMps`, `appliedBrake`, `guardWouldBrake`, and
the applied source (`camera`, `guard`, `route`, `unavailable-hold`, or `none`).
For camera attribution include the exact stream/frame and `boxIndex`. Clearance
is the measured bumper-to-target gap, not the forecast's distance estimate.

Keep the camera arm's unannotated JPEG bytes, hash, stream/frame ID, capture
tick and monotonic capture time (`capturedMs`). Attach independently reviewed
visible truth boxes (`person`/`vehicle`, plus the scoring target's `actorId`) and
`selected`/`comparison` results with exact frame identity and `publishedMs`.
An undelivered result is null, not an omitted frame. The comparison is
the same installed YOLOX weights evaluated full-frame-only on **those same
pixels**, not a comparison of detections from diverged driving paths.
Archive raw capture/actuation streams and independently review the computed
opening/stimulus hashes, actual lane occupancy and evidence origin before
providing the two expected digests:

```powershell
node .\tools\run-metro-vision-holdout.mjs offline-check
node .\tools\run-metro-vision-holdout.mjs freeze --design $design --designSha $designSha --output $seal
node .\tools\run-metro-vision-holdout.mjs capture --gpuSlot $localWindow --design $design --designSha $designSha --manifest $manifest --manifestSha $manifestSha --output $capture
node .\tools\verify-metro-audit-models.mjs score --manifest .\frozen-manifest.json --manifestSha $manifestSha --recording .\paired-capture.json --recordingSha $recordingSha
```

Use fresh output directories for each execution. `$localWindow` names the
approved, exclusive local Chromium capture window. The runner compares the
frozen source and scenario bytes before it launches the browser, retains
both physical traces, and does not score or promote any model. The two
detector modes use the same pinned CPU weights and the same exact JPEG; ground
truth comes from a separate evaluation render and never enters prediction.

The scorer uses one-to-one same-class IoU ≥ 0.5 matches and reports recall,
precision and false positives per frame, plus capture-to-publication p95 and
undelivered/stale counts for each detector path. Negative and missed cases remain
visible. Target-specific metrics require a visible mask of at least 16 pixels
and at least 25% of the in-frame target-only silhouette; other visibility
states are reported separately. Lead requires a fresh same-target person box and an applied brake
followed by actual slowing. It is measured against actual lane entry and the
matched sensors-only guard brake, with actual minimum clearance reported per
arm. Vehicle-camera caution and guard-mediated braking are reported separately.
In the stale control, fresh prefix braking does not count as pedestrian lead;
after the cutoff an independently observed maintained stop can demonstrate
the unavailable hold without inventing sustained brake input. A missing timestamp gives
no lead, not zero lead. Synthetic fixtures exercise only the measurements and
never satisfy this gate. Digests bind bytes; the external capture review, not
an origin string by itself, establishes that those bytes came from the live City.

## Early slowing in City

The public City autopilot starts the installed detector when the driver
chooses a destination. It computes a crossing interval from lateral
motion observed in consecutive frames and compares it with the car's
projected arrival. Supported but not yet definitive overlap may cause a
graded speed reduction. A stricter, confirmed overlap can request a full
stop. Mere presence beside the road does not qualify as crossing.

The proximity units stay unchanged. A virtual ray by itself does not
grant camera credit: the mirrored City check matches the same captured
image, detector box and track to an actual physical speed reduction while
the person is still outside the corridor. It separately records first
same-person ray hit, actual lane entry and bumper clearance at the stop.
Sensor-only runs have the same roads, people, motion and collision checks.

Camera readback can use a bounded asynchronous WebGL2 buffer without changing
640×360 input or exact image association. JPEG is encoded after the readback
fence, and one newest result is admitted with a 750 ms freshness bound.
Missing or stale evidence in camera-first mode holds speed; it is not shown
as a prediction. Older City replay versions retain their original population
and policy behavior.

## Public experiment

The **Camera** workspace also operates directly in the city. It separates the
actual front-camera image from neural interpretation and pairs raw/annotated
panes using the exact stream/frame identity. Preview can run without inference;
starting/stopping the installed detector is explicit. Observed history and
fitted future estimates have distinct visual treatments. A detector score is
not calibrated crossing probability, and this feature does not perform OCR.

The two images, overlays and frame-bound labels commit together only after JPEG
decoding. A still-fresh completed pair can remain visible while the next frame
decodes, but new arrivals never renew that old pair's own 750 ms freshness.
Stop, stream change, stale/error or mismatched evidence invalidates it. Neural
results and the fixed-step controller can arrive at different times: the screen
uses the actual cached result matching the published motion snapshot, never
attaches the preceding frame's forecast to a newer image, and can show valid
detector-only evidence until matching motion exists.

The separate **People** inspector exposes simulation body/motion reference
values and bounded public motion controls. They are never supplied to camera
recognition or the predictor. Following a person changes the main display
camera, not the selected vehicle's mounted front inference camera.

The main City's **Car's view** keeps two sources visible together. The
ego-centered 360-degree map displays current virtual first returns,
including sensor-visible people and traffic. The front JPEG is annotated
only when paired with its matching pixel result. Nearby steady tracks
can appear as short non-colliding ghosts in the street: amber for a
range-based estimate and mint for fitted camera motion. The renderer
hides the ghost layer for camera capture. It never reads private actor
poses to place a forecast character. In an explicit development PPO test
a fresh, confirmed camera-person forecast may add braking, never override
the independent range guard. Turning the detector off removes camera
predictions without disabling range sensing.

The [matched live Chase comparison](../.runtime-proof/pako-hybrid-causality-20261121/runs/hybrid/20261121T133314-e844c623a1/chase-hybrid.json)
used the same frozen policy and starting poses for both crossing arms.
The camera made it brake 12 ticks (0.20 s) before the range-only run,
while the independent range guard still accepted the policy's throttle
request. The predictor's existing bounded stop episode can keep braking
after the SUV slows; it needs a fresh person track from the same stream.
The range panel displays the scan sampled by the current pursuit rather
than reusing an earlier sample from a different display cadence. This
comparison does not demonstrate collision-free pursuit: both crossings
included patrol contact and the late parallel control still hit the walker.

Open **Vision lab**, choose a case and the vision-first or reactive/sensors-only
mode, then run it. The physical scene is recreated without replacing the saved
city. Both modes retain independent collision safety. Run/reset/return controls
and model/frame-age/track/forecast/brake-reason feedback make availability and
the decision path explicit.

The finite cases include crossings from both sides, a parallel walker, a
stationary curb person and an empty scene. The important comparison is the
**actual applied brake time and completed physical stop** versus later actual
lane entry, the independent reactive intervention and proximity-trigger time.
A short brake pulse, a later reactive stop or stopping at the terminal goal
cannot pass as an anticipatory stop. Neither mode disables safety or invents a
counterfactual crash. An unavailable camera cannot earn a vision-first success.
Reading the ready scene until its first observation expires is allowed: Run
requests a new camera epoch and waits for a fresh matching result before motion.

The five front, three rear and two side proximity units remain auxiliary
virtual geometry measurements. Rear-camera selection changes the user-visible
rendered feed but never swaps the dedicated front RGB inference input.

## Appearance and car scope

Grand Metro v5 boots with the procedural King Long microbus and retains the
locally authored Jetour-inspired SUV as a selectable alternative. The public
`cairo-dense-v1` profile starts with 128 vehicles and 280 pedestrians; earlier
Grand Metro v5 captures at 68/190 are not that default profile. See the
[runtime model and asset ledger](threejs/MODELS.md) for visual provenance.
Egyptian street appearance is locally authored from registered building sites:
plaster/brick facades, Arabic shopfronts and supported balconies/roof details.
Visual decoration must not alter navigation or introduce invisible lane blockers.

## Verification

```powershell
npm run build:dashboard
npm test
python -S -m unittest discover -s tests -p 'test_threejs_*.py' -v
node tools/evaluate-core.mjs
python scripts\verify_vision_egypt.py --browser
python scripts\verify_vision_egypt.py --models
python scripts\verify_vision_egypt.py --browser --negative-control
# Current camera/people phase, including actual public replay and pixel pairing:
python scripts\verify_camera_people.py --browser
python scripts\verify_camera_people.py --negative-control
```

The older model check uses a camera sample retained by its public journey; it
does not replace the independently frozen Metro measurement above. The negative
control intentionally returns exit code 3 after detecting
the injected visual-input failure. Private raw frames, traces, failed attempts
and independent reviews remain under `.runtime-proof/`; they are not model
weights or assets to publish.

Acceptance covers declared local cases, source, settings and measured timing,
not universal intent prediction, real-world crashworthiness, hardware sensor
calibration or public-road autonomous-driving safety. The installed HarrTest
native-rollout reader is Codex-specific; its inability to authenticate this
Copilot SDK host is reported separately from actual native worker execution and
the explicit product-evidence gate.
