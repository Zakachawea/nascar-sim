# Build Prompt — "Apex Oval": a AAA-feel stock-car racing simulator in the browser

This is the specification prompt that drives this repository. It is written to be handed to a
capable coding agent (or a human team) and executed end to end. It is deliberately opinionated:
every number below is a real engineering target, not a vibe.

---

## 1. One-line brief

> Build an online NASCAR-style stock-car racing simulator that runs at 60 fps in a browser tab,
> with a genuine tyre/aero/drivetrain physics model, console-quality rendering, a full field of
> AI drivers that race you rather than follow a rail, and live wheel-to-wheel multiplayer.

Non-negotiables: **real physics**, **good graphics**, **it must feel like a shipped racing game** —
menus, HUD, session flow, audio, results, persistence. No placeholder screens, no "TODO" UI.

## 2. Legal / branding constraint

NASCAR, its series names, team liveries, sponsor marks and driver likenesses are protected
trademarks. This project ships **original branding only**: the series is *Apex Oval Series*, the
tracks are original circuits built to real-world oval archetypes, and every car, sponsor and
driver name is invented. Do not reproduce real marks anywhere in code, art or copy.

## 3. Technology

| Concern | Choice | Why |
| --- | --- | --- |
| Language | TypeScript, strict | The physics is the hard part; types keep it honest |
| Bundler | Vite | Fast HMR, trivial static output |
| Rendering | Three.js (WebGL2) | Mature, no asset pipeline needed |
| Physics | **Hand-written**, no physics library | Racing feel needs a purpose-built tyre model; generic rigid-body engines give mushy, wrong-feeling cars |
| Art | **100% procedural** — no binary assets | Repo stays text-only; instant load; nothing to license |
| Audio | Web Audio synthesis | A synthesised V8 beats a looping sample and costs zero bytes |
| Netcode | Supabase Realtime broadcast | Hosted WebSocket relay; no game server to run |
| Persistence | Supabase Postgres + RLS | Lap records, ghosts, driver profiles |
| Hosting | Netlify static | The whole game is a static bundle |

**No binary assets in the repo.** Every texture is drawn to a `<canvas>` at boot, every mesh is
generated from code, every sound is oscillators and noise. This is a hard rule — it is what makes
the game load in under two seconds and the repository diffable.

## 4. Physics model — the part that must be right

Simulate at a **fixed 120 Hz** with an inner substep for wheel dynamics; decouple from render rate
with an accumulator. Never integrate physics on a variable frame time.

### 4.1 Chassis
Planar 3-DOF body (longitudinal `u`, lateral `v`, yaw rate `r`) plus kinematic roll/pitch for the
camera and body animation. Track-relative elevation comes from banking, not from a suspension
solver.

Reference car (Cup-style stock car):

```
mass (dry, with driver)   1540 kg        wheelbase        2.79 m
fuel capacity             75 L           track width      1.55 m
CG height                 0.48 m         weight dist      52% front
yaw inertia               2100 kg·m²     wheel radius     0.36 m
```

### 4.2 Tyres — Pacejka Magic Formula
Per wheel, not per axle. Four independent contact patches, each with its own load, slip and
temperature.

```
Fy = Dy · sin(Cy · atan(By·α − Ey·(By·α − atan(By·α))))
Fx = Dx · sin(Cx · atan(Bx·κ − Ex·(Bx·κ − atan(Bx·κ))))
```

- Slip angle `α` from the wheel's own velocity vector including yaw-rate contribution
  (`v ± r·halfTrack`, `u ± r·b`), steer angle subtracted on the front axle.
- Slip ratio `κ = (ω·R − u_wheel) / max(|u_wheel|, 1.0)`; the floor keeps it finite at rest.
- **Load sensitivity**: peak friction falls as load rises (`D = μ·Fz·(1 − k·Fz/Fz0)`). This is what
  makes weight transfer matter and what makes a car go loose on corner exit.
- **Combined slip** via the friction ellipse: scale `Fx`/`Fy` so the resultant never exceeds the
  circle radius, biased by which slip dominates.
- **Temperature**: grip is a parabola around an optimum window; slip energy heats, airflow cools.
- **Wear**: accumulated slip energy erodes peak grip by up to ~12% over a full fuel run.

### 4.3 Load transfer
```
Fz_front_static = m·g·(1 − wd),  Fz_rear_static = m·g·wd
longitudinal   ΔFz = m·ax·hcg / wheelbase
lateral        ΔFz = m·ay·hcg / trackWidth      (split by roll stiffness distribution)
aero           Fz += ½·ρ·ClA·v²  split front/rear
banking        the normal direction tilts by the bank angle β, so cornering load and available
               grip both rise with sin/cos(β) — this is why a 24° banked corner is flat out
```

### 4.4 Drivetrain
Torque curve sampled at 500 rpm intervals, 4-speed gearbox + final drive, rev limiter with
ignition cut. Lumped rear-axle rotational inertia driven by engine torque minus tyre reaction —
this produces real **wheelspin** on exit and real **lockup** under braking, both of which the
driver must manage. Brake torque split front/rear with adjustable bias.

### 4.5 Aerodynamics — the NASCAR-specific part
This is what makes pack racing feel like pack racing, and it must be modelled explicitly:

- **Drag** `½·ρ·CdA·v²`, and **downforce** `½·ρ·ClA·v²` split front/rear.
- **Drafting**: a car in the wake of another loses drag on a curve that falls off with longitudinal
  gap and lateral offset. Two cars nose-to-tail are faster than either alone.
- **Loose in traffic**: the trailing car also loses *front* downforce, so it understeers into the
  corner — you cannot simply follow someone through a turn.
- **Aero push**: the *leading* car loses **rear** downforce when a car is on its bumper, so the
  attacker makes the defender loose. This is the mechanic that produces bump-and-run.
