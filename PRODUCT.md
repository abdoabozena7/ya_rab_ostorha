# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

- **Players and autonomous-driving enthusiasts** exploring Egyptian urban streets manually (WASD / touch) or watching live self-driving and reinforcement-learning pursuit policies navigate dense Cairo traffic, pedestrians, and police sieges in real time. *(Confirmed from README.md and repository implementation; inferred autonomous-brief context where noted.)*
- **AI/RL & computer-vision engineers and evaluators** inspecting live PPO neural network activations (`RL · PPO Network`, `RL · Q-Policy`), camera-first YOLOX-Tiny + Kalman pedestrian crossing forecasts (`CV · Vision Net`), 360° virtual range returns (`Car's view`), 6-camera `Director View` timeline scrubbing, and deterministic replay diagnostics. *(Confirmed from README.md and `src/ui/`.)*

## Product Purpose

**Ya Rab Ostorha** is a browser-native standalone Three.js driving and self-driving game set in Cairo (`Grand Metro City v5`). It combines manual driving, destination-based camera/sensor autonomous navigation, multi-star tactical RL police pursuits (`Chase`), dense `AI Survive` 20-vehicle encirclement breakouts, and `Cairo Traffic` (`Normal` / `Rush Hour` / `Cairo Max` with heavy freight trucks, microbuses, tuk-tuks, and defensive avoidance) inside one persistent, deterministic city simulation.

## Positioning

Unlike external-simulator research wrappers or purely scripted arcade racers, Ya Rab Ostorha runs its full deterministic vehicle plant, Egyptian urban road topology, 10 Hz range scanner, frozen PPO hybrid escape planner (`hybrid-escape-planner-v2`), safety shield, and live camera-first perception overlays directly in the browser—making real autonomous decision-making playable, inspectable, and replay-verifiable at interactive framerates.

## Operating Context

- Runs locally in a desktop or mobile WebGL2 browser served by `python -m backend.threejs.server` (`npm start` / `Start-YA-RAB-OSTORHA.ps1`), with zero external simulator dependencies (no CARLA, GTA, or BeamNG).
- Supports simultaneous gameplay and technical inspection: live driving viewport, `Phone` Arabic destination picker, `Car` cutaway/sensor inspector (`King Long · Microbus` and `Jetour T2 · SUV`), `Car's view` 360° radar + front RGB feed, `Neural Net` synaptic graph, `Director View` 6-camera wall, `Decision lab`, and `Lab` PPO curriculum training/evaluation.

## Capabilities and Constraints

- **Non-negotiable functional protection:** RL algorithms, neural network architectures, model checkpoints (`public/threejs/pako-chase-ppo.json`), reward functions, observation/action spaces, training pipelines, traffic simulation, pedestrian behavior, police pursuit logic, vehicle physics/dimensions/collision boundaries, controls, camera modes, gameplay modes, and technical visualizations must remain 100% intact and deterministic.
- **Sensor pipeline isolation:** `visionCamera` and `frontCamera` RGB captures must remain clean and uncorrupted by presentation-layer post-processing, particles, or stylized overlays (`withCleanSensorOverlays`).
- **Single-city continuity:** All gameplay modes operate inside the live `Grand Metro City v5` world without replacing Cairo with another map or breaking ambient actor persistence and replay parity.

## Brand Commitments

- **Cairo cultural and architectural identity:** Warm sandstone, limestone, cream, terracotta, muted Cairo apartment facades, recessed balconies, mashrabiya/shuttered windows, ground-floor Arabic storefronts (`العمارات والمحلات`), Ramses Flyover stone embankments, Date Palms, King Long microbuses, black-and-white/yellow Egyptian taxis, tuk-tuks, and royal-blue/white Egyptian police livery.
- **Binding visual direction (from user mission brief):** Complete transition away from heavy anime cel-shading and black comic outlines into **Cinematic Stylized Low-Poly 3D with Retro Automotive Art Direction** inspired by the visual principles of **#DRIVE by Pixel Perfect Dude**—clean sculpted low-poly silhouettes, matte/satin materials, warm cinematic sunlight with cool lifted shadows, calm charcoal-gray asphalt with crisp lane markings, atmospheric perspective, and clean retro-automotive HUD/UI hierarchy.

## Evidence on Hand

- Live runnable Three.js application (`index.html`, `src/main.js`, `src/core/`, `src/render/`, `src/ui/`, `src/reinforcement/`, `src/computer_vision/`).
- Shipped frozen PPO policy (`public/threejs/pako-chase-ppo.json`) and offline/browser verification suites (`tests/*.test.js`, `tests/test_threejs_*.py`, `tools/verify-*.mjs`).
- Archived cel-shaded baseline and historical screenshots under `docs/screenshots/` and `.runtime-proof/`.

## Product Principles

1. **Instant driving readability first:** Roads, lane markings, curbs, vehicles, pedestrians, and hazard cues must read effortlessly at a glance at high pursuit speeds.
2. **Cairo authenticity in miniature:** Stylized geometry and materials should evoke a handcrafted animated film of Cairo rather than generic procedural boxes or foreign desert tropes.
3. **Hero automotive craft:** Every player, civilian, freight, and police vehicle must read via sculpted low-poly form, lighting, and material contrast—never relying on black outlines.
4. **Strict simulation/presentation separation:** Visual beauty, secondary motion, and UI craft are driven strictly by simulation state without ever mutating physics, determinism, or AI observations.
