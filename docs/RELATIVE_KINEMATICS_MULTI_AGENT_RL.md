# Mathematical Relative-Motion Representation & Multi-Agent Pursuit Control Architecture

## 1. Observed Failure Anatomy in Live `Chase -> 5 · Max`

Reproducing the exact live browser entry flow (`worlds.metro`, `KING_LONG_MICROBUS_ID` & default SUV, pre-roll `0s / 3s / 6s / 10s`, `street-pursuit-start` `level: 5, variant: "gta"`, `HIGH_TEMPO_CHASE_PROFILE`, `RELENTLESS_RAM_PURSUIT`) exposed four coupled mathematical defects in the first `1.0s–3.0s` of motion:

1. **Bi-Directional Stopping-Envelope Blindspot (`src/reinforcement/pursuit-shield.js`)**:
   - Previously, `direction = Math.abs(player.speed) > 0.1 ? Math.sign(player.speed) : candidate.gear`.
   - Whenever a low-speed contact bounced `player.speed` to `-0.27 m/s` while `candidate = { gear: 1, throttle: 0.95 }`, `direction` evaluated to `-1`, causing `inside(right, forward)` to inspect `forward <= 0` (behind the tail) and completely ignore pedestrians or stopped civilians `0.08 m` in front of the nose while accelerating forward over the `0.287 s` reaction window.
2. **360-Degree Static Nitro Suppression (`hasPedestrianNitroHazard` & Static Lead Cone)**:
   - Previously, `Math.hypot(right, forward) <= Math.max(14.0, reach + 4)` suppressed forward Nitro for pedestrians `15 m` *behind* the vehicle (`forward = -15 m`) where forward acceleration strictly increases separation ($\dot{d} > 0$), and static lane cones suppressed Nitro behind same-direction moving vehicles (`10–14 m/s`) while police rammers closed from `-5 m` behind at `16–20 m/s`, producing `500–1,225` ticks of suppressed Nitro under rear shoving.
3. **Zero Relative-Impact Energy & Sandwich Compression Cost in Rollout Search**:
   - Centerline `"route-guide"` and `"s-chicane:plan-trailbrake"` slowed down behind lane blockers at `12–21 m` (`t = 1.5 s`) or reversed via `allowV2JTurn` (`t = 2.0 s`) directly into a rear police interceptor closing at `14–20.1 m/s`, immediately sandwiching the ego vehicle between the stopped lead civilian and the rear interceptor.
4. **Permanent `revFailScans` Nose-Pin Catch-22**:
   - Once `revFailScans >= 3` latched during a momentary rear police touch, `revFailScans` could only reset if `movedM >= 0.28 m` in forward gear—which was physically impossible while nose-pinned `0.08 m` behind a stopped civilian car, even after the rear patrol drove away (`t = 4.5 s`), resulting in `phase: "busted"` at `13.7 m` in `default-boot-3s-bus`.

---

## 2. Ego-Relative 2D Rigid-Body & Velocity-Obstacle Formulation

### 2.1 Ego State & Friction-Circle Plant Dynamics
Let the ego state be $\mathbf{x}_e = (x, z, \psi, v, s_{\text{lat}}, \delta)$ with half-width $w_e$ and half-length $l_e$ from `playerVehicleDimensions(player)`, wheelbase $L_{\text{wb}}$, maximum steer angle $\delta_{\max}$, braking deceleration $a_{\text{brake}}$, base drive acceleration $a_{\text{drive}}$, plant Nitro acceleration multiplier $\mu_{\text{nitro}} = 1.72$ (`maxBoostSpeedMps = 38.5` for SUV; `KING_LONG_MICROBUS.nitroAccelerationMultiplier` for Microbus), and lateral tire grip $a_{\text{lat},\max} = \mu_{\text{lat}} g$.

Under control $\mathbf{u} = (\tilde{\delta}, \tau, b, g, \nu) \in [-1,1] \times [0,1] \times [0,1] \times \{-1, 1\} \times \{0, 1\}$:
- Progressive steering rate limit (`stepProgressivePursuitSteer`):
  $$\delta(t + \Delta t) = \operatorname{approach}\!\left(\delta(t),\; \operatorname{clamp}(\tilde{\delta}, -c(v), c(v)),\; r_\delta \Delta t\right)$$
