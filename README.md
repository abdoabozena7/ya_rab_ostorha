# YA RAB OSTORHA: standalone Three.js driving game

**This is the active project on `main`. No CARLA, GTA, BeamNG or other external
simulator is required or started.** The city, vehicle motion, traffic,
pedestrians, road graph and driving controls run in the browser with Three.js.
Continue this version rather than the historical native integrations below.

![5-star tactical RL pursuit at 138 km/h with twin Nitro exhaust flames, Pearl-Silver Clearcoat SUV, and subtle outer-rim police strobe](./docs/screenshots/02-chase-5star-nitro-boost.png)

### Live Gameplay & Surface Showcase (Grand Metro City v5)

| Bright Cairo Avenue Cruising (`45+ km/h`) & Pearl-Silver SUV | 5-Star Chase & Nitro Boost (`138+ km/h`) |
| --- | --- |
| ![Bright Cairo avenue cruising at 45+ km/h with warm streetlamps, Pearl-Silver Clearcoat SUV, 190 pedestrians and 68 vehicles](./docs/screenshots/01-bright-city-avenue-suv.png) | ![5-star Chase Nitro Boost at 139 km/h outrunning police interceptor with twin afterburner flames](./docs/screenshots/02-chase-5star-nitro-boost.png) |
| **`+20 Pedestrians Ahead` & 3D Forecast Ghosts (`PED SAFE`)** | **Cockpit, Body Cutaway & Mounted Virtual Sensor Inspection** |
| ![Live +20 Pedestrians Ahead crowd spawn with 3D golden prediction ghosts and PED SAFE Nitro hold](./docs/screenshots/03-crowd-20-ahead-forecast-ghosts.png) | ![Cutaway SUV inspection showing left-hand cabin cockpit, steering wheel, digital cluster, running gear and mounted virtual sensor rays](./docs/screenshots/04-cockpit-cutaway-sensor-inspection.png) |
| **Standing Water Puddle Hydroplaning & Fresnel Splash** | **Sandy Street Drift, Carved Ruts & Desert Silt Billows** |
| ![Standing rainwater puddle hydroplaning with Fresnel sky reflection, wake ripples, rooster-tail spray and wet tire tracks](./docs/screenshots/05-water-puddle-hydro-splash.png) | ![Low-angle sandy Cairo street drift with carved 4-wheel sand ruts, ballistic grit and billowing desert silt clouds](./docs/screenshots/06-sandy-street-dust-and-ruts.png) |
| **Historic Cobblestone Market & Cairo Storefronts (`العمارات والمحلات`)** | **Original Ramses Flyover (`cairo-surfaces-v1` gallery)** |
| ![Historic Cairo cobblestone boulevard flanked by Egyptian apartment balconies, split-AC units and ground-floor Arabic shopfronts](./docs/screenshots/07-cobblestone-historic-market.png) | ![Open-plaza profile vista of the elevated 2.9 m Ramses Flyover showing vertical stone retaining wall embankment, sloped carriageway and climbing SUV](./docs/screenshots/08-elevated-flyover-slope-vista.png) |
| **Elevated Chasing Camera Over Diagonal Boulevards** | **Real 17-Part Physical Crash, Detached Parts, Sparks & Smoke** |
| ![Elevated Chasing camera over diagonal Talaat Harb boulevard with multi-unit tactical police pack pursuit](./docs/screenshots/09-chasing-camera-diagonal-pack.png) | ![Unobstructed front-quarter close-up of real 17-part physical crash showing detached hood, exposed engine bay, sparks, debris and rising volumetric smoke](./docs/screenshots/10-real-part-crash-sparks-smoke.png) |

## Run the game

Requires Python **3.10+** on PATH and a WebGL-capable browser. The checked-in
browser bundles and runtime models work without Python packages, AI weights or
a simulator installation:

```powershell
.\Start-YA-RAB-OSTORHA.ps1
# Or double-click Start-YA-RAB-OSTORHA.cmd.
# Terminal-only alternative:
python -m backend.threejs.server
```

Open <http://127.0.0.1:8000/>. `Run-Project.ps1` and `npm start` use the same
standalone server. `-Check` checks local files without starting a server;
`-NoBrowser -Port 8766` selects an isolated terminal-only instance. A busy port
fails visibly; the launcher never reuses or stops somebody else's server.

