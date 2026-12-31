# FYE

FYE is a local-first elemental casting stage with a game in it. The ritual ground poses a problem —
waystones to reach, hazards to avoid — and you solve it with one drawn line. Your line is your own: four players
solve the same layout four different ways, and every one of them is right.

Nothing in the runtime sends camera frames, hand landmarks, drawn lines, settings or progress to a server. The
only backend is a fixed world catalog and static asset host; it stores no player input or play history.

## Run it

```sh
npm install
npm run dev
```

## The loop

Press **Begin a Rite**. A layout lights on the ground and a faint line runs from the caster to the first
waystone — that is the entire tutorial, and it never appears again after your first solve.

Draw a line that reaches every waystone without clipping a hazard. The Ward answers in proportion: a stone lights
for each line you solve, and a stone may honestly stay dark. You get three attempts per line, the accept rings
quietly widen each time you miss, and a Rite always ends.

**The elements are tools, not skins.** Fire is the only one that crosses a hazard unaided. Wind answers lift
quickest, water needs a deliberate rise, and stone resists lift and rewards drawing around. The elements offered
on a line are hard constraints: an unoffered element is not a valid answer.

Layouts are generated from a seed, so the daily Rite is the same for everyone who opens it, with no account and
no server.

## Casting with your hands

Press **Hand mode** and grant the camera where you want natural hand control; the mirror and the landmark overlay
are drawn in this tab and nothing is recorded or sent. Hand mode is optional everywhere it is available.

The tracker boots disengaged. Hold an open palm until the ring fills to wake it, pinch thumb to finger to draw,
and lower your hand to rest.

**The shared height axis is lift.** Raise your hand mid-stroke, hold **Shift** while drawing, or slide a second
finger upward on touch; the line leaves the ground through the same input channel in every case. Finger spread
widens a hand cast. Fire crosses unaided, wind and water can be lifted across, and stone usually has to be drawn
around a hazard. Nothing is gated behind a camera.

If the camera is refused, unavailable, or the tracker cannot keep pace, casting falls back to pointer or touch
with the same rules. Mobile is touch-first and does not require a camera.

## Controls

- **Draw** with mouse, touch, or a pinched hand.
- **1–4** choose an offered element, **Q/E** cycle. Choosing works mid-stroke.
- **Shift** lifts a keyboard/mouse stroke; a second upward-sliding finger lifts a touch stroke.
- **Cast** fires a demonstration along a fixed path.
- **Ride a path** sends the caster along your next stroke on the air scooter instead of casting it.
- **G** editor · **P** pause · **C** clear · **H** help · **T** seat the caster · **M** arm the ride.
- **Escape** closes any panel.

Open **Workshop** for local presets and per-element dials. Browser storage holds only your element, your dials,
how far onboarding got, and which layouts you have solved. If the browser is not keeping site data, the Workshop
says so.

## Tests

```sh
npm test
```

Source-text contract tests, no browser required. Beyond the usual, they assert that nothing under `src/` or `app/`
can reach the network, that only two designated modules touch storage, that game rules stay out of reach of any
cosmetic preset, that every generated layout is solvable, and that the hand's lift is summed everywhere it has to
be.

## Prototype gate

Before a production promotion, five people must play the core loop in person. This cannot be passed by automated
checks; use [PROTOTYPE_GATE.md](./PROTOTYPE_GATE.md) to record the sessions and review them before release.

## Local assets and attribution

The code foundation comes from [AvatarCastingAbilitiesThreeJS](https://github.com/achrefelouafi/AvatarCastingAbilitiesThreeJS),
whose source is MIT licensed. Ideas for targeting, hit resolution and the hand-tracking state machine were read
from its two siblings, [LinearAbiltyCastingExtendedThreeJS](https://github.com/achrefelouafi/LinearAbiltyCastingExtendedThreeJS)
and [HandCastAbilityThreeJS](https://github.com/achrefelouafi/HandCastAbilityThreeJS), both MIT,
Copyright (c) 2026 mohamedachrefelouafi. See `THIRD_PARTY_NOTICES.md`.

The upstream `Standing Idle.fbx` is retained outside the deployed bundle in `asset-sources/` as input to the
offline motion-pack pipeline. The runtime ships the derived `caster-motion.glb` and a procedural sky probe; the
unverified HDR is no longer deployed. The project owner confirmed redistribution rights for FYE on 2026-09-21,
but independent provenance review remains a release requirement. Keep notices intact; any replacement asset needs
the same distribution-rights review. See section 13 of `update.md`.

## Deployment

`npm run build` produces a Cloudflare Worker bundle with Sites metadata. The dev Worker has a small D1 catalog
for fixed World Labs job state and approved world metadata. `WORLD_LABS_API_KEY` and
`FYE_WORLD_OPERATOR_TOKEN` are Cloudflare secrets only; no player request can create a world.
Apply catalog migrations with `npx wrangler d1 migrations apply fye-world-catalog-dev --remote --config d1.wrangler.jsonc`.

`npm run deploy:dev` deploys the current tested build to `https://dev.avatar.wzrd.tech` through the separate
`fye-dev` Worker. It never changes `https://avatar.wzrd.tech`; production promotion is an explicit, separate
release step after the five-person prototype gate.

Production release checklist: confirm the prototype gate, run `npm test`, smoke-test first load, rite completion,
world entry/exit, touch input, and hand fallback in a browser, review `THIRD_PARTY_NOTICES.md`, then deploy with
`npm run deploy:prod`. Rollback is a redeploy of the last known-good production commit through the same command;
merging alone never changes production.

### World readiness operations

Generated Marble colliders are provenance, not shipping assets. After a world job finishes:

1. Run `node scripts/optimize-colliders.mjs`. This writes same-origin `public/colliders/<slug>.glb` files and
   `world-readiness/collider-optimization.json`; each collider must be ≤1MB and ≤150k triangles.
2. Run `node scripts/calibrate-worlds.mjs`. It raycasts those shipped meshes and writes measured spawn/ritual anchors
   to `world-readiness/calibration.json`; zeroes are not accepted as calibration evidence.
3. With the production build serving locally, run `npm run world:evidence` to capture visual evidence at
   `world-readiness/visual/<slug>.jpg` and runtime telemetry at `world-readiness/performance/<slug>.json`
   (the live debug probe is `?debug=1` or `app.telemetry.snapshot()`). For a physical-device performance claim,
   run the same probe on that device/browser rather than treating a software rasterizer as representative.
4. Run `npm run world:payload`, then `npm run world:validate`. Validation exits nonzero on collider, payload, spawn,
   traversal, continuity, or rite-placement failures and writes `world-readiness/latest-report.json`.
5. POST `calibration.json`'s per-world object to `/internal/worlds/<slug>/calibrate` with the operator bearer token,
   then POST the full readiness report to `/internal/worlds/<slug>/publish`. Publication is rejected unless the
   automated geometry gates and visual/performance evidence are present in the submitted report. Recalibrating a
   ready world deliberately unpublishes it until the new evidence passes.

Apply the readiness migration before using the stricter publish gate:
`npx wrangler d1 migrations apply fye-world-catalog-prod --remote --config wrangler.prod.json` (use
`fye-world-catalog-dev` and `d1.wrangler.jsonc` for dev).

## update.md

`update.md` is the specification this product was built to, including what was tried and rejected, the verified
facts about the codebase it rests on, and thirty-one implementation hazards. It records which phases are built
and which are not.
