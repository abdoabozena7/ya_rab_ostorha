# Design System — Ya Rab Ostorha (`#DRIVE` Cairo Edition)

## Visual World & Aesthetic Direction

**Style Identity:** `drive-cinematic-lowpoly-v1` — **Cinematic Stylized Low-Poly 3D with Retro Automotive Art Direction**  
**Primary Benchmark:** *#DRIVE* by Pixel Perfect Dude, authentically translated into **Cairo, Egypt (`Grand Metro City v5`)**.  
**Interface Register:** Cairo 1978 Rally Chronograph & Touring Map (`operate` mode).

The design system replaces heavy anime cel-shading, inverted-hull black outlines, 18-tap Sobel ink passes, neon turquoise curbs, and glowing cyberpunk HUD panels with a cohesive animated road-movie aesthetic:
- **Geometry & Form Lead:** Sculpted low-poly silhouettes, selective bevels, recessed architectural bays, and crisp value contrast communicate shape without black comic outlines (`outlinedMeshes = 0`, `outlinePassActive = false`).
- **Calm Roads, Hero Vehicles:** Matte charcoal-graphite asphalt (`#3a3d45`) and warm dressed Cairo limestone curbs (`#cfc2ac`) establish a calm, effortless reading ground so satin-lacquered vehicles (`roughness 0.24–0.36`) and pedestrians stand out immediately at high speed.
- **Cairo Cultural Warmth:** Mokattam limestone (`#e6d2b5`), Zamalek cream stucco (`#dfd3be`), muted Cairo terracotta (`#d69878`), olive-wood louvered shutters (`#52695a`), vintage striped shop awnings, brass-framed espresso RTL Arabic shopboards (`العمارات والمحلات`), and multi-tiered Date Palm / Mediterranean Ficus canopies preserve Cairo's architectural soul.
- **Winning Atmospheric Lighting (`clean-daylight`):** Selected via controlled 3-candidate live WebGL experimentation (`clean-daylight` `0.8344` vs `balanced-warm-cool` `0.8169` vs `warm-golden-hour` `0.8103`), pairing neutral-warm Mediterranean sunlight (`#fff8eb`), cerulean zenith (`#2b6cb0`), warm alabaster horizon mist (`#e2dfd6`), and lifted cool-slate shadows (`#4f596b`) for 9× lower shadow crushing and instant gameplay readability.

---

## Color Tokens

### 3D Scene & Material Palette (`src/render/cel-art-direction.js`)

| Role | Token | Hex | Usage |
| --- | --- | --- | --- |
| Sky Zenith | `skyZenithAzure` | `#2b6cb0` | Upper sky dome zenith (`clean-daylight` default) |
| Sky Horizon Mist | `skyHorizon` | `#e2dfd6` | Warm Cairo limestone atmospheric horizon & distance mist |
| Key Sunlight | `sunColor` | `#fff8eb` | Primary directional sunlight (`intensity: 3.25`, `shadow.radius: 2.8`) |
| Cool Lifted Shadow | `shadowHex` | `#4f596b` | Soft cool-slate shadow floor preventing pure-black crushing |
| Road Asphalt | `asphaltCharcoalGraphite` | `#3a3d45` | Matte charcoal-gray carriageway (`roughness: 0.88`) |
| Center Lane Amber | `laneMarkingHighwayAmber` | `#e8ad3a` | High-readability retro highway center dashes |
| Crosswalk & Lane Ivory | `crosswalkCrispWhite` | `#f2ece0` | Crisp pedestrian zebra crossings and lane lines |
| Sidewalk Limestone | `sidewalkWarmSandstone` | `#cfc0a6` | Warm Cairo limestone sidewalks & traffic islands |
| Dressed Curb | `curbDressedLimestone` | `#cfc2ac` | Chamfered street curbs (`#3a3c42` / `#dba23a` at hazard corners) |
| Cairo Facades | `facadePalette` | `#e6d2b5` · `#d69878` · `#dfd3be` · `#c9a982` · `#9eb0a4` | Mokattam limestone, terracotta, Zamalek cream, sandstone, Nile sage |
| Mediterranean Foliage | `foliageMediterraneanPalette` | `#4d7c46` · `#3d6b42` · `#6c9654` · `#567d52` | Date Palm fronds & boulevard Ficus canopies |
| Hero SUV Lacquer | `suvHeroBody` | `#dce4ee` | Pearl-Silver Titanium clearcoat with `#252930` matte anthracite trim |
| Microbus Enamel | `microbusWhiteEnamel` | `#f5f6f4` | Satin pearl-ivory King Long Egyptian microbus shell |
| Civilian Fleet | `trafficPaletteHex` | `#d6453a` · `#386fa4` · `#468966` · `#e07a2c` · `#e8b238` · `#f2ede2` · `#8c5a44` | 1970s/80s retro satin automotive lacquers |
| Egyptian Police | `policeNavyLivery` / `policeCrispWhite` | `#1d3557` / `#f4f2ec` | Royal navy & chalk-white interceptor livery with `#ff3328` / `#3898ff` lightbars |