- **Side draft**: a car alongside and slightly ahead pulls air off the other's spoiler.

### 4.6 Contact
Cars are oriented boxes. Broad-phase by sorting on track distance `s`; narrow-phase SAT; resolve
with a normal impulse plus tangential scrub. Contact costs speed, adds damage, and damage adds
drag, removes downforce and pulls the steering. Wall contact is the same with a much harder
restitution and a bigger damage multiplier.

## 5. Track model

Tracks are **closed centrelines** defined by control points, resampled to a uniform arc-length
polyline. Everything in the game addresses the world in `(s, t)` — distance along the centreline
and signed lateral offset — which makes lap timing, standings, AI lines, wall limits and the
minimap all trivial.

- Curvature is computed numerically from the resampled heading and smoothed, which gives free
  corner-entry spirals rather than the instant curvature step you get from arc-and-straight
  construction.
- **Banking** is derived from smoothed curvature and eased in ahead of the corner. Surface height
  at lateral offset `t` is `t·sin(β)` — the outside wall is genuinely metres above the apron.
- Grip zones by lateral position: racing surface → apron (reduced) → grass (heavily reduced).
- World→`(s,t)` lookup is an incremental local search from each car's previous sample index, so it
  is O(1) per car per tick.

Ship at least four tracks spanning the real archetypes:

| Track | Length | Banking | Character |
| --- | --- | --- | --- |
| Cascade Superspeedway | 4.28 km | 31° | Flat out, pack racing, the draft decides it |
| Ironwood Motor Speedway | 2.41 km | 24° | Classic intermediate, two grooves |
| Harlow Short Track | 0.86 km | 14° | Half-mile bullring, brake-and-turn, contact |
| Verdant Valley Roval | 3.60 km | mixed | Infield road course, braking zones, shifting |

## 6. AI

The field must **race**, not follow a spline.

- Target speed from `sqrt(μ_eff · g_eff · R)` including banking, scaled per driver by an aggression
  and a skill coefficient.
- Pure-pursuit steering to a speed-scaled lookahead point, with a PID trim.
- Lane selection: each AI holds a preferred groove, and evaluates overtakes by closing rate, gap
  and available room; commits to inside or outside and defends when attacked.
- Draft awareness: line up behind a car on the straight, pull out to pass with the run.
- Per-driver personality: skill, aggression, consistency, patience — and mistakes. AI should
  occasionally get loose, run the apron, or misjudge a gap.
- **No rubber-banding.** If you are faster you should drive away; if you are slower you get lapped.

## 7. Race director

Practice → Qualifying → Race, or jump straight into a Quick Race.

- Lap counting by `s` wrap, standings by `(laps, s)`, live gap/interval computation.
- Flags: green, yellow (caution when a car spins or wrecks — field bunches behind the pace car),
  white, checkered. Debris cautions optional.
- Pit road: speed limit enforced with a penalty, fuel and tyre service, chassis adjustments
  (wedge/track bar) that actually change the handling model.
- Fuel and tyre strategy must be a real decision: a full fuel run should cost enough lap time that
  short-pitting is a live option.

## 8. Rendering targets

- ACES filmic tone mapping, sRGB output, physically-lit PBR materials.
- Procedural sky with a sun that drives a real directional light and a tight shadow frustum that
  follows the player.
- Procedurally generated asphalt, with aggregate noise, seams, racing-groove darkening and skid
  marks; painted lines and a checkered start/finish.
- Full environment: SAFER wall, catchfence, grandstands with an instanced crowd, infield, garages,
  pit road, light towers.
- Cars built from extruded profiles with a livery system: base colour, stripes, canvas-drawn door
  and roof numbers, invented sponsor marks. Glass, tyres and metal all get their own materials.
- Post: bloom, SMAA, speed-driven radial blur, vignette, subtle chromatic aberration.
- Cameras: bumper, cockpit, chase, TV/broadcast. Camera shake tied to real chassis accelerations.
- **Quality presets** (Low → Ultra) controlling shadows, post, crowd density, car LOD and field
  size, so the game runs on an integrated GPU and shines on a discrete one.

## 9. Audio

Synthesised, no samples. V8 firing frequency from rpm with harmonic stack, throttle-driven
filter and gain, overrun crackle on lift, rev-limiter chop. Layered: tyre scrub from slip, wind
from speed, draft rumble when close, impact thuds on contact. Nearby AI cars get their own
pitched, panned voices.

## 10. Online

- **Rooms** via Supabase Realtime broadcast, joined with a 4-character code. Presence drives the
  lobby roster.
- Each client broadcasts its own car state at ~20 Hz; peers render remote cars with interpolation
  and short-window extrapolation to hide jitter. Remote cars are visually solid but not
  authoritative over your own physics — this keeps the drive feeling crisp on a relay topology.
- Host owns the countdown and session state.
- Empty grid slots fill with AI so a two-player room is still a race.
- **Leaderboards**: per-track lap records in Postgres, RLS-guarded, with sanity constraints on
  submitted times.

## 11. Definition of done

- [ ] 60 fps with a 24-car field on a mid-range laptop at 1080p
- [ ] The car is controllable on a gamepad or keyboard and *communicates grip* — you can feel the
      rear go away before it goes away
- [ ] Physics is frame-rate independent and deterministic for a given input stream
- [ ] AI can be raced side by side for a full lap without either car behaving like a wall
- [ ] The draft measurably works: a two-car train laps faster than a lone car
- [ ] A stranger can open the URL, understand the menu, and be racing in under 15 seconds
- [ ] Two browsers in a room see each other in the right place at the right time
- [ ] Nothing in the repository is a binary asset
- [ ] Deployed on Netlify from a public GitHub repository
