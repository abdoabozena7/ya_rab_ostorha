# Art Direction Specification — Maximum-Quality Cinematic Stylized Low-Poly (`#DRIVE` Cairo v3 Remaster)

- **Style Identifier**: `drive-cinematic-lowpoly-v3` (`DRIVE_STYLE_ID` retains `"drive-cinematic-lowpoly-v1"` compatibility alias alongside `DRIVE_REMASTER_VERSION = "v3"`)
- **Source of Truth**: `src/render/cel-art-direction.js`, `src/render/cel-shader.js`, `src/render/cinematic-post.js`
- **Competing Golden-Scene Candidates**:
  1. `"cairo-golden-drive"` (23.9° late-afternoon `#DRIVE` warm golden road-movie key, cool charcoal-umber shadows, dusty sage-to-amber horizon haze — **Flagship Default**)
  2. `"zamalek-crisp-morning"` (32.3° oblique Mediterranean architectural clarity, alabaster key, cool slate shadows)
  3. `"mokattam-sunset-contra"` (15.5° contra-jour sunset drama, wide solar Mie bloom, long 3.7:1 canyon shadows)
  *(Legacy candidate IDs `"clean-daylight"`, `"warm-golden-hour"`, and `"balanced-warm-cool"` resolve cleanly as aliases so existing callers remain 100% compatible.)*
- **Canonical Venue**: Live standalone Three.js Cairo City (`metro`)

---

## 1. Reference Forensics (`#DRIVE` — 6 Supplied Reference Frames)

### 1.1 Directly Observable Artistic Laws (Separated from Assumed Engine Tech)

1. **Low-to-Mid Directional Sunlight (`15°–34°` Elevation, `L/H ≈ 1.6:1–3.7:1`)**:
   - Shadows stretch boldly across lanes and parking aprons (`Ref 1`, `Ref 3`, `Ref 5`, `Ref 6`) with crisp `1–2 px` penumbras (`Ref 3` rooftop donut & diner shadow; `Ref 5` & `Ref 6` chase shadows) and zero gap at tire contact patches (`Ref 1`, `Ref 2`).
   - Sunlit asphalt (`sRGB ~76–86`, `#4c4946`–`#58544e`) drops to `sRGB ~28–41` (`#1e1d1d`–`#292829`) inside cast shadows (**~2.0:1–2.6:1 sRGB / ~4.0:1–6.5:1 linear**).
2. **High Key-to-Fill Dimensional Form (`2.2:1–3.1:1` sRGB Across 90° Facets)**:
   - On the red hatchback (`Ref 1`, `Ref 5`), sunlit roof/hood planes read warm vermilion (`#d7442a`, `sRGB ~215,68,42`) while perpendicular shaded doors/hatches drop to rich maroon-umber (`#521e1a`–`#6c2a22`, `sRGB ~82,30,26`) with a crisp warm bevel highlight (`#e8603e`) on the beltline crease.
   - **Critical proof on white paint (`Ref 2`, `Ref 6`)**: Sunlit white cruiser hood/roof holds at creamy `#e8e4da`–`#ece9e0` (`sRGB ~234–238`, **never clipped `255`**), angled front bevels step down to `#a8a6a0` (`sRGB ~168`), and downward bumper undercuts read `#4c4a48` (`sRGB ~76`) — a **3.1:1 sRGB** hierarchy on white paint while black cruiser hoods (`Ref 6`) simultaneously separate `#444548` top from `#232325` vertical flank.
   - **Zero artificial camera-side fill (`Ref 4`)**: Looking into the low sun (`WELCOME TO DRY CRUMBS`), camera-facing barns and mesas sit genuinely in warm umber shadow (`sRGB 58–85`), lit only along sun-catching top rims.
3. **Warm/Cool Chromatic Architecture & Atmospheric Perspective**:
   - Warm golden-amber direct sunlight (`#ffd699`–`#ffe8c2`) pairs with desaturated cool-umber/slate shadows (`#3a3d47` / `#3d4859`).
   - Sky transitions from muted dusty sage-cerulean zenith (`#4d7696`–`#8b999c`) into warm sand-gold horizon haze (`#dfd0b4`–`#f2c185`) with directional solar Mie scatter (`Ref 1`, `Ref 4`) — never flat monochrome sepia and never electric cyan.
