# Asset attribution

## Active Grand Metro v5 RGB

The default `metro` world uses `cairo-dense-v1` (128 traffic vehicles and
280 pedestrians) with `cairo-flyover-v2`. Visual inputs are game renders, not
camera footage of actual vehicles or streets. Screen display presets are
separate from the 640×360 front RGB capture and its clean-overlay pass.

| Asset or detail | Provenance and use |
| --- | --- |
| Default `king-long-microbus` | Procedural geometry, interior and running gear in [`src/render/king-long-model.js`](../../src/render/king-long-model.js), not the retained `microbus.glb`. The code draws the stylized King Long oval emblem, `KING LONG` wordmark and `XMQ6520` badge locally. The modeling comments refer to photos as `Ref 1, 2, 3`; source URLs, authors and permissions for those reference photos are not recorded here. No imported photo texture is used for these marks. This records the representation, not trademark permission or a conclusion about infringement. |
| Selectable `jetour-t2` | Locally authored [`src/render/suv-model.js`](../../src/render/suv-model.js) with Jetour T2-inspired proportions and unbranded geometry; not the historical sports concept or sedan GLBs. |
| Moving and parked traffic, tuktuks and patrols | Authored in [`src/render/unified-traffic-model.js`](../../src/render/unified-traffic-model.js), with shared templates and distance proxies in `WorldView`; does not use traffic or tuktuk GLBs for the current City fleet. |
| Pedestrians | The detailed near rigs `man-polo`, `man-jacket`, `woman-shirt`, `woman-jacket` derive from [Microsoft Rocketbox](https://github.com/microsoft/Microsoft-Rocketbox) at `0943055db6ec570bcef9f2c8b41c9e5467c808f9`, copyright (c) 2020 Microsoft, [MIT notice](../../assets/source/rocketbox/LICENSE.md). In Metro, proxy and culling decisions are distance-dependent; not every person is a fully rendered rig in RGB. |
| Streets, buildings and atmosphere | Cairo-style facades, Arabic storefronts and street detail, road materials, terrain and sky are authored in `src/render/`; `solid-city-props-v1` accounts for the supported physical props. [Poly Haven Urban Alley 01](https://polyhaven.com/a/urban_alley_01), Andreas Mischok, CC0, `assets/lighting/urban_alley_01_1k.hdr`, supplies material lighting/reflections, not the visible sky. |
| Nearby market stall detail | [Fruit and Vegetable Stall](https://3dassets.dev/assets/indian-bazaar-street-and-temple-fruit-and-vegetable-st-280ccd20) by 3DAssets.dev, CC0 (`assets/models/props/market-produce.glb`); `WorldView` can stream it near the market, with fallback geometry. |

Model/data pins and control limits: [`docs/threejs/MODELS.md`](../../docs/threejs/MODELS.md).
Original asset licenses and conversion sources: [`assets/LICENSES.md`](../../assets/LICENSES.md).

## Retained assets outside the active RGB path

Historical files remain available for other scenes, fixtures, development or
redistribution with their notices: Khronos `player-concept.glb`, Quaternius
`quaternius-sedan.glb` and earlier animated people, 3DAssets.dev Road Car
Showroom traffic and tuktuk GLBs, the earlier Poly by Google `microbus.glb`,
Kenney kits, and the older standalone rooftop-water-tank and road JPGs. The
older road JPGs are Poly Haven [Asphalt 07](https://polyhaven.com/a/asphalt_07)
and [Concrete Pavement 02](https://polyhaven.com/a/concrete_pavement_02) by
Charlotte Baglioni (CC0); Metro v5 uses procedural road surfaces instead.
People GLBs from Rocketbox and the Urban Alley HDR are not archival-only.
Preview images and interface fonts below are not camera inference inputs.

### Illustrated driving preview — 2026-10-18

`frontend/illustrated-preview.js` contains original, code-drawn SVG artwork for
this project: a coral car, sketched city, trees and clouds. CSS animates the car,
wheels, road markings and clouds. No third-party illustration or GIF was imported.
It is explicitly labeled as an illustrated preview, never a native camera feed.
The artwork uses the project license and honors reduced-motion preferences.

### Softly interface fonts — 2026-10-18

The guided simulator uses locally hosted, unmodified Google Fonts distributions.
Both licenses were verified before importing the files; no font service is
contacted at runtime.

| Font / installed filename | Creator | Direct source | License | Use |
| --- | --- | --- | --- | --- |
| Outfit / `public/fonts/outfit-variable.ttf` | The Outfit Project Authors; Smartsheet Inc, Rodrigo Fuenzalida | https://raw.githubusercontent.com/google/fonts/main/ofl/outfit/Outfit%5Bwght%5D.ttf | SIL Open Font License 1.1; `public/fonts/OUTFIT-OFL.txt` | Guided interface, headings and controls |
| Reenie Beanie / `public/fonts/reenie-beanie.ttf` | James Grieshaber | https://raw.githubusercontent.com/google/fonts/main/ofl/reeniebeanie/ReenieBeanie.ttf | SIL Open Font License 1.1; `public/fonts/REENIE-BEANIE-OFL.txt` | Handwritten welcome emphasis |

The paper grain is a code-authored SVG turbulence filter in `frontend/mission.css`.
The retained native-frame asset below remains the original recorded simulator frame.

### Guided simulator preview — 2026-10-18

`native-preview.jpg` is a locally recorded CARLA Town10HD_Opt RGB frame, copied
unchanged from `run_b9151ef4243d4c1fa504b244f0d2ce3b/rgb/drivingCamera-26-581.jpg`
during the guided Dense Chaos verification. It was used as the opening's saved
preview before the illustrated follow-up and remains available for native-frame
UI fixtures. It is neither a live feed nor a generated street image.

### Dashboard fonts — 2026-10-08

Locally hosted Latin subsets for the shadcn dashboard; Arabic uses the system font fallback.

| Font / installed filename | Creator | Direct source | License | Use |
| --- | --- | --- | --- | --- |
| Geist / `public/fonts/geist-latin.woff2` | Vercel | https://fonts.gstatic.com/s/geist/v5/gyByhwUxId8gMEwcGFU.woff2 | SIL Open Font License 1.1; included in `public/fonts/GEIST-OFL.txt` | Interface typography and numbers |
| Fira Code / `public/fonts/fira-code-latin.woff2` | The Fira Code Project Authors | https://fonts.gstatic.com/s/firacode/v27/uU9NCBsR6Z2vfE9aq3bh3dSD.woff2 | SIL Open Font License 1.1; included in `public/fonts/FIRA-CODE-OFL.txt` | Telemetry, shortcuts, diagnostic output |

License texts verified against the Google Fonts `ofl/geist/OFL.txt` and `ofl/firacode/OFL.txt` distributions. Font files are unmodified subsets supplied by Google Fonts and require no external requests at runtime.

### Stage 1 asset notices

Stage 1 reused the repository's existing models. These roles describe that
historical version, not the current City RGB path.

| Asset / original filenames | Creator | Source | License | Historical use |
| --- | --- | --- | --- | --- |
| Car Kit 3.1: `sedan.glb`, `taxi.glb`, `suv.glb`, `van.glb`, `ambulance.glb`; `Textures/colormap.png` | Kenney | https://kenney.nl/assets/car-kit | CC0 1.0 | Player sedan and cloned traffic vehicles |
| City Kit Commercial 2.1: `building-a.glb`, `building-c.glb`, `building-h.glb`, `building-skyscraper-a.glb`; `Textures/colormap.png` | Kenney | https://kenney.nl/assets/city-kit-commercial | CC0 1.0 | Existing city buildings |
| City Kit Roads 2.1: `light-curved.glb`; `Textures/colormap.png` | Kenney | https://kenney.nl/assets/city-kit-roads | CC0 1.0, per existing repository attribution | Street lights |
| Blocky Characters 2.0: `character-a.glb` through `character-f.glb`; `Textures/texture-a.png` through `texture-f.png` | Kenney | https://kenney.nl/assets/blocky-characters | CC0 1.0 | Animated pedestrians |
| `auto-rickshaw.glb` | 3DAssets.dev | https://3dassets.dev/assets/indian-bazaar-street-and-temple-auto-rickshaw-51b91c47 | CC0 1.0, per existing repository attribution; not reverified in Stage 1 | Existing tuk-tuk traffic |
| `street-food-tuktuk.glb` | 3DAssets.dev | https://3dassets.dev/assets/street-food-market-and-food-trucks-street-food-tuk-tuk-a9641f44 | CC0 1.0, per existing repository attribution; not reverified in Stage 1 | Existing tuk-tuk traffic |

The Car Kit, Commercial City Kit and Blocky Characters source pages were checked on 2026-09-27. See also the original record: [`assets/LICENSES.md`](../../assets/LICENSES.md).

For any subsequent download, record its creator, direct source, verified license, original filenames, and use here before importing it. No Blender is required.

### Visual polish imports — 2026-09-28

The following source licenses were checked before downloading. Exact selected filenames and uses are recorded below as imports are selected.

- Quaternius, **Car** (Poly Pizza ID `unqqkULtRU`): https://poly.pizza/m/unqqkULtRU — CC0 1.0; downloaded GLB for player/traffic evaluation.
- Kenney, **Car Kit 3.1**: https://kenney.nl/assets/car-kit — CC0 1.0; archive `kenney_car-kit.zip`; additional vehicle silhouettes.
- Kenney, **Nature Kit**: https://kenney.nl/assets/nature-kit — CC0 1.0; palm/tree/plant models.
- Kenney, **City Kit Roads**: https://kenney.nl/assets/city-kit-roads — CC0 1.0; bins, barriers and road props.
- Kenney, **City Kit Commercial**: https://kenney.nl/assets/city-kit-commercial — CC0 1.0; additional facade variants.

#### Selected original files

- car-kit: `sedan-sports.glb`, `hatchback-sports.glb`, `delivery.glb`, `delivery-flat.glb`, `truck-flat.glb`, `suv-luxury.glb`, `wheel-racing.glb`, `box.glb`, `cone.glb`; installed under `assets/models/vehicles/`.
- city-kit-commercial: `building-b.glb`, `building-d.glb`, `building-e.glb`, `building-f.glb`, `building-g.glb`, `building-i.glb`, `building-j.glb`, `building-k.glb`, `building-l.glb`, `low-detail-building-a.glb`, `low-detail-building-c.glb`, `low-detail-building-wide-a.glb`, `detail-awning.glb`, `detail-awning-wide.glb`, `detail-parasol-a.glb`; installed under `assets/models/buildings/`.
- city-kit-roads: `dumpster.glb`, `construction-cone.glb`, `construction-barrier.glb`, `electricity-pole.glb`, `road-sign-stop.glb`, `light-square.glb`; installed under `assets/models/props/`.
- nature-kit: `tree_palmDetailedTall.glb`, `tree_palmBend.glb`, `tree_default.glb`, `plant_bushLarge.glb`; installed under `assets/models/vegetation/`.
- Quaternius original download: `Car by Quaternius - unqqkULtRU.glb`, renamed `quaternius-sedan.glb`. Used for the player vehicle. Paint/glass materials customized; wheel pivots and plate added in code. Source geometry retained.

#### Poly by Google additions

- **Motorcycle** by **Poly by Google**, https://poly.pizza/m/dse64pqMKAR, licensed under [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/). Original `Motorcycle by Poly by Google - dse64pqMKAR.glb`, installed as `assets/models/vehicles/motorcycle.glb`. Rescaled, paint adjusted, Kenney rider added.
- **Van** by **Poly by Google**, https://poly.pizza/m/aT_24cDaW1a, licensed under [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/). Original `Van by Poly by Google - aT_24cDaW1a.glb`, installed as `assets/models/vehicles/microbus.glb`. Rescaled, recolored with blue stripe, Arabic destination sign added.

Licenses verified on the individual model pages on 2026-09-28. Attribution and modification notices must travel with redistributed assets.

- Kenney **Furniture Kit 1.0**, https://kenney.nl/assets/furniture-kit — CC0 1.0 (verified 2026-09-28). Original `bench.glb`, `chair.glb`, `tableRound.glb`, `trashcan.glb`, `pottedPlant.glb`, extracted from `kenney_furniture-kit.zip` into `assets/models/furniture/`; reused as cafe and sidewalk props.


### Player sedan — October 2026

At this historical stage the player sedan was original procedural geometry in
`src/render/detailed-sedan.js` under the project MIT license. It replaced the
Quaternius sedan at the time. The earlier GLB and source credit remain; this
sedan is not the current player vehicle.