- Longitudinal acceleration with Nitro & braking:
  $$a_{\text{long}}(\mathbf{x}_e, \mathbf{u}) = \begin{cases} -\operatorname{sign}(v)\, b\, a_{\text{brake}}, & b > 0 \\ g\, \tau\, a_{\text{drive}} \left(1 + \nu (\mu_{\text{nitro}} - 1) \mathbf{1}_{g=1}\right), & b = 0 \end{cases}$$
- Curvature & tire friction-circle feasibility:
  $$\kappa(\delta) = \frac{\tan(\delta\, \delta_{\max})}{L_{\text{wb}}}, \qquad v^2 |\kappa(\delta)| \le \sqrt{\max\!\left(0,\; (\mu_{\text{tire}} g)^2 - a_{\text{long}}^2\right)}$$
- World velocity including post-contact lateral slip $s_{\text{lat}}$:
  $$\dot{x} = v \sin\psi + s_{\text{lat}} \cos\psi, \qquad \dot{z} = v \cos\psi - s_{\text{lat}} \sin\psi, \qquad \dot{\psi} = v \kappa(\delta)$$

### 2.2 Bi-Directional Stopping Reachable Tube $\mathcal{T}_{\text{stop}}(\mathbf{x}_e, \mathbf{u})$
Over sensor/dispatch reaction window $t_{\text{react}} = (\Delta k_{\text{age}} + k_{\text{scan}})\Delta t + 0.12\text{ s}$ followed by full emergency braking ($b = 1, \nu = 0$):
- If $v_0 \cdot g < 0$ and $\tau > 0, b = 0$, the vehicle first slides in $\operatorname{sign}(v_0)$ for $t_{\text{zero}} = \min\!\left(t_{\text{react}}, \frac{|v_0|}{a_{\text{opp}}}\right)$ covering $d_{\text{back}} = \frac{v_0^2}{2 a_{\text{opp}}}$, and for $t_{\text{rem}} = \max(0, t_{\text{react}} - t_{\text{zero}})$ accelerates in direction $g$ to $v_1 = g \cdot a_{\text{launch}} t_{\text{rem}}$, requiring forward stopping reach $d_{\text{fwd}} = \frac{1}{2}|v_1| t_{\text{rem}} + \frac{v_1^2}{2 a_{\text{brake}}}$.
- Both lobes of $\mathcal{T}_{\text{stop}}$ are checked against every observed pedestrian, civilian vehicle, static prop, and road/curb boundary.

### 2.3 Relative Kinematics of Surrounding Bodies
Each tracked/scanned body $j \in \mathcal{O}$ (`pedestrian`, `civilian`, `police`, `static`) in the ego frame $(\mathbf{e}_{\text{right}}, \mathbf{e}_{\text{fwd}}) = ((\cos\psi, -\sin\psi), (\sin\psi, \cos\psi))$ has relative position $\mathbf{r}_j = (r_j, f_j)$ and absolute velocity $\mathbf{v}_j = (v_{j,x}, v_{j,z})$:
1. **Pedestrian Inviolable Reachable Disc**:
   $$\mathcal{R}_p(t) = \mathcal{B}\!\left(\mathbf{p}_p(0) + \mathbf{v}_p t,\; r_{\text{ped}} + \sigma_{\text{ped}} \min(t, 1.25)\right)$$
   Hard Control-Barrier invariant:
   $$\forall t \in [0, T_{\text{stop}}], \quad d_{\text{OBB}}\!\left(\mathcal{B}_{\text{ego}}(t),\, \mathcal{R}_p(t)\right) > 0 \quad (\text{strictly vetoed otherwise}).$$
2. **Civilian Dynamic Stopping & Comfort Barrier**:
   Along ego heading $\mathbf{e}_{\text{end}}$ at rollout horizon $T$, lead civilian longitudinal speed is $v_{c,\parallel} = \max(0, \mathbf{v}_c \cdot \mathbf{e}_{\text{end}})$, so required relative stopping gap is:
   $$d_{\text{req,civ}} = \frac{\max(0, v_e(T) - v_{c,\parallel})^2}{2 a_{\text{brake}}} + l_e + l_c + d_{\text{buf}}$$
   which accurately permits high-tempo cruising/passing behind moving traffic while forbidding nose-pinning behind stopped queues.