4. **Sculpted 1970s/80s Low-Poly Automotive Craftsmanship**:
   - Wide planted stance (`W:H ≈ 1.28–1.38`), `14°–18°` inward greenhouse tumblehome, prominent matte-anthracite fender flares with **100% sealed dark inner wheel wells** (zero sky/opposite-wheel see-through), deep-dish silver-lip rims with chunky dark radial tires, recessed `4–8 cm` dark grille cavities with round/quad headlamps, horizontal rear window louvers, segmented taillight bars, and smooth horizon-to-zenith sky reflection gradients on smoked glass.
   - Police cruisers (`Ref 1`, `Ref 2`, `Ref 6`) pair jet-black/navy noses & rear decks with crisp chalk-white doors & roofs and a roof-plinth rotary red beacon flanked by chrome pursuit lamps.
5. **Clean Matte Charcoal Roads & Intentional Roadside Composition**:
   - Roads (`Ref 1`–`Ref 6`) are calm matte charcoal-graphite (`roughness ~0.92`, zero wet/IBL smear) with continuous parallel **double-amber centerlines**, crisp **warm-ivory shoulder lines**, and subtle longitudinal tire-wear darkening.

### 1.2 Assumed Engine Techniques (Explicitly Distinguished from Visual Observations)
- Single shadow-casting directional sun with tight PCF shadow frustum, split-vertex flat/beveled normals, hemisphere/trilight ambient bounce, directional Mie fog inscattering, and single-pass filmic tone mapping. Reproducing a shader formula alone does not guarantee visual fidelity; rendered Golden-Scene pixel relationships govern acceptance.

---

## 2. Rejected v1/v2 Implementation Defects & Exact Technical Remediations

| Rejected Visual Symptom | Diagnosed Root Cause in v1/v2 Codebase | v3 Cinematic Cairo Remediation |
| :--- | :--- | :--- |
| **Uniformly bright surfaces & bleached white cars** | `useLegacyLights = true` (`×π`) + 4 unshadowed fill/point lights (`rimLight = 1.25`, `streetFillLight = 1.24`, `playerStreetLight = 3.8`, `playerSculptLight = 1.85`) + `cel-shader.js` clamping `wrappedEnvLight = 1.0` with `0.656` shadow floor. | Physically calibrated `useLegacyLights = false`; auxiliary unshadowed fill/point lights isolated off camera layer 0 (preserving CPU unit-test properties); energy-preserving `#DRIVE` facet shader holding 2.3:1–3.1:1 lit/shaded contrast and `sRGB ~236` white rolloff. |
| **Missing building shadows & blurry vehicle shadow pads** | Building roofs & window backs written to `solid` (`castShadow = false`) creating "hollow chimneys"; `cel-shader.js` erasing >90% of shadow attenuation; `radius = 2.8` mush + duplicate contact-pool decals. | Opaque building roof caps & structural massing cast solid shadows (`castShadow = true`); forward-biased `±68m` crisp PCF shadow frustum (`radius = 1.15`, `bias = -0.00018`); single tight under-chassis AO contact shadow. |
| **Blown-out white `Front camera Rendered RGB` with gray sky** | `frontCamera.far = 52m` clipped the `860m` sky dome to flat background while `uCelSensorClean = 1` exposed raw `×π` stacked lights + `playerSculptLight` 1.9m ahead of lens. | `frontCamera.far = 900m` reveals full sky dome, clouds, and horizon; calibrated physical sun + hemisphere illumination gives natural, unclipped RGB sensor frames. |
| **Double tone-mapping / bypassed filmic grade** | Presets defaulted to `color: "natural"` (`uFilmGrade = 0`); enabling `cinematic` ran `ACESFilmicToneMapping` into an 8-bit buffer and then applied a second S-curve + double shoulder. | Default `cinematic` single-pass filmic curve over linear `HalfFloatType` target (`NoToneMapping` during scene render into post target; calibrated `ACESFilmicToneMapping` only on direct un-posted sensor passes). |
| **2.5m horizontal road stripes & dark rectangular smudges** | World-space `(wx/2.5, wz/2.5)` road UVs tiled cross-carriageway wheel-ruts perpendicular to X-roads; `egypt-asphalt-repairs` stamped `1.36m × 10.2m` dark patches on `envMapIntensity = 0.24` tarmac. | Road-local `(t, s)` ribbon UVs align subtle wear bands longitudinally; `envMapIntensity = 0` matte charcoal tarmac; parallel double-amber centerlines + ivory edge lines; subtle scale-matched repairs. |
| **Blank stretched-brick shoeboxes & chalk-white block slabs** | `buildMetroProxy` beyond `62m` drew flat peephole boxes; 1 tile stretched across 36m towers; `0xf2e4cc` court slabs bleached to white. | Upgraded `buildMetroProxy` & `buildMetroSite` (`>= 9.5m` stepped parapets + penthouses/water-tanks/pergolas, recessed loggias, colonnades & awnings on all 4 faces); calm dressed sandstone courtyards with `116` interior palms & `240` Cairo traffic signals. |
| **Green pancake lollipop trees & cyan-blue distant peds** | `city-props-view.js` stacked 3 flat disks (`ry/rx = 0.19`) on cylinders; `MetroSilhouettes` tinted whole pedestrian bodies `0x1982c4`. | 2 sculpted 3D low-poly Cairo tree species (14-frond Date Palm & multi-clump dusty-olive polyhedral Nile Ficus); high-contrast Cairo wardrobe pedestrian silhouettes with grounded foot shadows. |
| **See-through wheel arches, matte-chalk traffic glass & civilian-colored Police SUVs** | Missing inner wheelhouse tubs on SUV/Microbus/Traffic; `satinShellMaterial` set dark glass to `roughness = 0.78`; `twoToneShell` sampled SUV roof rails (`max.y`) instead of body paint and floated lightbars 6.5cm in air. | Sealed dark inner wheel wells + `DoubleSide` shadow hulls + `0.72` 4-tire contact AO pads; 2-band diagonal `#DRIVE` sky-reflection glazing; faceted Cairo teal-striped Microbus; slate-navy Interceptor SUV & SWAT liveries + sleek roof-anchored pursuit beacons. |