### Automotive Instrument UI Tokens (`src/ui/styles.css` & `DRIVE_UI_TOKENS`)

| Role | CSS Custom Property / Token | Value | Usage |
| --- | --- | --- | --- |
| Instrument Housing | `--panel` / `panelBg` | `rgba(27, 25, 23, 0.92)` / `#1b1917` | Floating HUD pods, top bar plaque, and technical drawers |
| Elevated Surface | `--panel-elevated` | `#24211d` | Interactive buttons, selects, and cards |
| Inset Gauge Well | `--panel-well` | `#131110` | Speedometer well, neural graph canvas, and input fields |
| Hairline Seam | `--border-subtle` | `rgba(216, 202, 178, 0.24)` | 1px machined sandstone dividers (replaces glowing cyan borders) |
| Primary Ivory Ink | `--ink` | `#f6efe2` | Primary headings, labels, and tabular readouts (`>= 4.5:1` AA) |
| Warm Sand Secondary | `--muted` | `#c4b69e` | Hue-tinted secondary captions and metadata (never neutral gray) |
| Signal Orange | `--accent-orange` / `Signal Orange` | `#e85d2a` | Primary CTAs, active pursuit triggers, and Nitro boost |
| Rally Amber | `--gold` / `Rally Amber` | `#f0a830` | Destination wayfinding pill (`#tripLabel`), wanted stars, excitatory flux |
| Wayfinding Sage | `--mint` / `Wayfinding Sage` | `#38b29a` | Autonomous `Self Driving` active state & pedestrian-clear indicators |
| Brake Crimson | `--coral` | `#dc3c32` | Spatially isolated stop/destructive actions (`End chase`, `End mode`) |

---

## Typography & Numeric Rhythm

- **Display Voice (`--font-display`):** `"Bahnschrift"`, `"DIN Condensed"`, `"Franklin Gothic Medium"`, `"Segoe UI Variable Display"`, sans-serif — condensed geometric automotive lettering for `YA RAB OSTORHA`, `km/h` speedometer, gear indicators, and drawer headers.
- **Interface Voice (`--font-ui`):** `"Segoe UI Variable Text"`, `"Segoe UI"`, system-ui, sans-serif — high-legibility sentence-case labels and controls.
- **Telemetry Voice (`--font-mono`):** `"Cascadia Mono"`, `"Consolas"`, ui-monospace, monospace — reserved strictly for numeric sensor distances, coordinates, and neural weights.
- **Tabular Numerals:** `font-variant-numeric: tabular-nums` enforced across all dynamic readouts (`km/h`, range cells, timers, FPS, PPO activations) to eliminate layout jitter at 60 Hz.

---

## Component & Surface Rules

1. **Machined Automotive Controls:** Buttons, selects, and badges use `5px` (`8px` on pods/drawers) machined radii with `1px` sandstone borders and subtle `inset 0 1px 0 rgba(255, 248, 235, 0.07)` top bevels—never sci-fi polygon `clip-path` cuts or zero-blur neobrutalist block shadows.
2. **Spatial Isolation of Stop Actions:** `End chase` and `End mode` maintain deliberate margin separation and Brake Crimson outline styling so players never trigger them accidentally while switching views.
3. **Technical Canvas Hierarchy:**
   - **Cairo Touring Radar (`city-perception.js`):** Matte `#181614` ground, `#3b3834` avenues, `#f0a830` route ribbon, ivory ego chevron with `#e85d2a` stroke, and magnitude-scaled entity dots.
   - **Live Neural Network (`neural-network-panel.js`):** Excitatory weights in Rally Amber (`#f0a830`), inhibitory weights in dusty slate-blue (`#5b8ec9`), and ivory activation nodes ranked by magnitude.
4. **Sensor Pipeline Isolation (`withCleanSensorOverlays`):** `visionCamera` and `frontCamera` bypass post-processing, contact shadows, particles, route ribbons, and stylized glazing glints (`uCelSensorClean = 1.0`), guaranteeing 100% clean RGB perception inputs.