3. **Pursuer Intercept Vector, Impact Energy $E_{\text{impact}}$, and Sandwich Potential $\Phi_{\text{sand}}$**:
   For each police unit $q$, pursuit intercept acceleration bends $\mathbf{v}_q(t)$ toward $\mathbf{p}_e(t)$ bounded by patrol top speed. Along a rollout $\tau$:
   $$E_{\text{impact}}(\tau) = \sum_{q} \max_{t \in [0, T]} \mathbf{1}_{d_{\text{OBB}}(\mathbf{x}_e(t), \mathbf{x}_q(t)) \le d_{\text{touch}}} \cdot \|\mathbf{v}_q(t^-) - \mathbf{v}_e(t^-)\|^2$$
   $$\Phi_{\text{sand}}(\tau) = \max_{t \in [0, T]} \mathbf{1}_{\text{frontGap}(t) < 7.5\text{ m} \;\wedge\; \text{rearPursuerGap}(t) < 9.5\text{ m}} \cdot \frac{v_{\text{close,rear}}(t)}{\max(0.5, \text{frontGap}(t))}$$

---

## 3. Multi-Agent Specialist Architecture

1. **`PhysicsBarrierAgent` (`src/reinforcement/relative-kinematics.js`, `src/reinforcement/physics-barrier-agent.js`, `src/reinforcement/pursuit-shield.js`)**:
   - Deterministic kinematic viability verifier (`evaluatePhysicsBarrier`, `certifyActionWithPhysicsBarrier`, `inspectBrakingBarrier`, `guardDispatchAction`). Enforces bi-directional bounce-transition launch lobes (`hasLaunchLobe`), boosted actuator stopping sweeps, dead-reckoned scan origins across inter-scan ages `0..5`, hold-then-brake dominance barriers for pedestrians and verified crossing movers, and `NaN`/non-finite fail-closed safety.
2. **`TacticalNitroAgent` (`src/reinforcement/tactical-nitro-agent.js`)**:
   - Evaluates 360° relative threat urgency (`rearShoveImpactActive`, `rearTailgateActive`, `encirclementActive`, `openSprintActive`) and directional steered-trajectory Nitro viability (`isSteeredNitroCorridorViable`, `reserveNitroTurnGrip`, `decideTacticalNitro`) without mutating vetoed throttle inputs. Fires Nitro decisively under rear tailgating/shoving and encirclements whenever charge, tire friction-circle grip, steered pedestrian/civilian/static clearance, and `guardDispatchAction` certification hold.
3. **`ModelGuidedSearchAgent` & `TacticalDecisionModel` (`src/reinforcement/model-guided-search.js`, `hybrid-escape-planner.js`, `pako-smart-escape.js`)**:
   - Assists PPO (`preservesPpoSteering` + `+11.5` collision-free model-preservation bonus, `32.6%` preserved share on 12-case `Chase -> 5 · Max`) while scoring sub-stepped OBB pursuer impact risk, front-rear sandwich risk, oncoming high-speed terminal stopping headroom (`civProjMps < -1.5`), and head-on interceptor sidesteps, and auto-clearing `revFailScans` after `54` ticks or `>= 1.35 m` rear opening.
4. **No-Touch / Self-Damage PPO Training Pipeline (`tools/train-ai-survive-ppo.mjs`, `src/reinforcement/gta-pursuit-env.js`, `public/threejs/pako-chase-ppo.json`)**:
   - Multi-worker BC + PPO GAE pipeline supporting explicit hull-damage, patrol-contact, and `< 1.8 m` vehicle-proximity penalties plus Nitro separation rewards while strictly filtering BC warm-start demonstrations to forward gear (`gear === 1`). Comparing candidate `305c7d2e...` against incumbent `4383457b...` across the 12-case `Chase -> 5 · Max` benchmark showed incumbent `4383457b...` remained strictly safer (`0` busted, `0` civilian hits, `36.4%` rear-threat Nitro ratio vs `2` busted, `2` civilian hits, `18.0%` on `305c7d2e...`), so `4383457b...` is retained in `public/threejs/pako-chase-ppo.json`.