---

## 3. Competing Golden-Scene Candidates (`DRIVE_CANDIDATES`)

| Parameter | `"cairo-golden-drive"` (**Flagship Default**) | `"zamalek-crisp-morning"` | `"mokattam-sunset-contra"` |
| :--- | :--- | :--- | :--- |
| **Sun Offset `[x, y, z]`** | `[112, 74, -36]` (`32.2°` canyon-clearing key + `11.2°` horizon sky orb) | `[-96, 68, -66]` (`29.5°` oblique morning key) | `[148, 35, -14]` (`13.3°` contra-jour boulevard sunset) |
| **`sunColor` / `sunIntensity`** | `0xffd89e` / `3.25` | `0xfff0d4` / `3.15` | `0xffbc74` / `3.35` |
| **`hemiSky` / `hemiGround` / `hemiInt`** | `0x9ab0bf` / `0x78624d` / `0.72` | `0x94bad8` / `0x706355` / `0.72` | `0x7d8896` / `0x634838` / `0.72` |
| **`shadowHex` (`uCelShadowColor`)** | `0x3c4250` (`±48m` street / `±195m` overhead PCF) | `0x333e4f` (`~2.6:1` sRGB facet split) | `0x382e3b` (`~2.9:1` sRGB facet split) |
| **Sky `zenith` → `horizon`** | `0x4a7596` → `0xeacfa6` (+ solar orb & Mie corona) | `0x2e6499` → `0xe3dac8` | `0x3b556e` → `0xf4c488` |
| **Fog (`color` / `near`–`far` / Mie)** | `0xe0d1b5` (`98m–490m`, Mie `0.48`) | `0xdad4c7` (`120m–560m`, Mie `0.32`) | `0xe3b888` (`80m–420m`, Mie `0.62`) |
| **Filmic Grade (`exp` / `con` / `sat` / `vig`)** | `0.98` / `1.12` / `0.94` / `0.18` | `0.96` / `1.14` / `0.96` / `0.16` | `1.00` / `1.15` / `0.92` / `0.19` |

---

## 4. Non-Negotiable Functional, Sensor-Isolation & Test Invariants

1. **Canonical City Gameplay Preservation**: Strictly visual remaster inside live Three.js Cairo (`metro`). Zero changes to `World` physics, collision bounds, traffic/pedestrian logic, pursuit mechanics, RL PPO networks/checkpoints/observations, or replay determinism.
2. **Strict Sensor & CV Camera Isolation**:
   - `visionCamera` and `frontCamera` render inside `withCleanSensorOverlays` with `setCelSensorCleanMode(true)` (`uCelSensorClean = 1.0`), `ACESFilmicToneMapping`, and `far = 900m` — outputting clean, ungraded, un-vignetted physical RGB frames for YOLOX-Tiny and inspection.
3. **Preserved Unit-Test Contracts**:
   - `CEL_PALETTE === DRIVE_PALETTE`, `CEL_UI_TOKENS === DRIVE_UI_TOKENS`, `DEFAULT_CINEMATIC_GRADE`, `CITY_CLEAR_CINEMATIC_GRADE`, `suvHeroBody === 0xdce4ee` (CPU properties intact), SUV 17 breakable parts & one-way privacy glazing (`color < 0.01` on CPU), King Long raycast sightlines, Unified Traffic `<= 5` meshes / non-indexed crash buffer pool / `door.r > 2 * glass.r`, and CSS `.pursuit-strobe` `<= 0.28` edge-bezel rules.

