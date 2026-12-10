# YA RAB OSTORHA — Egyptian Cinematic World & Automotive Neo-Noir Art Bible

## 1. Creative Vision
**Target Aesthetic:** *Cinematic Egyptian Urban Realism × Gritty Automotive Neo-Noir × Atmospheric Street Racing × Stylized-Realistic 3D.*

Ya Rab Ostorha is transformed from a flat low-poly driving-simulator testbed into an interactive Egyptian crime-and-automotive film set across a dense, interconnected Greater Cairo & Giza metropolis.

### Hero Atmosphere — 2:00 AM Greater Cairo After Intermittent Rain
- **Low-key urban cinema, never underexposed:** Warm 3000K halogen headlights and 2000–2200K sodium streetlamps carve pools of light across damp, aggregate-broken asphalt while humid slate-blue night sky (`#182438`) and subtle horizon mist preserve distant silhouettes and street readability.
- **Grounded Egyptian materiality:** Aged concrete frames, dusty Mokattam limestone, weathered Khedivial lime plaster, shuttered corrugated steel shops (`صاج`), exposed red-brick (`طوب أحمر`) infill with rebar starters (`أشاير حديد`) strictly in popular/industrial quarters, rooftop black polyethylene & galvanized water tanks, satellite dishes, and sagging overhead electrical cable bundles.
- **Fragmented wet-street reflections:** Asphalt uses dual-roughness aggregate + water-film BRDFs (`r ∈ [0.14, 0.58]`, never `0.0` mirror) reflecting warm amber lamps, emerald 24h pharmacy crosses (`صيدلية الشفاء`), fluorescent shopfronts, and restrained (<4%) magenta juice/kiosk accents.
- **First-class Daylight & Dusk:** Stylized-realistic sunlit Cairo (`cairo-golden-drive`, `zamalek-crisp-morning`, `mokattam-sunset-contra`) and damp twilight (`giza-dusk-damp`) share the same architectural, automotive, and material foundation without cel bands or cartoon ink outlines.

### Prohibited Visual Directions
1. Zero anime cel shading, quantized toon ramps, or heavy black outlines.
2. Zero American highway double-orange centerlines — Cairo avenues use weathered white/ivory lane dashes and alternating black/white or yellow/black painted concrete curbs.
3. Zero uniform cardboard proxy apartment boxes or empty concrete courtyard pads.
4. Zero orientalist desert clichés (sand dunes across downtown streets, onion domes, pyramids next to Tahrir, fake disconnected Arabic glyphs, or cyberpunk neon overload).
5. Zero mirror-glossy `0.0` roughness roads, excessive bloom veils, or pitch-black unreadable streets.

---

## 2. Eight Interconnected Greater Cairo & Giza Neighborhoods
The `[-520..420] × [-420..360]` metropolis is partitioned into 12 half-open tiles covering 733,200 m² with **zero gaps and zero overlaps** across 8 culturally distinct districts:

| ID | Arabic Name | Urban Identity & Typology | Brick / Rebar Rule | Signature Lighting & Landmarks |
|---|---|---|---|---|
| `tahrir-plaza` | ميدان التحرير – وسط البلد | Civic hub, Khedivial stone & modernist blocks, metro entrance | **Forbidden (`0%`)** | Mixed HPS 2200K & LED 4000K, kiosks, pharmacies |
| `qasr-west` | كورنيش قصر النيل | Nile Corniche, bronze-lion truss bridgehead, high-rise hotels | **Forbidden (`0%`)** | LED 5000K/3000K masts, **Cairo Tower** & **Nile Bridge** |
| `talaat-corridor` | محور طلعت حرب الخديوي | Commercial Khedivial arcades, midnight cinemas, literary cafés | **Forbidden (`0%`)** | Warm tungsten vitrines, cinema marquee, emerald pharmacy |
| `historic-quarter` | حارة النور *(Golden Neighborhood)* | Narrow 3.6–6.4 m shaabi residential & market alleys | **Allowed (`42%` / `55%`)** | HPS 2000K/2200K sodium, bakery embers, alley string lights |
| `khan-bazaar` | سوق خان الخليلي والأزهر | Traditional souq, ablaq masonry, mashrabiya accents, wholesale sheds | **Allowed (`24%` / `30%`)** | Warm bare bulbs under market tarps, spice & sweet shops |
| `ramses-approach` | ميدان رمسيس ومحيط المحطة | Elevated Ramses Flyover, `موقف الميكروباص` terminal, station | **Allowed (`22%` / `34%`)** | Metal-halide 4200K terminal floods & sodium underpass |
| `garden-south` | جاردن سيتي والمنيرة | Tree-lined early-20th-century villas, embassies & teaching hospital | **Forbidden (`0%`)** | Warm filtered HPS 2200K through dense ficus canopies |
| `citadel-approach` | حي الحرفيين وسفح القلعة | Mechanic workshops (`ميدان الورش`), tyre/body bays & limestone ridge | **Allowed (`36%` / `48%`)** | Workshop tungsten, weld flashes, **Saladin Citadel & Mosque** |

