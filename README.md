# Apex Oval

A stock-car racing simulator that runs in a browser tab. Real tyre, aero and
drivetrain physics; a full field of AI that races you rather than following a
rail; and live online rooms.

**Play:** https://apex-oval.netlify.app

> Original circuits, teams and liveries throughout. Not affiliated with, or
> endorsed by, NASCAR or any real racing series.

---

## What's actually simulated

This is the part worth reading. The car is not a kinematic body with a turn
rate — it is four tyre contact patches, two axle rotational states, and an
engine, integrated at a fixed 120 Hz.

- **Pacejka-style tyre model per wheel.** Slip angle and slip ratio feed a
  combined-slip magic formula on the friction ellipse.
- **Load sensitivity.** Peak grip falls as a tyre is pressed harder, which is
  what makes weight transfer *cost* you something. Without it a banked corner has
  no grip-limited speed at all — friction grows faster than demand and the limit
  runs away to infinity.
- **Weight transfer** longitudinally and laterally, split by roll stiffness, with
  cross weight (wedge) and rear roll centre (track bar) as real setup knobs.
- **Banked-surface normal load.** On 31° banking the road's normal tilts toward
  the inside, so cornering acceleration presses the car *into* the track. That is
  why a superspeedway is flat out.
- **Wheel inertia.** Both axles have real rotational states, so wheelspin on exit
  and lockup under braking emerge rather than being faked.
- **Tyre temperature and wear.** Grip is a parabola around an optimum window;
  slip energy heats and wears, airflow cools.
- **Pack aerodynamics** — the signature oval mechanic, modelled explicitly:
  - *draft*: a car in the wake loses drag, so a train runs faster than a lone car
  - *loose in traffic*: the follower also loses front downforce and washes out
  - *aero push*: the **leader** loses **rear** downforce when someone is on its
    bumper, which is where the bump-and-run comes from
  - *side draft* off the spoiler when alongside
- **Contact** via separating-axis tests with proper angular impulses, so a hit on
  the left rear spins you and a square nudge just shoves you along.

Fuel burn, damage, pit road with a speed limiter, cautions, and a race director
running flags and standings sit on top.

### Tracks

Each circuit is a closed centreline resampled to a uniform arc-length polyline.
Everything addresses the world in `(s, t)` — distance along, offset across — so
lap timing, standings, AI lines, wall limits and the minimap all fall out of one
model. Banking is derived from smoothed curvature so it eases in before the
corner the way a real transition does, and control points are scaled so the
length quoted in the UI is the length you actually drive.

| Circuit | Length | Banking | Character |
| --- | --- | --- | --- |
| Cascade Superspeedway | 4.28 km | 31° | Restrictor plate, pack racing |
| Ironwood Motor Speedway | 2.41 km | 24° | Classic intermediate |
| Harlow Short Track | 0.86 km | 14° | Half-mile bullring |
| Verdant Valley Roval | 3.60 km | mixed | Infield road course |

### No binary assets

Every texture is drawn to a canvas at boot, every mesh is generated from code,
and the V8 is synthesised from its firing frequency rather than sampled. The
repository is entirely text, the game loads in about a second, and there is
nothing to license.

## Online

Rooms are joined with a four-character code over Supabase Realtime broadcast.
Each client simulates its own car and broadcasts state at 20 Hz; peers are
rendered with a 110 ms interpolation delay and short-window extrapolation.

This is a relay, not an authoritative server — which is a deliberate trade. Your
own car is never rewound or corrected under you, so the driving stays crisp;
the cost is that contact between players is advisory (you see your bump, they
see theirs). For a browser game with no game server to pay for, that is the
right side of the trade to be on.

Empty grid slots fill with AI, so a two-player room is still a race.

## Running it

```bash
npm install
npm run dev
```

| Script | What it does |
| --- | --- |
| `npm run dev` | Vite dev server |
| `npm run build` | Typecheck, then production build |
| `npm run typecheck` | Types only |
| `npm run simcheck` | **Headless physics harness** |

`simcheck` runs whole races with no renderer and reports lap times, top and
corner speeds, peak lateral g, tyre wear, fuel burn and a hard check for
non-finite state. It is far faster than validating handling by driving it, and
it is what the AI speed profile is calibrated against:

```bash
npm run simcheck              # all four circuits
npm run simcheck -- cascade 12
```

## Controls

| | |
| --- | --- |
| Throttle / brake | `W` `S`, arrows, or gamepad triggers |
| Steer | `A` `D`, arrows, or left stick |
| Shift up / down | `E` `Q` (automatic by default) |
| Camera | `C` — chase, bumper, cockpit, TV |
| Pit this time by | `P` |
| Recover car | `R` |
| Pause | `Esc` |

Driving aids (ABS, traction control, stability, auto gearbox) are all optional;
laps set with any of them enabled are flagged on the leaderboards.

## Stack

TypeScript, Vite, Three.js for rendering, a hand-written physics core (no
physics library — racing feel needs a purpose-built tyre model), Web Audio for
sound, Supabase for Realtime rooms and lap records, Netlify for hosting.

`PROMPT.md` is the specification this repository was built from.

## Configuration

The Supabase publishable key is committed on purpose: it is designed to ship in
client code, every table is guarded by row-level security, and column
constraints do the validation. To point a fork at your own project, set
`VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` and apply
`supabase/migrations/`.
