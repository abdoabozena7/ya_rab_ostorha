# Design System — Ya Rab Ostorha (`#DRIVE` Cairo Edition)

## Visual World & Aesthetic Direction

**Style Identity:** `drive-cinematic-lowpoly-v1` — **Cinematic Stylized Low-Poly 3D with Retro Automotive Art Direction**  
**Primary Benchmark:** *#DRIVE* by Pixel Perfect Dude, authentically translated into **Cairo, Egypt (`Grand Metro City v5`)**.  
**Interface Register:** Cinematic context-aware automotive HUD (`operate` mode): the 3D City leads, the interface recedes.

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

### Automotive HUD Tokens (`src/ui/styles.css` `:root`)

| Role | CSS Custom Property | Value | Usage |
| --- | --- | --- | --- |
| HUD surface | `--hud-surface` / `--hud-surface-strong` | `rgba(16, 18, 21, 0.8)` / `0.9` | Top-bar pills, instrument cluster, mode strips, menus and panels (no backdrop blur: it halved the frame rate over the live WebGL canvas) |
| Raised control | `--hud-raised` / `--hud-raised-hover` / `--hud-pressed` | white at `6%` / `11%` / `16%` | Flat buttons; no bevels or drop slabs |
| Hairline | `--hud-line` / `--hud-line-strong` | white at `9%` / `18%` | 1px separators and control borders (no gold frames) |
| Text | `--hud-text` / `--hud-text-2` / `--hud-text-3` | `#f3f4f5` / `#b6bbc2` / `#80868e` | Primary, secondary and tertiary type |
| Cairo amber | `--hud-amber` (+ `-soft`) | `#e9a94b` | Destination, active selections, focus ring, wanted stars, nitro |
| AI teal | `--hud-teal` (+ `-soft`) | `#4cd3b4` | Valid AI states: self driving, RL AI, AI intervening/recovering |
| Danger red | `--hud-red` (+ `-soft`) | `#f0604f` | Only danger, errors and stop/end actions |
| Geometry | `--hud-radius-s/m/l`, `--hud-gap-1..5`, `--hud-edge` | `6/10/14px`, `4?24px`, `clamp(12px, 1.6vw, 24px)` | Consistent spacing and screen margins |
| Motion | `--hud-ease`, `--hud-fast`, `--hud-med` | `cubic-bezier(.2,.8,.2,1)`, `140ms`, `240ms` | Fades and short translations only; `prefers-reduced-motion` disables them |

Legacy tokens used by older panel code (`--panel`, `--ink`, `--muted`, `--gold`, `--mint`, `--coral`, `--accent`,
`--border-sandstone`, `--shadow-*`, `--bevel-top`) are remapped onto this palette.

### Presentation contexts (`body[data-ui-context]`, `src/ui/hud-shell.js`)

- **driving** ? brand, location/destination, mode chip, camera/pause dock, Destination and Menu (Drive ? AI Studio ?
  Settings), instrument cluster (actual speed dominant; gear, control state, safety message; expandable physical speed
  multiplier), minimap. Mode strips (Chase, Cairo Traffic, Emergency) stack under the top bar with their secondary
  controls behind an Events/Options disclosure; stop actions are the only red controls.
- **cinematic** ? Parallel Futures freeze or AI Survive intro: chrome fades (opacity/visibility only), leaving the
  emergency state, speed and the compact Parallel Futures indicator. All values shown come from the recorded trace;
  the chosen sequence is labelled a prediction. The previous context returns when the cinematic ends or is skipped.
- **studio** ? any inspection panel open: a section rail (Perception, Intelligence, Decision trace, Director, Lab)
  replaces the minimap area; panels scroll independently below `--hud-studio-top`.

Contexts are derived from game state each UI update and never write to the simulation, controls or sensors.

## Typography & Numeric Rhythm

- **Interface (`--hud-font`):** `Segoe UI Variable Text`, `Segoe UI`, `Noto Sans Arabic` ? sentence case, no forced uppercase.
- **Instrument numerals (`--hud-font-num`):** `Bahnschrift` for the speed readout and gear, always `tabular-nums` with fixed widths.
- **Arabic (`--hud-font-ar`):** `Segoe UI` / `Noto Naskh Arabic`; Arabic labels keep `dir="rtl"` and isolated bidi.
- **Telemetry (`--hud-font-mono`):** `Cascadia Mono` only for raw identifiers and numeric traces in AI Studio.

## Component & Surface Rules

1. **Flat Automotive Controls:** Buttons, selects and badges use `6?14px` radii, hairline borders and translucent charcoal fills with mask-drawn line icons ? no bevels, extruded shadows, gradients or polygon cuts.
2. **Spatial Isolation of Stop Actions:** `End chase` and `End mode` maintain deliberate margin separation and red (`--hud-red`) styling so players never trigger them accidentally while switching views.
3. **Technical Canvas Hierarchy:**
   - **Cairo Touring Radar (`city-perception.js`):** Matte `#181614` ground, `#3b3834` avenues, `#f0a830` route ribbon, ivory ego chevron with `#e85d2a` stroke, and magnitude-scaled entity dots.
   - **Live Neural Network (`neural-network-panel.js`):** Excitatory weights in Rally Amber (`#f0a830`), inhibitory weights in dusty slate-blue (`#5b8ec9`), and ivory activation nodes ranked by magnitude.
4. **Sensor Pipeline Isolation (`withCleanSensorOverlays`):** `visionCamera` and `frontCamera` bypass post-processing, contact shadows, particles, route ribbons, and stylized glazing glints (`uCelSensorClean = 1.0`), guaranteeing 100% clean RGB perception inputs.