---

## 3. Competing 2 AM Rainy Night Candidates (Section 20 Shootout)
Three mathematically distinct shader/lighting/post-grade candidates are implemented and evaluated on identical Golden Neighborhood camera views:
- **Candidate A (`cairo-noir-rain-2am` — Selected Hero Default):** Balanced 2200K sodium + `#182438` humid slate sky bounce, isotropic GGX dual-roughness wet asphalt (`0.14–0.58`), fragmented storefront lobes, 4-step bounded lamp haze, and opened ACES shadow toe preserving 100% pedestrian & curb readability.
- **Candidate B (`giza-sodium-downpour`):** High-contrast 1950K sodium street-racing downpour with lane-anisotropic GGX wet road stretch (`2.6×`), denser rain streaks, stronger headlight haze cones, and warm amber-copper split grade.
- **Candidate C (`downtown-wet-cinema`):** Crisp 2900K urban thriller with Beckmann puddle-core speculars, higher cool-fluorescent/warm-tungsten separation, and neutral-cool shadow toe.

---

## 4. Automotive, Audio, UI & AI-Protection Standards
- **Egyptian Vehicle Fleet:** Player SUV (satin-metallic clearcoat + warm 3000K headlight road beams + brake bounce), King Long Microbus (`شبكة سقف` roof rack + livery stripe + interior seats), authentic 3-wheel Bajaj-style Egyptian Tuk-Tuk (centered single front fork/fender, vinyl canopy, open sides, warm LED dots), Greater Cairo White-with-Black-Band & Alexandria Yellow-Orange Taxis (`أجرة / TAXI` roof sign), `ربع نقل` Pickups (wooden/steel stake racks & tarps), Delivery Motorcycles, Older boxy vs Modern Sedans, and `شرطة` Police cruisers — all sporting Egyptian `مصر` blue-header license plates and watertight wheelhouse seals within `< 1,450` triangles per traffic shell.
- **Procedural Spatial Soundscape:** Single-context WebAudio mixer (`EgyptianCityAudio` + `PursuitAudio`) with 5 independent category faders (Master, Rain & Ambience, Engines & Tires, Traffic & Horns, Pursuit), synthesizing roof/pavement rain, speed-scaled wet tire spray & puddle splashes, SUV/Microbus diesel vs Tuk-Tuk 2T/4T chatter, polite queue-gated Egyptian horns (`بيب بيب`), subtle ahwa/workshop bed, and driver-cabin low-pass muffling (`860 Hz`).
- **Bilingual Charcoal-Amber UI:** Dark industrial charcoal surfaces (`#141312`), amber automotive instrumentation (`#eba438`), live Arabic/English district & street telemetry on Topbar, HUD, Phone (19 Cairo destinations), and Minimap, with zero hidden AI/RL/CV controls.
- **Zero-Regression AI/CV Protection:** `withCleanSensorOverlays(..., { sensorClean: true })` switches `visionCamera` to clean daylight observation lighting (`uCelSensorClean = 1.0`, zero rain/haze/night-fog/post-grade), keeping YOLOX-Tiny pixel detection, 10 Hz `PursuitScanner`, `World` physics, and allowlisted `pako-chase-ppo.json` 100% deterministic.