| Control | Action |
| --- | --- |
| WASD / arrow keys | Manual driving and steering |
| Space | Brake and take manual control |
| I / Manual drive button | Toggle autonomous driving |
| P / Destination | Choose an Arabic destination from the place buttons |
| C | Cycle behind car / in-cabin driver / elevated chasing camera |
| Menu → AI Studio → Car | Choose the player vehicle, inspect its running gear, cabin and mounted virtual sensors |
| Menu → AI Studio → Camera | Inspect the actual vehicle-front pixels, exact-frame recognition and observed-motion forecast |
| Menu → AI Studio → People | Inspect real human bodies and explicit world-reference walk/jog/stop controls |
| Menu → Drive → Self Driving / Chase | Drive autonomously with a cursor-trimmed 3D route ribbon, dynamic ego avoidance arc, and forward-ranked 3-horizon pedestrian forecast silhouettes (automatically falling back to virtual sensors when the optional local CV worker is absent), or pick a pursuit difficulty (`Level 1` to `5 · Max`) and watch the preloaded RL PPO driver evade visible police across roads and clear curbs (press `I` to toggle between manual takeover and RL PPO) |
| Chase → Crazy Mode | Nearby traffic and tuk-tuks actively pursue the car with velocity-lead interception, including parked vehicles that physically pull out when clear. Pursuers can make contact with the player car and still yield to pedestrians. Choose `RL AI` or `Manual`. |
| Chase → AI Survive | Opens with a 2.65 s 360° 3-Act Cinematic Establishing Camera Orbit (`Aerial Siege Scan → Hero Orbit → Elevated Chasing Cam`, skippable with `Space` / `Skip intro`) while physics holds and the new episode's elapsed time stays at `0`, revealing **19–20 smartly arranged 3-layer police/SWAT siege vehicles** (`<= 8.1 m` inner box + staggered middle & outer gates), **plus** the **Autonomous Emergency Decision Intelligence (`emergency-intelligence-v1`)** scenarios led by **`Al-Warraq — Prevent the Chain Reaction (A/B/C)`** and 13 multi-vehicle highway emergency families (with zero runtime oracle leakage, 8-state human-AI handover FSM, live `#emergencyHudBar`, sensor-clean 3D recovery ribbons, frame-by-frame Decision Lab trace scrubber, and 1-click same-seed baseline replay; see [`docs/EMERGENCY_DECISION_INTELLIGENCE.md`](./docs/EMERGENCY_DECISION_INTELLIGENCE.md)). Pick **Auto Mix**, any of the 6 hard survival scenarios, or any Al-Warraq / emergency scenario; repeated runs advance to fresh seeds on the same live City without rewinding its clock or earlier commands. |
| Menu → AI Studio → Lab → Preview AI Survive | Preview any of the 6 hard survival scenarios in the **AI Survive · Multi-Seed Crisis Arena** (**Settings → Test scenarios**) without changing the live City, with **Physics speed** (`1×` / `0.5×` / `0.25×`), **Step +1 Tick**, **Replay Same Seed**, **Next seed**, `window.sim.scenarioControl`, and **AI Survive** PPO training/evaluation under **Train & test in Metro**. |
| Emergency strip → Options → System / Futures | Emergency scenarios default to **Parallel Futures** (`parallel-futures-v1`): adaptive counterfactual search over complete multi-step recovery programs from one legal snapshot, guided by the GRU actor-critic and the Futures Prior Network. **Futures: Cinematic** freezes the City at the first major decision and replays the real planning trace (translucent ego futures that fail, stay uncertain or pass; the chosen one reintegrates and the controller executes it); **Compact** draws the same futures while time runs; **Off** hides them. `Enter` / **Skip** (or `Space` while the City is frozen) ends a cinematic; **Decision lab → Parallel Futures decisions → Replay** re-presents a recorded decision. See [`docs/PARALLEL_FUTURES.md`](./docs/PARALLEL_FUTURES.md). |
| Menu → Drive → Cairo Traffic | Launch Egyptian aggressive traffic & defensive avoidance inside the live Metro City (`Normal` / `Rush Hour` / `Cairo Max`) with heavy freight trucks (`8.2 × 2.45 × 3.35 m`, `14.5 t`), class-specific vehicle physics, ghorz weaving cut-ins, sudden unsignaled lane changes, live cut-in hazard trajectory ribbons, dynamic accidents ahead, and Defensive AI avoidance. Use `I` or WASD to take over, or select `Manual` to show the touch driving controls on touch-sized layouts. |
| Menu → AI Studio → Car's view | Inspect all-around virtual range returns and exact front-camera recognition alongside the live 3D pedestrian forecast silhouettes (retained across Pause and hidden from clean sensor passes) |
| Neural Net / U | Inspect the live neural network activation and synaptic-flux graph (`RL · PPO Network` 24-`tanh` hidden layer, `RL · Q-Policy` 14-action Q-table, and `CV · Vision Net` YOLOX-Tiny FPN + Kalman crossing pipeline) in real time without altering vehicle physics or camera inputs |
| Director View / M | Open the simultaneous 6-camera & multi-zoom investigation wall (`360° Free Orbit`, `Overhead Space Check`, `3.2× Clearance Zoom`, `Front Hood Wide`, `Side Passing Zoom`, and `Rear Tail Wide`), drag any viewport for a full 360° camera angle, adjust synchronized or per-camera optical zooms, inspect live pedestrian & vehicle surface-clearance telemetry (`safe-space-v1`), and reverse or scrub the rolling 60 s timeline at `-2×` to `+2×` speeds |
| Menu → Settings → Daylight / L | Toggle instantly between **Cairo Daylight Mode** (`cairo-golden-drive`) and **2 AM Rainy Night Mode** (`cairo-noir-rain-2am`), or press `L` (or pick `Cairo Daylight`, `Zamalek Morning`, `Mokattam Sunset`, or `Cairo 2 AM Rain` in the same menu section); interactive choices persist across reloads |
| Mouse drag / Scroll | Orbit the driving camera 360° around the vehicle and zoom in/out at any time (`Reset 360° cam` or `C`/`V` returns to follow camera) |
| Menu | Drive modes (Self Driving, Chase, Cairo Traffic), AI Studio (Car's view, Neural Net, Decision lab, Director View, Experiments, Car, Camera, People, Lab) and Settings (atmosphere, Switch car, Settings) |
| Speed scale (instrument cluster) / `[` `]` | Expand the physical vehicle speed multiplier (`0.75×`–`3×`, presets, All Cars / My Car scope); the large number is always the car's actual speed |
| Show camera / Behind car / Pause (top-right dock) | Pin the front-camera picture-in-picture (off by default; detector and sensors are unaffected), switch the follow camera, pause or resume |
| Menu → Settings → Graphics | Choose a quality preset or adjust Metro's display without restarting the current drive |
| Return to city | Resume the same City after a Lab or inspection visit |
| Pause / Resume | Pause and resume the browser world |

The interface has three presentation contexts derived from the game state. **Driving** shows only the
brand, location and destination, a mode chip, the camera/pause dock, the menu, the instrument cluster and the
minimap. **Cinematic** (Parallel Futures time freeze or the AI Survive intro) fades everything except the
safety status, instrument speed and the compact Parallel Futures indicator (phase, explored futures and
modelled planning latency from the recorded trace, revealed verdicts, Skip `Enter`, and the chosen sequence
labelled as a prediction; **Trace details** and **Inspect Trace** hold the internals). **AI Studio** opens when
any inspection panel is open and adds a section rail (Perception, Intelligence, Decision trace, Director, Lab).
Contexts only change presentation; simulation, controls, sensors and replay are unaffected.

Place buttons work without an NLP model. Typed/voice NLP and the explicitly
started local camera perception worker are not prerequisites for manual driving. The front
view is a rendered game camera, not real-world sensor footage. No model or
training process is started by the default server. Microphone input is not
needed. The game is an unfinished prototype, not a validated physical simulator
or a road-safety guarantee.

The high-tempo Chase driver (`hybrid-escape-planner-v2`) makes a PPO proposal every 10 Hz range scan, performs spatiotemporal environment recognition from legal ego sensors and road geometry (oriented vehicle footprints, arrival-time lateral corridor slices, early wall-to-wall sealed-barricade detection, 2-stage staggered chicane gates, closing TTCs, and fresh crossing forecasts when the optional local camera detector is ready), selects a tactical mode (`OPEN_SPRINT`, `GAP_THREAD`, `CHICANE_WEAVE`, `ENCIRCLEMENT_BREAKOUT`, `LOS_EVASIVE_TURN`, `PEDESTRIAN_SAFE_BYPASS`), searches kinodynamic trajectories (including 2-stage S-doublet chicanes, slip-gap timing, and early K-turn/J-turn breakouts), and applies the independent shield. Scenario seeds and unobserved actor positions never enter PPO or the planner.

To train a local candidate and compare it with the shipped PPO without changing
the default checkpoint, run
`node tools/train-ai-survive-ppo.mjs --output NEW_DIRECTORY`. The run saves its
checkpoint, training-seed demonstrations and separate validation results.
Select the **AI Survive** workload in the Lab and import `candidate.json`
with **Resume from checkpoint** to evaluate the frozen candidate there.
These comparisons are development evidence, not release admission.

### Diagnosing a driving decision

Use **Director View** to inspect the available space and rewind the observed
movement, then **Tools -> Settings -> Export replay** to retain the actual
commands. City events keep the existing World clock and earlier command history.
The cinematic intro freezes physics; it does not reset ambient actors' timers.
Recorded frozen-actuator ownership selects the same physics during playback,
even though a replay does not contain a live PPO object. Manual takeover retains
its separate coasting and reverse behavior.

An aged range return remains at its last observed world position, not at the old
ego-relative coordinates projected from the car's new pose. The optional
`PursuitScanner({ egoCompensated: true })` tracking candidate compensates ego
translation during association and rebases occluded history without renewing
its age. It is not enabled for the released checkpoint: changing its numeric
input distribution requires separate candidate evaluation.
An unresolved vehicle surface-motion fit is not classified as known stationary
traffic; the v2 planner still searches and independently shields its maneuver.
These corrections do not replace the PPO checkpoint or start training.
Crazy Mode's escape goal includes the observed attacking fleet as well as police.
When a safe retreat is selected, the hybrid search scores real movement and
turning setup toward that goal instead of always rewarding forward road progress.
The shield still decides whether each submitted movement is admissible.
Decision traces separate the tactical progress score, predicted free movement,
and movement actually accepted by the World.
An odometry-preserving shield sweep candidate exposed a prediction mismatch
while turning: resetting its buffers discards copied physical velocity/contact
slide. It reduced the dense-suite worst stall from 574 to 144 ticks, but raised
civilian contacts from 3 to 5. It was rejected, not promoted to the live driver;
the released guard still needs further calibrated recovery/safety evaluation.

The history check verifies every actor and pursuit metric using the game's
actual browser replay engine, at the same strict pose tolerance. It retains
Node-vs-browser discrepancies separately in `crossRuntimeMaxPoseErrorM` and the
bounded difference records; it does not claim cross-runtime bit identity.
Only the original ambient IDs are required across retries: earlier event patrols
may be released, but the live World and its City population must remain.
The dense Crazy Mode check is a stress acceptance target, not a verified human
teacher. A successful same-plant counterfactual is needed before using a failed
opening as evidence that retraining alone will solve it.

With the current browser assets built and the standalone server running, use
`node .\tools\verify-city-driving-history.mjs` for repeated City starts and actual
actor-pose replay parity, and `node .\tools\verify-city-driving-recovery.mjs --assert`
for the bounded 40-second dense Crazy Mode recovery check. The latter is offline
engine evidence, not a GUI run or a training result; failed runs retain their
decision samples and recordings under `.runtime-proof/`.

### Graphics settings

Open **Menu → Settings → Graphics** in Grand Metro City. Changes apply
immediately to the driving view and save in this browser. **Reset to Auto**
restores the recommended settings. The current drive, replay state and
front-camera RGB input to the driver do not change.

| Preset | What it changes |
| --- | --- |
| Auto | Fine materials and environment reflections, with lower render scale on detected integrated or software graphics |
| Performance | Lower render scale, standard materials and environment reflections |
| Balanced | Native render scale (within the device cap), fine materials and environment reflections |
| Ultra | Higher render scale, edge smoothing, fine materials and live puddle reflections on supported GPUs |

Change **Render scale**, **Surface detail**, **Water reflections**, **Color**,
**Exposure**, **Edge smoothing**, or **Lens effects** to make your own preset, and open
**Cairo Atmosphere & Rain** and **Egyptian Soundscape Mixer** in **Menu → Settings** to switch
time-of-day/weather profiles and mix spatial audio layers in real time.

### Egyptian Cinematic World Transformation (`cairo-golden-drive` default + `cairo-noir-rain-2am`)

Grand Metro City v5 defaults to **Cairo Golden Daylight (`cairo-golden-drive`)** with 1-click / `L`-key toggling to **Cinematic Egyptian 2:00 AM Rainy Neo-Noir (`cairo-noir-rain-2am`)**
(`docs/EGYPT_NOIR_ART_BIBLE.md`, `src/core/cairo-districts.js`), alongside competing morning, sunset, dusk, and rainy night presets (`zamalek-crisp-morning`, `mokattam-sunset-contra`, `giza-dusk-damp`, `giza-sodium-downpour`, and `downtown-wet-cinema`):

- **8 Greater Cairo / Giza districts & 32 RTL Arabic roads:** Zero-gap tiling across `733,200 m²` (`حارة النور`, `ميدان التحرير`, `كورنيش قصر النيل`, `شارع طلعت حرب`, `خان الخليلي`, `رمسيس والعباسية`, `جاردن سيتي`, `الحرفيين وسفح القلعة`), 32 joined RTL Arabic storefront signs (`2048×4096` lit/shutter + `1024×2048` night emissive atlases), 119 visual urban infill buildings, 19 bilingual Phone destinations (`NLP` + voice/typed routing), and distant Cairo Tower, Nile River, Saladin Citadel, Cable-Stayed Bridge, Qasr El-Nil Bridgehead, and neighborhood mosque minarets (`src/render/cairo-skyline-landmarks.js`, `src/render/cairo-street-storytelling.js`).
- **Wet-asphalt BRDF, practical light field & 3D rain:** Dual-roughness GGX/anisotropic/Beckmann wet road shading (`src/render/cel-shader.js`), instanced emerald-pharmacy/ahwa/sodium wet-road reflection streaks & mist halos, 2,800 stratified 3D rain streaks, 260 ground splash rings (`src/render/cairo-rain-atmosphere.js`), and driver-cockpit windshield rain droplets + wiper sweep (`src/render/cinematic-post.js`), while `WorldView.setSensorObservationMode(true)` keeps YOLOX-Tiny `visionCamera` frames 100% clean calibrated daylight.
- **Egyptian vehicle fleet, winter pedestrians & spatial WebAudio:** Retroreflective `مصر` license plates (`src/render/cairo-vehicle-plates.js`), 3-wheel Bajaj-style Tuk-Tuks, illuminated `أجرة · TAXI` Cairo/Alexandria taxis, microbus roof racks & Arabic visors, 10 Cairo winter-rain pedestrian profiles (`حجاب`, `جلابية بلدي`, hooded winter coats, rain umbrellas; `src/render/pedestrian-rig.js`), and a 5-channel procedural WebAudio city soundscape with 860 Hz driver-cabin muffler and polite horn cooldowns (`src/ui/egyptian-city-audio.js`).

Verify with `node tools/verify-egypt-noir-transformation.mjs --mode competing` and `--mode live-showcase`.

Live reflections mirror nearby rendered City geometry in visible,
nearly flat puddles. A bounded, lower-resolution reflection pass uses
the camera's mirrored view; water roughness, small ripples and the view
angle affect the result. Steep, distant or unsupported puddles use
environment reflections instead. This is a planar approximation, not
ray tracing or a change to tire grip. Select **Balanced** or
**Performance** if Ultra slows your browser.

### High-VRAM GPU residency, crash pooling & RAM streaming

On discrete GPUs (`gpuTier: "high-vram"`, surfaced at the top of **Menu → Settings → Graphics** and via `window.sim.renderDiagnostics()` / `window.sim.fastFrameMetrics()`), the standalone launcher (`Start-YA-RAB-OSTORHA.ps1` / `python -m backend.threejs.server --open-browser`) passes `--force_high_performance_gpu` to bind WebGL2 to the dedicated adapter and activates a high-headroom memory and GPU pipeline:

- **Persistent VRAM residency cache:** Grand Metro v5 street cells (`src/render/egypt-streets.js`, up to 128 cells on high-VRAM GPUs) and built city-prop sites (`src/render/city-props-view.js`, up to 512 sites) stay resident in an off-scene LRU cache instead of disposing buffers on boundary crossings, eliminating geometry rebuilds and GPU re-uploads during high-speed chases.
- **Parallel startup shader compilation:** The City stays hidden, with its simulation held, until its final environment-mapped and skinned programs are ready, so every program compiles once. The renderer enables `KHR_parallel_shader_compile`. A build-time backport of three r158's non-blocking compile (`scripts/three-parallel-shader-compile.js`) adds a compile-only render mode that queues every program before any texture or geometry upload, so the browser links them on its worker threads instead of waiting on each one. Startup then polls readiness without blocking (`#loadingStatus` shows progress), draws every prewarm variant once, renders two hidden warm-up frames and reveals the City only after a GPU fence signals that the driver's first-draw work has drained. One-time PMREM and cube-map bakes always draw for real. `window.sim.startupDiagnostics` reports the phase, program counts and a quality fingerprint.
- **Multi-pass shader & texture pre-warming:** Startup pre-uploads procedural textures (`renderer.initTexture`) and compiles graded display, clean sensor (`uCelSensorClean = 1`), live puddle reflection, survival siege, and instanced crash/FX shader variants upfront so mid-chase and mid-crash transitions avoid WebGL compilation stalls.
- **Heavy crash & pileup pooling:** Deformable vehicle shells (`src/render/unified-traffic-model.js`, `src/render/player-vehicle.js`, `src/render/pursuit-view.js`), Cairo accident flashers/smoke, and instanced detached debris (`src/render/crash-effects.js`) pre-warm in VRAM/RAM, use localized impact-zone normal updates with conservative bounds, and coalesce multi-burst GPU uploads per frame while resetting pooled shells cleanly on release.
- **Zero-GC RAM arenas & binned 10 Hz scanner:** `DirectorTimeline` (`src/core/director-timeline.js`) records into a pre-allocated 3,600-slot circular ring buffer without `shift()` or per-tick object churn; `PursuitScanner` (`src/signal_processing/pursuit-scanner.js`) pairs TypedArray SoA candidates with a 144-sector angular index; and `SpatialIndex` / `geometry.js` reuse bucket arrays and spatial road-grid lookups while preserving 100% deterministic simulation and replay parity.

Run `node .\tools\verify-performance-overhaul.mjs --mode verify-cpu-and-determinism` for offline determinism and CPU/RAM arena checks, or `--mode verify-live-rtx` for the 5-scenario live WebGL2 GPU benchmark.

Measure startup on this machine's Edge and GPU with `node tools/measure-startup.mjs --runs=3`
(add `--profile=1` for a CPU profile, `--disable-khr=1` to hide parallel compilation). To compare
two commits in interleaved cold-start runs, with bundle parity, timing, stall and screenshot checks,
run `node tools/verify-startup-performance.mjs --baseline=<ref> --candidate=HEAD --pairs=3`. It writes
`result.json` and exits nonzero when a check fails.

## Player car

**King Long · Microbus** is selected on a fresh City load. The alternate player
vehicle is an original **matte, visibly faceted off-road SUV**, inspired by
the upright boxy proportions of Jetour T2 and styled to belong beside the
game's existing low-poly traffic. It is not a branded replica or the earlier
reflective sports-car model. Its body, cabin and running gear are authored
locally in `src/render/suv-model.js`; the player needs no downloaded car model.
Historical assets and their notices remain preserved.

In **Menu → Car → Player vehicle**, choose **King Long · Microbus** to drive
the white, short-nose Egyptian-market-style microbus. Its white high roof,
sliding passenger door, dark side windows and road wheels are procedural 3D
geometry, not a reskin of the Jetour-inspired SUV. Each swept front headlamp
wraps around the fender with faceted silver reflectors and an integrated amber
corner marker. The back has a taller smoked window, a shaped plate recess in
the hatch, and low segmented tail lamps above the white bumper. The virtual
rear sensor mounts are still visible in **Car → Inspection**.
Stop in a clear spot to switch; the same City, street position
and ambient actors remain in place.
Choose **Jetour T2 · SUV** to switch to the original vehicle.

The microbus has a longer and narrower collision footprint (**4.84 × 1.70 m**),
smaller tires (**0.315 m radius** versus the SUV's **0.35 m**), a heavier plant,
slower acceleration, a wider turning response and more suspension roll.
These are game values, not manufacturer specifications. WASD, **C** camera
cycling, cockpit, inspection and normal destination driving are available.
Standard **Chase** supports manual driving and the frozen PPO with the microbus;
the legacy experiments remain SUV-only. See the [25 live gameplay frames](docs/screenshots/king-long-microbus/README.md).

The **Car** panel is limited to the player vehicle. Chase and left-hand cockpit views
remain drivable. Inspection and running-gear views pause the world and allow
mouse orbit/zoom; returning to a driving view restores the previous pause state.
Cutaway exposes the cabin and mechanical structure. The steering wheel, front
wheel angles, signed tire rolling and bounded suspension/load response follow
the fixed-step vehicle state, not independent decorative animations.

The SUV has opaque black exterior privacy glazing: cabin details are hidden
from outside, while outward-facing panes leave the cockpit and mounted camera
views unobstructed. **C** cycles behind car, cockpit, elevated chasing camera,
then behind car again; **V** still toggles the two exterior driving cameras.

The SUV now has staggered tread and shoulder lugs, open split-spoke wheels with
visible brake discs and lug hardware, shaped hood creases, recessed grille and
projector details, lower intakes, windshield wipers, under-hood mechanical
assemblies (radiator core, front crash bar, battery box, coolant hose), front
tow hooks, fender vents with amber repeaters, reflective mirror glass, dual
rear exhausts, license plates, a high-mount brake lamp, and cockpit pedals and
center display. Wheel detail shares geometry across all four corners and
follows the existing steering/rolling assemblies; calipers stay fixed to the
uprights. Nearby traffic and police cruisers receive recessed grilles, bumpers,
lamps, mirrors, trim, and wheel hubs, and visibly crumple when struck.

Five front-bumper, three rear and two side proximity units use shared local
metre-space mounts. The front and rear RGB camera selection changes the actual
rendered feed, keeping debug rays, glass-crack lines and crash particle plumes
out of the sensor camera render pass. Sensor visualization displays the measured geometry rays;
the roof IMU/GNSS enclosure reports explicitly virtual vehicle-state telemetry.
These are not hardware radar/lidar, satellite fixes or neural detections.
The existing five filtered front readings remain compatible with their
consumers. Ordinary city collision avoidance remains enabled.

**Vehicle test bay** enters a separate car-only instance of the existing lab
roads, offering both the standard **Run impact** (**5–6 m/s**) and **Heavy crash
(50 km/h)** (**15 m/s**) barrier runs alongside a live **Body & parts**
component readout in the Car panel. Collisions in the bay and in City/Chase
drive localized 17-part component damage—hinging or detaching the hood to
expose the radiator bay, unclipping/crushing bumper corners while retaining the
bolted lower skid flange, detaching the grille, mirrors, plates, spare cover or
exhaust, swinging struck doors ajar, shattering lamps, cracking glazing, and
spawning pooled 3D tumbling car parts, glass shards, sparks, and radiator steam
or engine smoke—while remaining a bounded procedural damage approximation
rather than a finite-element crashworthiness model. **Repair / reset** restores
pristine geometry, transforms and state in place and clears active player
debris. **Return to city** restores the original paused city rather than
replacing it with the test.

The vehicle remains a bounded game-physics approximation, not a calibrated
tire, suspension, crashworthiness or real-road safety model. No external
simulator or optional model process is needed for this work.

New default City runs record `vehicleDynamics: "city-realism-v1"`. Acceleration,
braking and cornering share an **8 m/s²** grip budget rather than allowing
unbounded bicycle-model cornering at high speed. A glancing vehicle/static
contact removes closing motion while retaining dissipative tangential sliding;
damage uses normal closing speed and effective mass, and continuous scraping
counts as one impact episode. Other actors remain kinematic, not a full
two-way rigid-body solver. Historical City recordings without this profile
and the preserved pursuit contact rules keep their previous dynamics.

## Vision-first driving and Egyptian streets

**Vision lab** exercises real front-camera pixels, the existing local YOLOX-Tiny
detector and a lightweight observed-motion crossing forecast. Its braking cap is
separate from the independent safety guard; sensors support the experiment
rather than supply hidden actor truth to the visual predictor. Crossings from
both sides are checked against similar noncrossing and missing-camera cases.
The existing saved Q/GRU policies are not treated as pixel-native models or
declared universally worse than the chosen decision path.

The city facade/street layer uses existing registered footprints and locally
authored Egyptian shopfront, plaster/brick, balcony and roof details. The current
SUV, virtual sensor mounts, manual controls, city navigation and isolated car
fixture remain part of the same standalone game.

City surfaces now include recessed brick mortar, fine plaster relief, smoother
window/shutter finishes and varied asphalt/pavement roughness. In Grand Metro
City v5 (`terrainProfile: "cairo-surfaces-v1"`), boulevard and neighborhood
apartment towers (`العمارات`) stream full-height 3D balconies, split AC outdoor
units, louvered shutters, rooftop water tanks/satellite dishes, and ground-floor
commercial storefronts (`المحلات`) with sloped awnings, illuminated dusk
vitrines, and Arabic signage, paired with instanced street lamps + warm dusk
ground light pools, slotted cast-iron tree grates with muted olive foliage,
electrical feeder cabinets, and sidewalk furniture inside the streamed GPU
budget. Streets and sidewalks use `512×512` procedural PBR dark coarse bitumen
asphalt (tire-wear polish ruts, tar crack seams, cast-iron manholes) and
recessed-mortar Cairo sidewalk tiles, bordered by 3D segmented weathered
charcoal-and-stone Egyptian curb blocks (`بلدورة الرصيف`) and storm-drain
grates. A twilight Cairo sky dome and low-fill raking sun shadows light the
scene. The optional Cinematic color grade adds filmic S-curve contrast,
selective desaturation, split-toning and a vignette to the main viewport
only. Lens effects are optional too, and neither affects the AI
`visionCamera` / `frontCamera` RGB streams. Both **Behind car** and
**Chasing cam** drive speed/G-force reactive FOV, horizon Dutch-angle banking,
throttle/brake boom inertia, and road-roughness micro-vibration alongside
sub-frame `alpha`-interpolated SUV suspension and projected headlamp/brake road
pools. Roads follow a smooth `C²` 3D elevation field of overpass ramps and
district ridges with retaining walls, plus Schlick-Fresnel semi-transparent
standing water puddles (`roughness 0.045`, live wind micro-ripples, expanding
tire-wake concentric ripples, wispy FBM spray billboards, and 15 m decaying wet
asphalt tire tracks), rippled sand stretches (`roughness 0.94`, persistent
4-wheel carved sand ruts, volumetric FBM dust billows, and ballistic grit), and
cobblestone/curb zones that physically govern tire grip, sand rolling drag, wet
braking/hydroplane slip, slope gravity (`-g sin(grade)`), and suspension
chatter. Live `interactionProfile: "wheel-scrub-v1"` (`src/core/wheel-interaction-physics.js`)
models shallow curb-grazing sidewall drag & aligning yaw deflection, wheel-by-wheel
manual curb climbing, Coulomb sideswipe friction & contact-patch pivot yaw
deflection, `WeakMap`-backed two-body rocking on struck/sideswiped vehicles, and
camera-facing FBM volumetric engine/tire/scrape smoke billboards + asphalt skid
ribbons (`src/render/crash-effects.js`). Historical City replays without
`terrainProfile` / `interactionProfile` retain flat legacy dynamics. The detail
maps are generated locally and shared by the streamed facade batches; sun
shadows follow actual light-space texels instead of jumping on a coarse
two-metre grid.

See [the exact data boundary, existing model measurements and experiment
limits](docs/VISION_FIRST.md). No new model or package is downloaded automatically;
missing local perception requirements are an explicit unavailable state.

## Camera and embodied people

**Camera** opens a larger evidence workspace without replacing the city. Raw
preview does not silently start a model. Explicitly start the installed detector
to compare the same actual JPEG with its recognition and observed-motion
interpretation. Frame/source/age, detection scores, fitted motion and the
applied vehicle action remain distinct. Missing, stale or mismatched evidence
is unavailable, not a confident clear road. No text/OCR reading or knowledge of
private human intention is claimed.

**People** is a separate **World reference, not perception input**. Select and
follow an existing articulated local human, inspect its body and actual motion,
and request ambient, walk, jog or stop. Ordinary speed/turn transitions are
bounded and gait follows accepted displacement rather than an independent
walking loop. Return to the vehicle view without replacing the city. These are
grounded kinematic game humans, not calibrated biomechanics or ragdolls.

[The portable core feature map](docs/GAME_CORE_FEATURES.md) identifies what was
retained or reused from the earlier work and what remains engine-specific.

## One connected city

The game opens directly in **Grand Metro City (`cityVersion: 5`)** with the `cairo-dense-v1` profile: **128 moving vehicles, 280 pedestrians and 122 physical curbside parked vehicles**. Parking leaves junctions, crossings and drivable gaps open. The original connected map (`~960 × 800 m`) still includes both broad avenues and **3.6–6.4 m** local streets and alleys, with the same Phone destinations. The default counts can be adjusted in **Menu → Settings**. Unprofiled v5 recordings retain their original population and parking template; older City versions are unchanged. Switch between **Behind car** and **Chasing** with **V** or the Chase camera button; **C** also cycles through the cockpit.

The public City uses `cairo-flyover-v2`. On Clot Bey Avenue near the Ramses diagonal, the **Ramses Flyover** rises **2.9 m** between two open ramps. The four tire heights determine chassis support and the grade that affects acceleration and suspension. The concrete entrance edges and sides are real collision surfaces in regular driving and Chase; the adjacent lower junction stays open on its own pavement. Other sloping streets are still terrain, not decorative walls. Saved v5 drives with `cairo-surfaces-v1` or no terrain profile retain their original behavior.

Use **Chase → Start chase** on the same City streets. Grand Metro opens the selector at **5 · Max**; pick a lower level for less pressure:
- **Crazy Mode** is a separate Max start button, not the normal traffic setting. In `metro-crazy-v2` the existing vehicles (including tuktuks) use faster, class-specific pursuit: tail the player on the same road, then use the real road network to catch up around turns. Every original curbside vehicle is eligible, pulling out from its own slot in waves when the departure is clear. A blocked berth stays occupied and is retried. The existing crowd runs toward points ahead. **End chase** restores normal traffic and reparks the curb fleet in clear original slots without replacing the City; occupied slots wait until they are free. The earlier v1, which did not mobilize parking, remains replayable. **RL AI** still uses the frozen PPO and range guards. Route updates are staggered and rendering uses lighter distant models in Auto/Performance on integrated graphics. Auto can also reduce the display resolution under the full fleet; actor counts, sensor buffers and collision checks are not reduced.
- The dense City chase compares usable local streets with boulevards, favors reachable shorter detours when they make sense, and still checks the vehicle footprint and fresh obstacles. It does not force the car down an unsafe alley or remove the wider routes.
- The existing **RL PPO checkpoint** (`public/threejs/pako-chase-ppo.json`) proposes actions, while the default **`pako-smart-escape-v3`** sensor-only planner adds a persistent reachable escape destination, observed-velocity traffic forecasting, committed crossing yields and bounded steering changes (`RL AI` vs `Manual`, or **I** / **WASD** to take over). These deterministic planning changes are not a claim that the shipped neural checkpoint was retrained.
- **Levels 3–5** in Grand Metro City use **`metro-pack-pressure-v2`**, inspired by the sustained chase in [Tree Men Games’ PAKO](https://store.steampowered.com/app/559870/PAKO_Car_Chase_Simulator/). Faster patrols (up to 36 m/s) close from different sides. When the nearby pack thins out, new units drive in on real roads from outside the nearby view, and distant units can leave the pack. They do not teleport, and rolling backup requires a current sighting. The **Chasing cam** widens to show the nearby pack. The HUD counts nearby patrols separately from the total on the map.
- **`city-fair-v1`** still governs sighting and search: breaking contact cancels live radio coordination. Levels 1–2 and prior recorded profiles keep their original speed caps and deployment rules. The new pack uses moving pressure, not scripted rams or roadblock spawns; ordinary vehicle, pedestrian, and impact checks still run.
- The frozen driver compares the first stretch of candidate roads against recently observed people, traffic and patrols. Its local yield and impact rules still apply. The HUD separates player contacts with people and civilian vehicles from police pressure; this is game telemetry, not a real-road safety claim or new training.
- In **RL AI** with the approved frozen checkpoint, Levels 4 and 5 remember accepted poses. When patrols block the nose and no useful forward gap is available, the driver can back out along a checked corridor. It rechecks the rear every range scan, gains room before shifting forward, then checks a turn that does not re-enter the stalled spot. A person or vehicle in the path can stop the attempt; reverse does not use Nitro. The local memory expires. New recordings use `routeMemory: "observed-corridor-memory-v2"`; v1 and unversioned runs keep their original rules.
- While that recovery is active, **Behind car** and **Chasing** show a cyan checked reverse footprint, a light dashed trail for accepted poses, and amber marks at measured obstacle surfaces. A hold removes the checked path and explains the obstruction. The cues are projected onto the City surface only for the viewer; they do not appear in the mounted RGB feeds or supply the controller with hidden actors. This makes the [RL Maze Buggy](https://github.com/nlskarthik007/RL_Maze_Buggy)-inspired memory visible and uses the game's own range returns, not a new localization or segmentation model.
- The City uses spatial queries, pooled render objects and different detail levels for nearby and distant actors. Collision and road checks still operate when an actor is out of the camera's view. Frame rate depends on the device, graphics preset and how many actors are nearby.
- **Rechargeable Nitro Boost (`NITRO_SPEC`, up to `38.5 m/s` on the SUV)**: twin 3D rear afterburner flames and a live `#chaseNitroMeter` HUD bar (**Shift** / **N** or touch **NITRO** in manual mode). The microbus gains acceleration, not top speed. In autonomous RL Chase, the sensor-only controller engages Nitro on clear straightaways (`>= 30 m` clear scan) to break police containment and **unconditionally inhibits Nitro (`PED SAFE`)** the instant any 360° range ray, tracked motion vector, or camera forecast detects a pedestrian in the forward safety corridor.
- **Live `+20 Pedestrians Ahead` Test Button (`#spawnCrowdAheadBtn` or `G`)**: adds all 20 walking pedestrians without removing the ambient population or previous waves. The new **`dispersed-cohorts-v1`** layout staggers groups over a longer road corridor with a connected passing gap instead of forming a solid wall. A genuinely blocked corridor reports failure atomically, retaining everybody already present. The scan/camera forecast ghosts and `PED SAFE` Nitro hold remain active.
- **City-wide curb & courtyard support** (`metro-city-curbs-v2`, 316 surveyed orthogonal + diagonal sidewalk spans and interior courtyard blocks) and **sensor-only path-changing evasion** (`pako-evasive-v2`) let the SUV anticipate closing vehicles `24–40 m` ahead, weave smoothly through curbside parked-car chicanes, yield or steer around dense walking crowds, hop clear sidewalks, cut through open alleys between buildings, or execute fast 2-phase reverse pivots from 360° range rays, surface tracks, and front-camera forecasts.
- Use **Train & test** inside Chase to run multi-episode PPO updates in the background Worker, watch full actor replays, and apply updated checkpoints directly back into City Chase.

New City v5 runs also enable **`solid-city-props-v1`**: all 523 authored street
trees and the existing market kiosk have shared physical/render descriptors.
Normal and Chase impacts use real swept contact, damage and tangential sliding.
Trees bend above a rigid lower trunk; kiosk upper structures crumple above a
solid counter. Their fixed lower collision hulls remain valid after impact.
Streaming a mesh out never removes its collider. Old replays explicitly retain
their previous decorative-only prop profile.

Fresh Chase training includes `smart-gap-crowd`, `smart-crossing-traffic` and
`smart-static-hazard` scenarios on these same City roads; compatible saved
checkpoints retain their original curriculum identity. Controlled two-seed
crossing/static/crowd comparisons reduced six old-controller contacts to zero,
with slower crowd throughput rather than a universal speed or zero-crash claim.
The shipped PPO still did **not** achieve a qualified escape in three dense
120-second evaluations: two timed out and one was captured, with 0/0/2 contacts.
Traversing the entire newly spawned crowd is also **not verified**. A bounded
240-transition PPO update exercised the new training scenarios, but did not
establish a learned improvement; its development checkpoint is not shipped.
`node tools/verify-smart-city-escape.mjs` deliberately keeps these unmet escape
criteria failing instead of treating survival or stopping as success.

The full JavaScript suite also has pre-existing Windows-native harness failures
on Linux (`python.exe` and Windows-only process-tree cleanup); it is not a
green cross-platform acceptance result. The standalone game does not require
that native harness.
See the [25-frame live City gallery](docs/screenshots/smart-city-escape/README.md).

Use **Menu → Experiments → Arcade chase → Start pursuit** to start the original arcade variant on the
street you are already on. The same city, original SUV and civilian actors
keep running. Two cruisers open the chase, then backup joins from available
streets, including heavier vans. Patrol collisions produce wrecks. The raised
chase view shows the space between them; **C** still switches to the cockpit.
Losing the patrols can still reduce the five-star wanted meter and end the chase.

The SUV starts self-driving. Press **I** to take over with automatic throttle,
**A / D** or the arrows to steer and drift, and **Space** to brake. The equivalent
touch controls appear on smaller screens. Collect **Giant** or **Ghost** for
a temporary benefit; **Mine** and **Pulse** give one charge behind or ahead,
used with **E** or the **Use** button. Giant can clear patrol cars on contact,
but the larger SUV accelerates more slowly and needs more room to turn.
It cannot clear civilian vehicles or pedestrians. Ghost cannot phase
through people or buildings. Real contact ends the round and plays a short slow-motion review.
**R** or **Run again** restarts from the current street. **Sound on/off** toggles
the local music and effects, and the same browser keeps the best time.

Choose **Tactical / training** in the City pursuit panel to use the previous
weight-training setup. Start in **Lab → Pursuit drills** to practice an evasive turn, a light patrol
contact, a safe crossing, or a close pedestrian impact. Check **Train on this
drill** to update the maneuver policy from actual outcomes. In City the default starts with
hand-authored weights, and the driver can back out and turn if that full
movement checks out. **Use Lab policy** uses the Lab weights without changing
them; **Learn from this chase** improves the City weights and saves them in the
current browser after the run. **I** or **Space** takes manual control and
suspends learning.

The HUD distinguishes **Yielding to pedestrian**, **Crossing clear**, and a
real contact. Braking and yielding do not incur a contact penalty. Continuing
into an unsafe stopping gap costs reward; a real contact triggers the
non-graphic impact pose and costs more at a higher closing speed.

**End pursuit**
removes the patrols and their temporary barriers, not the existing traffic.
The active trip is replanned from the current pose when possible; if no legal route is
available from that heading, choose a destination again.

See the [PAKO Forever / GTA V comparison and implementation checklist](docs/CITY_PURSUIT_REVIEW.md)
for the decisions behind this mode.

Under **Menu → Experiments**, **GTA Chase** is a separate manual variant on the same City streets.
Select the opening wanted level (1–5); use **W / S** for throttle or reverse,
**A / D** to steer, and **Space** to brake. Impacts can shove or damage cars
without ending the chase on the first hit. Higher heat brings faster units,
heavy vans, and temporary roadblocks. End the chase without resetting traffic.

Under **Menu → Experiments**, **Metro Dispatch** is the original manual ruleset on those same
streets. Police share reports while your SUV is inside a surveillance zone.
Outside coverage they need a sighting to update your position; the HUD shows
the current tracking state and Chase diagnostics lists the active zones. Losing
sight is not enough: escape requires prior active pursuit and separation.
The opening squad uses checked berths, and high-tier patrols cannot start a
head-on approach inside the opening reaction window. Dispatch must have a
current report and an unoccupied, drivable turn before it can place a concealed
roadblock beyond that turn. Traffic can still close the detour later.
New Dispatch runs dent the struck panel on a fresh impact, even while the SUV
is stopped. Staying in the same contact does not add another dent. Older
recordings retain their original damage feedback.

**Metro Dispatch · PPO** loads a locally selected experimental checkpoint.
It displays the checkpoint hash, never starts without a compatible model, and
hands control back on **I**, **Space**, or manual driving input. It is not the
ordinary City autopilot. The frozen driver completed a five-star development
run in the full-density City without an SUV contact, but other actors still
collided and the untouched acceptance suite has not been run. The brake guard
checks a requested turn around a measured stationary vehicle; it does not
choose the route or certify safety.
In **Lab → Settings → PAKO Training and Testing → Single-update tools**,
train one update at a time with the same rollout and optimizer as the CLI.
The main flow is **Chase → Difficulty → Start chase**. With no selected PPO
checkpoint, you drive. Load a compatible file explicitly, or choose **Use
checkpoint in Chase** after training, to watch the AI drive in development
testing. The panel labels an unverified checkpoint **PPO test**. Unified City
**Chase** activates `gta-tactical-v1`: privileged faster cruisers/interceptors
(`33.5–38.0 m/s`), lane-breaking civilian overtakes, curb/courtyard pursuit,
dynamic wanted escalation up to `5★` (`14` active units), 3D building-occluded
GTA line-of-sight + large-distance (`86–110 m`) or alley-cover (`≥ 52 m`)
one-by-one star decay, cross-city escape sector objectives (`≥ 450 m` away in
Grand City v5 so the AI drives purposefully across distant districts), realistic
speed-sensitive steering & cornering suspension dynamics, golden-hour player-
tracking 3D lighting + police siren light bounce, and a heavily blurred
cinematic lens-wash Red & Blue pursuit strobe that calms down when out of sight.
Legacy `dispatch-v1` runs retain their original rules.

**Chase → Train & test** selects a full City workload at that level, with a
120-second episode deadline. It separates qualified clean escapes, other
terminal outcomes, and actual contacts from PPO updates and transitions.
New Chase sessions award the escape bonus only if the SUV made no contacts.
Existing checkpoints resume with their original reward rules. Testing freezes
the weights. Controls for limits, parallel worlds, and
other scenarios are under **Training settings**.
An episode failure or completion records an outcome and resets the simulator
without another click. Pause/resume, stop, save, and frozen testing are
separate controls. Choose one to four independent training worlds in one
worker. **Ghost Fleet** plays back actual histories in the overhead map or
the original City's perspective. **Compare candidate forecasts** loads a
separate measured prediction comparison, not an achieved escape.
**Car's view** can open during driving or a chase. Its range map is sensed
surface geometry, not an all-knowing world map. Start the installed local
detector to see boxes on the matching front JPEG; amber pedestrian ghosts
come from range tracking, mint from fitted camera motion. These are short
forecast visuals only and never appear in the detector input. The range ghosts
also appear automatically during **Chase**, without opening the panel. Outside
Chase, open **Car's view** to display them. A confirmed
fresh person forecast can add a brake in a PPO test; the independent range
guard still applies. Missing camera evidence is not proof of an empty road.

Verified PAKO release admission still requires a qualified checkpoint. An
individual clean test or an optimizer update does not prove a safe release. See
[the corrective acceptance ledger](docs/PAKO_ACCEPTANCE.md).

**Experiments → Metro Dispatch → Manual curb pilot** opts into one surveyed
low curb on Tahrir Boulevard. The SUV must return to pavement before ending
that chase. This does not make other sidewalks drivable; the autonomous
release and archived driving rules do not enable the pilot.

You can continue or save the
checkpoint, or select it for City without starting a chase. Leaving the Lab
stops an unfinished update. L09/L10 stage a real jogger crossing from either
side. L12 adds a live patrol and ambient traffic to the crossing. The headless
L07 drill and its rear-blocked control share the same scanner and brake guard.
The headless L18 drill uses the original west alley: wait for an oncoming car
to clear, then enter, or stop if the alley is blocked beyond the junction.
Run `node tools\verify-metro-narrow.mjs` for the paired tests, including actual
impacts in the unsafe controls. This is a scripted drill, not a learned escape.
Reproduce the reverse and roadblock checks with
`node tools\verify-metro-reverse.mjs` and `node tools\verify-metro-opening.mjs`.
**City clearance** and **Dense City clearance** use extended static map cues
and have a separate checkpoint slot from the older map-cue and scan-only
workloads. The same checkpoint format can drive the live City after selection.

**Settings → Import replay** rebuilds the recorded City in the background of
the current paused view. Long recordings may take a minute or more; the
percentage updates while you wait. A new import replaces any pending one.
Resume or switch scenes to cancel. A failed import keeps the current City.

### Headless GTA Chase

```js
import { GtaPursuitEnv, GTA_OBSERVATION_SCHEMA } from "./src/reinforcement/gta-pursuit-env.js";

const env = new GtaPursuitEnv();
const initial = env.reset({ seed: "cairo-42", config: { wantedLevelStart: 2 } });
const next = env.step({ steer: 0, throttle: 1, brake: 0, gear: 1 }); // six 1/60 s ticks
```

`reset` returns `{ obs, info }`; `step` returns `{ obs, reward, terminated,
truncated, info }`. Escape, wreck, or bust terminates; timeout truncates.
Repeats stop at the terminal tick; call `reset` before stepping again. No
actions are added to the replay log. `info` includes the requested action,
last applied command, tick, health, wanted stars, active patrol count, and
events from all repeated ticks.

`GTA_OBSERVATION_SCHEMA` describes the flat normalized `Float32Array`: ego
telemetry, ten mounted virtual ranges, eight patrol slots, and four hazard
slots. Patrols are ego-local (right, forward); active tracks come first, with
wrecks filling spare slots. Unused slots are zero-padded. This is
**virtual/privileged simulation state**, not vision or real sensor input. The
RGB prediction pipeline does not consume it.

`GtaChaseConfig` exports defaults; pass partial overrides to `reset` to cap
wanted stars or active units, adjust NPC pace, disable maneuvers or roadblocks,
or set vehicle health and episode duration. Run
`node tools/verify-gta-rl-env.mjs` for headless verification.

Use `config: { ruleset: "dispatch-v1" }` to exercise the newer City rules
headlessly. This selects `DISPATCH_OBSERVATION_SCHEMA`: 72 first-return virtual
rays, finer first-return measurements for pedestrian tracks, own motion,
vehicle health and sample age. Hidden
actor positions, police reports and FSM state are not policy inputs. The older
131-field privileged observation remains available under the legacy rules.

For a bounded CPU development run:

```powershell
node tools\train-metro-pursuit.mjs --output output\dispatch-dev-01 --stage maneuver --updates 12
node tools\verify-pursuit-foundation.mjs
node tools\verify-metro-crossings.mjs
node tools\verify-pursuit-learning.mjs
```

Resume into a new output directory with `--resume <checkpoint.json>`. Each run
records a SHA-256 checkpoint identity, real training returns, and matched
untrained and scripted metrics. These development seeds and stages are not
the full curriculum or untouched holdout. See the [mission ledger](docs/PURSUIT_RL_TODO.md).

The optional `dispatch-route-v1` checkpoint adds relative samples of a route
from the public Metro road map to the same virtual scan. The frozen model
chooses the controls; the route follower is a separate training-only
demonstrator. In Lab, select the matching map-cue workload and use **Resume
from checkpoint** to continue a CLI or saved Lab run. Map-cue and scan-only
training progress stay separate.

```powershell
node tools\train-metro-pursuit.mjs --output output\dispatch-junction-dev --stage junction-escape --warm-start 36 --updates 12
```

`junction-escape` stages two directions through the real Civic junction and
one live patrol. `city-escape` allows 60 seconds on the ordinary populated
Metro map. A clear result on the staged junction does not establish City
performance.

City opens in manual mode without starting a model. Choosing a **Phone**
destination or switching to **autopilot** starts the installed detector and
waits for fresh evidence. **Settings → City autopilot** offers **Sensors only**
for comparison. In **Camera**, **Start detector** and **Stop detector** still
control the local model explicitly. Independent safety stays on in both modes.
The pursuit's virtual ranging and the camera's pixel evidence remain
separate. [Lab](docs/PURSUIT.md) is the separate learning/testing workspace.
Older city, district and arena recordings keep their recorded layouts; they
are not choices in the new City's Settings.

Ordinary City drives now include [Egyptian street encounters](docs/EGYPTIAN_DRIVING_SCENARIOS.md).
**Settings → Traffic unpredictability** and **Seconds between scenarios**
change their frequency. The default opens with 36 civilian vehicles and
80 pedestrians; **Maximum density** runs 96 civilian vehicles and 144
pedestrians, before any pursuit patrols are added.
Nearby blocks get full detail while the rest keep lightweight silhouettes.
**Settings → Graphics adapter** reports the GPU selected by the browser;
on Windows hybrid Optimus laptops, `python -m backend.threejs.server --open`
launches Chromium/Edge with `--force_high_performance_gpu` so WebGL2 binds to
the discrete NVIDIA RTX GPU without changing global Windows settings.

## Continue development

```powershell
npm ci
npm run build:dashboard
npm run check:dashboard
npm run test:decisions
npm run train:decisions
npm test
python -S -m unittest discover -s tests -p 'test_threejs_*.py' -v
node tools/evaluate-core.mjs
node tools/verify-unified-city.mjs
# The browser check uses the Chromium revision pinned by package-lock.json:
npx --no-install playwright install chromium
python scripts\verify_unified_city.py
python scripts\verify_city_density.py
node tools/verify-city-encounters.mjs
python scripts\verify_city_vision_lead.py
python scripts\verify_city_vision_lead.py --density
# Focused car mechanics, sensor and rig checks:
node --test tests/vehicle-quality.test.js tests/vehicle-presentation.test.js tests/signal_processing.test.js
# Actual Camera/People controls, image pairing, body motion and replay:
python scripts\verify_camera_people.py --browser
```

The compatible `build:dashboard` command regenerates
`public/threejs/game.bundle.js` and `public/threejs/game.styles.css`.
`check:dashboard` checks bundle parity without writing the files.
`npm run test:decisions` executes 192 domain-randomized scenarios (`2,304` counterfactual branch rollouts across 12 tactical decisions and explicit rules `H1–H4` / `S1–S5`) in `< 1 s`, and `npm run train:decisions` runs closed-loop per-decision counterfactual training for the 3-specialist `TacticalDecisionEnsemble` (documented in [docs/DECISION_TESTING_AND_TRAINING.md](./docs/DECISION_TESTING_AND_TRAINING.md)).
Three.js **0.152.2** is pinned locally; the game needs no CDN. `npm run build`
is an alias for the same build. The build applies `scripts/three-parallel-shader-compile.js`
to the bundled three.js; each edit must match exactly, so a three.js upgrade fails the build
until the patch is reviewed.

The browser release check uses the shipped Metro profile, drives to the
Bakery, transitions into Chase on the same City, and verifies a replay
round-trip. It delivers keyboard and Phone inputs at fixed simulation ticks,
so screenshot timing and browser load do not change the traffic scenario.
Use `--headed` to exercise a desktop renderer or `--software`
for a headless software run. `npm run benchmark:standalone` runs the separate
timing benchmarks.

New Metro sessions record `cityIntegrity: "city-integrity-v1"` so the repaired
physics and routing replay under the rules they were driven with. A frozen
Chase records applied controls, actuator ownership, the pedestrian nitro hold
and changes to its selected route goal; replay does not rerun model inference.
Navigation uses exact link geometry for cached turns, so an earlier reroute
cannot change the starting paths of a reconstructed City. Older recordings
keep their original rule selection.

- `src/core/`: the authoritative seeded, fixed-step `World`, driving rules,
  navigation, pedestrians, collision checks and replay.
- `src/reinforcement/`: standalone Reinforcement Learning domain (`role-contract.js`,
  `pursuit-ppo.js` 14,116-parameter continuous PPO Actor-Critic, `policy.js` &
  `pack-driving.js` Tabular Q-Learning policies, `pursuit-shield.js`, `gta-pursuit-env.js`,
  curriculum rollouts, and `neural-telemetry.js`).
- `src/computer_vision/`: strict pixel-only Computer Vision domain (`role-contract.js`,
  `camera-readback.js`, `camera-evidence.js`, `visual-prediction.js` pinhole ground-plane
  projection & 2D Kalman crossing tracker, `visual-speed-policy.js` graded speed/brake
  authority, and `vision-telemetry.js`).
- `src/render/`: the Three.js world, player/traffic models, materials and animation.
- `src/ui/`, `src/signal_processing/`: controls, phone, live Neural Network canvas
  visualizer (`neural-network-panel.js`), Director View, inspectors and virtual ranges.
- `backend/computer_vision/`: SOLID Python Computer Vision worker & service
  (`contracts.py`, `detector.py`, `focus_fusion.py`, `worker.py`, `transport.py`,
  `service.py`, `requirements.txt`) executing the single pinned `YOLOX-Tiny` (`416×416`
  full + `320×180` center-road crop) ONNX model in `.venv-perception`.
- `backend/reinforcement/`: SOLID Python Reinforcement Learning checkpoint verifier,
  architecture contract, and single-owner background policy training service
  (`contracts.py`, `training_service.py`).
- `backend/threejs/`: lightweight standard-library HTTP composition root (`server.py`,
  `store.py`, `nlp.py`) exposing `/api/architecture`, `/api/rl/status`, `/api/vision/*`,
  `/api/training/*`, and `/api/intent`.
- `assets/models/`, `assets/textures/`, `assets/lighting/`: local runtime 3D assets;
  preserve [their licenses](assets/LICENSES.md).
- `tests/`, `tools/`: deterministic Node and Python unit, architecture, and live
  browser verification suites.

## Reinforcement Learning & Computer Vision Architecture

| Pillar | Active Model(s) | Input Boundary | Closed-Loop Driving Role | Key Modules |
| --- | --- | --- | --- | --- |
| **Computer Vision (CV)** | `YOLOX-Tiny / COCO` (`416×416` ONNX, `.cache/models/cv/yolox_tiny.onnx`, multi-core CPU default `6` physical threads via `OSTORHA_CV_THREADS`) + 2D Ground-Plane Kalman Filter | Front-camera `640×360` RGB JPEG bytes (async WebGL2 PBO + `OffscreenCanvas` Web Worker encoding) + camera calibration + ego odometry **only** (never `world.actors` or hidden truth) | Detects pedestrians & vehicles across full + central focus views, projects footpoints to road metres, forecasts crossing conflicts up to `6 s`, applies graded speed caps (`caution` / `slow` / `stop`) in **Self Driving**, and triggers emergency pedestrian braking + `PED SAFE` Nitro hold in **Chase** | `backend/computer_vision/*`, `src/computer_vision/*` |
| **Reinforcement Learning (RL)** | Primary: `metro-dispatch-ppo-v2` (`583 → 24 tanh → 4` Actor-Critic MLP, `14,116` params, `public/threejs/pako-chase-ppo.json`) · Secondary: Tabular Q-Policies (`pack-driving.js`, `policy.js`) | 10 Hz first-return `PursuitScanner` range rays + ego kinematics + static road-graph route clearance + observed corridor memory (never hidden LOS-broken police poses) | Drives high-speed tactical pursuit evasion (`steer`, `throttle/gear`, `brake`) across `Level 1..5` **Chase** and **Crazy Mode**, guarded by the deterministic `pursuit-shield.js` physical safety barrier | `backend/reinforcement/*`, `src/reinforcement/*` |
| **Emergency planning (Parallel Futures)** | `parallel-futures-v1`: adaptive CEM search over complete multi-step recovery programs, guided by the temporal GRU actor-critic (`public/threejs/emergency-intervention-ppo-v1.json`: tail values, trims, prior features) and the Futures Prior Network trained by expert iteration (`public/threejs/parallel-futures-prior-v1.json`) | Legal estimated world state (fused tracks, odometry, map) only; never `world.actors`, scenario labels or scripted futures | Explores an adaptive number of futures inside a 16.67 ms modelled deadline, executes the next bounded portion of the selected program and replans; the live City can replay the real planning trace as a time freeze | `src/reinforcement/parallel-futures-*.js`, `src/render/parallel-futures-{director,view}.js`, [`docs/PARALLEL_FUTURES.md`](./docs/PARALLEL_FUTURES.md) |

## Validation

```powershell
python -S -m unittest discover -s tests -p "test_*.py"
npm run check:dashboard
npm test
node tools/verify-rl-cv-clean-architecture.mjs
```

Historical simulator-era provenance and unaccepted native CARLA experiment notes
remain archived in [`ROOT_GOAL.md`](ROOT_GOAL.md) and [`docs/`](docs/CONSOLIDATED_DELIVERY_20261014.md);
all unused virtual environments, legacy simulator backends, and unused model weights
have been removed so the repository reflects only the active standalone architecture.
