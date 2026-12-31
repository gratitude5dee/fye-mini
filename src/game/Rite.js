import { settings } from '../config/settings.js';
import * as store from '../state/riteStore.js';
import { isPersistent, read as readPreferences, write as writePreferences } from '../state/preferences.js';
import { TO_UI } from '../state/events.js';
import { generateRite, dailySeed, findLayoutSolution } from './layouts.js';
import { resolveStroke, outcomeStrength } from './resolveStroke.js';
import { Ward } from './Ward.js';
import { GhostLine } from './GhostLine.js';

/**
 * The session: problems posed, lines judged, the Ward answering.
 *
 * Lives in `App.frame()` between the abilities stepping and the particles
 * flushing, which is the only place that can read what the casts just did and
 * still write effects before the frame is uploaded.
 *
 * It owns no state of its own — `riteStore` does — so the interface and the
 * frame loop always agree about what line is up and how many attempts are left.
 */

const ELEMENT_ACCENT = {
  fire: '#ff6a3c', water: '#3fb8c9', earth: '#c6a372', air: '#bfe8df', wind: '#bfe8df'
};

/** The pause between resolving a line and posing the next one, seconds. */
const BEAT = 1.6;
/** How long the close holds before free play resumes, seconds. */
const CLOSE_HOLD = 4.5;

export class Rite {
  /**
   * @param {object} ctx { scene, decals, bursts, shake, flash, abilities }
   */
  constructor(ctx) {
    this.ctx = ctx;
    this.ward = new Ward(ctx.scene);
    this.ghost = new GhostLine(ctx.scene);
    // The suggestion is for people who have never solved one. After that it
    // would be noise, so it is never laid again.
    this._teaching = !readPreferences().onboarding.firstSolve;
    this.layouts = [];
    this._timer = 0;
    this._pending = null;
    this._failedAttempts = 0;
    this._lineTime = 0;
    this._pendingMeta = null;
    store.setPersistent(isPersistent());
  }

  get active() {
    return store.get().phase !== 'free';
  }

  /** True while a drawn stroke should be judged rather than simply admired. */
  get judging() {
    const phase = store.get().phase;
    return phase === 'present' || phase === 'draw';
  }

  /** Elements the current line permits, in engine vocabulary (`wind`, not `air`). */
  offeredElements() {
    const elements = store.get().layout?.elements ?? [];
    return elements.map((element) => element === 'air' ? 'wind' : element);
  }

  /** Free play is unconstrained; an active line admits only what it offered. */
  usesElement(element) {
    const offered = this.offeredElements();
    if (!this.active || offered.length === 0) return true;
    return offered.includes(element === 'air' ? 'wind' : element);
  }

  /** Open a Rite. Seeded by the day unless a seed is supplied. */
  begin(seed = dailySeed(new Date()), riteIndex = 0) {
    const lines = settings.rite.lines;
    this.layouts = generateRite(seed, lines, riteIndex);
    store.beginRite(seed, lines, settings.rite.attempts);
    const origin = this.ctx.casterPosition?.() ?? { x: 0, y: 0, z: 0 };
    const remote = Boolean(this.ctx.worldActive?.());
    this.ward.setRite(
      lines,
      '#bfe8df',
      origin,
      (x, z) => this._snapToGround(x, z, origin.y ?? 0).y,
      (x, z) => this._stonePlacement(x, z, origin, remote),
      remote
        // Remote terrain is authored, sloped, and occupied. Progress stones
        // become a close, low ring on the same ground plane instead of huge
        // monoliths cast across rooftops and terraces.
        ? { radius: settings.rite.fieldRadius * 0.6, height: 1.75, girth: 0.42 }
        : null
    );
    this.ward.showWard(store.get().ward);
    this._failedAttempts = 0;
    this._timer = 0;
    // An outcome left over from a previous Rite would be settled against line 0
    // of this one, lighting a stone nobody earned.
    this._pending = null;
    this._pendingMeta = null;
    this._present();
    this._publish();
  }

  /** Set the Rite aside. Free play is always one key away. */
  setAside() {
    store.setFree();
    this.ward.clear();
    // `update()` stops the moment the phase is free, so anything left showing
    // here is left showing for the rest of the session. `clear()` takes the
    // stones; this takes the suggestion, which used to survive into free play.
    this.ghost.cut();
    // Back to the authored framing: free play has nothing wide to show.
    this.ctx.frameGround?.(0);
    this.layouts = [];
    this._pending = null;
    this._pendingMeta = null;
    this._timer = 0;
    this._publish();
  }

  /**
   * The widest the line is, left to right, including the caster at the origin
   * and the outer edge of every ring — which is what has to be on screen, not
   * the centres.
   */
  static extentOf(layout, origin = { x: 0 }) {
    let min = origin.x;
    let max = origin.x;
    for (const list of [layout.waystones, layout.hazards]) {
      for (const feature of list) {
        min = Math.min(min, feature.x - feature.radius);
        max = Math.max(max, feature.x + feature.radius);
      }
    }
    return max - min;
  }

  /**
   * Find a stone position on the same walkable terrace as the caster.
   *
   * Snapping each point of a wide ring independently is exactly what produced
   * the old remote-world artifact: one stone landed on a roof, another on a
   * lower street, and each was technically "on ground" while visually floating
   * from the player's terrace. Pull candidates inward until their height agrees
   * with the caster's; if none agrees, omit that stone rather than floating it.
   */
  _stonePlacement(x, z, origin, remote) {
    // Trust measured ground over the spawn transform. Catalogued spawn heights
    // can lag or precede the locomotion ground snap by a metre or more; using
    // the live character height here is what let one stone validate against a
    // lower terrace the player was no longer standing on.
    const measuredBase = this.ctx.groundAt?.(origin.x, origin.z);
    const baseY = Number.isFinite(measuredBase) ? measuredBase : (origin.y ?? 0);
    const tolerance = remote ? 0.75 : Infinity;
    for (const scale of [1, 0.82, 0.64, 0.48, 0.34]) {
      const nx = origin.x + (x - origin.x) * scale;
      const nz = origin.z + (z - origin.z) * scale;
      if (Math.hypot(nx - origin.x, nz - origin.z) < 1.2) continue;
      const y = this.ctx.groundAt?.(nx, nz);
      if (Number.isFinite(y) && Math.abs(y - baseY) <= tolerance) return { x: nx, z: nz, y };
    }

    if (!remote) return null;
    // Last resort on constrained terrain: a close ring around the landing mark,
    // still height-matched. This keeps progress readable without throwing a
    // stone across a vertical drop merely because the angle was convenient.
    const preferred = Math.atan2(z - origin.z, x - origin.x);
    for (const radius of [2.6, 3.2, 3.8]) {
      for (let step = 0; step < 12; step++) {
        const angle = preferred + (step - 5.5) * (Math.PI / 18);
        const nx = origin.x + Math.cos(angle) * radius;
        const nz = origin.z + Math.sin(angle) * radius;
        const y = this.ctx.groundAt?.(nx, nz);
        if (Number.isFinite(y) && Math.abs(y - baseY) <= tolerance) return { x: nx, z: nz, y };
      }
    }
    return null;
  }

  _snapToGround(x, z, fallbackY = 0) {
    const direct = this.ctx.groundAt?.(x, z);
    if (Number.isFinite(direct)) return { x, z, y: direct };
    // Generated colliders have seams and imperfect edges. Search a small spiral
    // before accepting a fallback, so a marker is moved onto real ground rather
    // than left floating over a hole.
    for (const radius of [0.6, 1.2, 1.8, 2.4]) {
      for (let step = 0; step < 8; step++) {
        const angle = (step / 8) * Math.PI * 2;
        const nx = x + Math.cos(angle) * radius;
        const nz = z + Math.sin(angle) * radius;
        const y = this.ctx.groundAt?.(nx, nz);
        if (Number.isFinite(y)) return { x: nx, z: nz, y };
      }
    }
    return { x, z, y: fallbackY, ungrounded: true };
  }

  /**
   * Move a generated, origin-relative problem into the world at the caster's
   * feet and snap every marker to the ground actually beneath it.
   *
   * In a remote world the whole candidate is rotated as one rigid layout and
   * scored for terrace agreement. Rotating preserves spacing, hazard gaps and
   * solvability; independently dragging individual stones onto whatever ground
   * happens to be nearby does not.
   */
  _placeLayout(layout) {
    const origin = this.ctx.casterPosition?.() ?? { x: 0, y: 0, z: 0 };
    const remote = Boolean(this.ctx.worldActive?.());
    const baseGround = this.ctx.groundAt?.(origin.x, origin.z);
    const baseY = Number.isFinite(baseGround) ? baseGround : (origin.y ?? 0);
    const angles = remote ? Array.from({ length: 8 }, (_, i) => i * Math.PI / 4) : [0];

    let best = null;
    for (const angle of angles) {
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      let score = 0;
      const place = (feature) => {
        const rx = feature.x * cos - feature.z * sin;
        const rz = feature.x * sin + feature.z * cos;
        const x = origin.x + rx;
        const z = origin.z + rz;
        const snapped = this._snapToGround(x, z, baseY);
        const delta = Math.abs(snapped.y - baseY);
        if (remote) {
          if (snapped.ungrounded) score += 10;
          if (delta > 1.2) score += 4;
          score += Math.min(2, delta * 0.35);
        }
        return { ...feature, ...snapped };
      };
      const candidate = {
        ...layout,
        origin: { x: origin.x, z: origin.z },
        waystones: layout.waystones.map(place),
        hazards: layout.hazards.map(place)
      };
      if (!best || score < best.score) best = { candidate, score };
      if (score === 0) break;
    }
    return best.candidate;
  }

  _present() {
    const { lineIndex } = store.get();
    const generated = this.layouts[lineIndex];
    if (!generated) return;
    const layout = this._placeLayout(generated);
    this._failedAttempts = 0;
    this._lineTime = 0;
    // Asked for per line rather than once per Rite: most lines need far less
    // than the widest one, and framing every line for the widest would push a
    // phone's camera back for the whole session.
    this.ctx.frameGround?.(Rite.extentOf(layout, layout.origin));
    store.presentLine(layout);
    this.ctx.onOfferedElements?.(this.offeredElements());
    this.ward.setLayout(layout, ELEMENT_ACCENT[layout.elements[0]] ?? '#bfe8df');
    if (this._teaching) this.ghost.show(this.ctx.casterPosition?.() ?? { x: 0, z: 0 }, layout);
    else this.ghost.hide();
  }

  /**
   * Judge one drawn line.
   *
   * Called from the cast handler with the polyline `PathDrawer` just built and
   * everything that actually flew along it — so the lift asked about is the
   * real altitude of the real casts, not an assumption about the element.
   *
   * A line can carry more than one element now: the off hand holds a pose while
   * the drawing hand keeps tracing, and the keyboard does the same by holding a
   * digit mid-drag. So the height a cast flies at is a function of where you
   * are along the line, not one number for the whole of it.
   *
   * @param {Array<{x:number,z:number}>} points recycled buffer; read, never kept
   * @param {number} count live entries in `points`
   * @param {Array<{element: string, ability: object|null, from: number, to: number}>} cast
   * @returns {number} 0..1 how much of the problem the line got
   */
  judge(points, count, cast, metrics = {}) {
    const state = store.get();
    if (!this.judging || !state.layout) return 1;
    // One line, one outcome. `judging` admits `'draw'`, which is the phase the
    // first cast puts us in, so a second cast inside the 1.6 s beat used to
    // overwrite the outcome and reset the timer — a player casting faster than
    // once per beat never resolved the line at all, and a burst of any length
    // cost exactly one attempt. The cast still flies and still looks like a
    // cast; it simply does not get a second verdict on a line already judged.
    if (this._pending) return outcomeStrength(this._pending);

    // An unoffered element is not a weaker answer; it is not an answer at all.
    // Selection is constrained upstream, but input races and held element
    // channels are validated here too because this is the rule's last word.
    const invalid = (cast ?? []).some((run) => !this.usesElement(run.element));

    // Each failed attempt widens the accept rings a little. The player is never
    // told; being quietly helped is the only kind of help that does not sting.
    const forgiveness = settings.rite.waystoneForgiveness ** this._failedAttempts;
    // How high the line flew, at every point along it — see `liftAlong`, which
    // is where that question and its reasoning now live.
    const outcome = invalid
      ? { reached: state.layout.waystones.map(() => false), clipped: -1, solved: false, invalidElement: true }
      : resolveStroke(
        points,
        count,
        state.layout,
        Rite.liftAlong(cast, count),
        forgiveness,
        Rite.elementAlong(cast, count)
      );

    this.ward.showOutcome(outcome);
    // Resolve on a beat rather than instantly, so the cast is seen to arrive
    // before the world answers it.
    this._pending = outcome;
    const stride = Math.max(1, Math.ceil(count / 256));
    const path = [];
    for (let i = 0; i < count; i += stride) {
      path.push(Number(points[i].x.toFixed(3)), Number(points[i].z.toFixed(3)));
    }
    this._pendingMeta = {
      length: Number.isFinite(metrics.length) ? metrics.length : 0,
      time: this._lineTime,
      path
    };
    this._timer = 0;
    store.beginDraw();
    return outcomeStrength(outcome);
  }

  /**
   * How high the line flies, at every point along it.
   *
   * Two terms at each point: the declared `flightFloor` of whichever element
   * owns that stretch, and whatever the stroke's own lift carried there.
   *
   * The element's contribution is the declared floor, not its live
   * `pathHeight` — water's altitude includes a time-driven swell, and judging
   * against it meant the clock decided whether a line cleared a hazard. The
   * stroke's lift stays live, because that is the player's own input.
   *
   * @param {Array<{element: string, ability: object|null, from: number, to: number}>} cast
   * @param {number} count samples in the judged polyline
   * @returns {(u: number) => number} metres, at normalised progress `u`
   */
  static liftAlong(cast, count) {
    if (!cast || cast.length === 0) return () => 0;
    const floors = settings.rite.flightFloor;
    const runs = cast.map((run) => ({
      // `wind` in the engine is `air` everywhere the player can see it, and the
      // floor table is written in the player's vocabulary.
      floor: floors[run.element === 'wind' ? 'air' : run.element] ?? 0,
      liftResponse: settings.rite.liftResponse?.[run.element === 'wind' ? 'air' : run.element] ?? 1,
      ability: run.ability,
      from: run.from,
      to: run.to
    }));
    const span = Math.max(1, count - 1);

    return (u) => {
      const index = u * span;
      // The last run owns everything past its end, so a `u` of exactly 1 — or a
      // rounding hair past it — is never unanswered.
      let run = runs[runs.length - 1];
      for (const candidate of runs) {
        if (index < candidate.to) { run = candidate; break; }
      }
      if (!run.ability) return run.floor;
      // The ability's own lift is parameterised over *its* sub-curve, so the
      // position along the whole stroke has to be renormalised into it or a
      // second run would read its height from the wrong end of its profile.
      const local = run.to > run.from
        ? Math.min(1, Math.max(0, (index - run.from) / (run.to - run.from)))
        : 0;
      return run.floor + run.ability.lift(local) * run.liftResponse;
    };
  }

  /**
   * Which element owns each normalised position along a mixed-element line.
   * Hazard types judge the element actually present over the hazard, not the
   * element selected at the start or end of the stroke.
   */
  static elementAlong(cast, count) {
    if (!cast || cast.length === 0) return () => null;
    const span = Math.max(1, count - 1);
    return (u) => {
      const index = u * span;
      let run = cast[cast.length - 1];
      for (const candidate of cast) {
        if (index < candidate.to) { run = candidate; break; }
      }
      return run?.element ?? null;
    };
  }

  _rateLine(layout, meta) {
    if (!layout || !meta.length) return null;
    const solution = findLayoutSolution(layout);
    let solutionLength = 0;
    if (solution) {
      for (let i = 1; i < solution.length; i++) {
        solutionLength += Math.hypot(solution[i].x - solution[i - 1].x, solution[i].z - solution[i - 1].z);
      }
    }
    const efficiency = solutionLength > 0 ? Math.min(1, solutionLength / Math.max(meta.length, 0.01)) : 0;
    const quick = meta.time <= 25;
    const efficient = efficiency >= 0.72;
    const rating = Math.max(1, Math.min(3, 1 + (efficient ? 1 : 0) + (quick ? 1 : 0)));
    return {
      rating,
      efficiency,
      time: meta.time,
      length: meta.length,
      solutionLength
    };
  }

  _rememberLine(state, meta, rating) {
    if (!state.seed) return;
    const key = `${state.seed}:${state.lineIndex}`;
    const prefs = readPreferences();
    const prior = prefs.rite.best?.[key];
    if (prior && (prior.rating > rating.rating ||
      (prior.rating === rating.rating && prior.efficiency >= rating.efficiency))) return;
    const best = {
      ...prefs.rite.best,
      [key]: {
        rating: rating.rating,
        efficiency: Number(rating.efficiency.toFixed(3)),
        time: Number(rating.time.toFixed(2)),
        length: Number(rating.length.toFixed(2)),
        path: meta.path,
        at: new Date().toISOString()
      }
    };
    // Local mastery is a small recall surface, not an unbounded replay database.
    const entries = Object.entries(best)
      .sort((a, b) => String(b[1]?.at ?? '').localeCompare(String(a[1]?.at ?? '')))
      .slice(0, 256);
    writePreferences({
      rite: {
        ...prefs.rite,
        best: Object.fromEntries(entries)
      }
    });
  }

  _outcomeMessage(outcome, state, result, rating) {
    const layout = state.layout;
    const tries = Math.max(0, state.attemptsLeft - 1);
    if (outcome.invalidElement) return 'That element does not answer this line.';
    if (outcome.solved) {
      const stars = rating ? ` · ${rating.rating}/3` : '';
      return result === 'advance' && state.lineIndex + 1 >= state.lineCount
        ? `Line answered${stars}. The Ward is closing.`
        : `Line answered${stars}.`;
    }
    const suffix = result === 'retry'
      ? `${tries} ${tries === 1 ? 'try' : 'tries'} left; the rings widen quietly.`
      : 'No tries remain; this stone stays dark.';
    if (outcome.clipped >= 0) {
      const hazard = layout?.hazards?.[outcome.clipped];
      const type = settings.rite.hazardTypes?.[hazard?.kind];
      const answerer = type ? `${type.answers === 'air' ? 'wind' : type.answers} answers it` : 'lift or route around it';
      return `The line clipped a ${type?.label ?? 'hazard'} hazard — ${answerer}. ${suffix}`;
    }
    const missed = outcome.reached?.filter((hit) => !hit).length ?? layout?.waystones?.length ?? 0;
    return missed > 0
      ? `The line missed ${missed === 1 ? 'one ring' : `${missed} rings`}. ${suffix}`
      : `The line did not answer the problem. ${suffix}`;
  }

  _settle(outcome) {
    const before = store.get();
    const meta = this._pendingMeta ?? { length: 0, time: this._lineTime };
    const rating = outcome.solved ? this._rateLine(before.layout, meta) : null;
    const result = store.resolveLine(outcome.solved);
    if (outcome.solved && rating) this._rememberLine(before, meta, rating);
    this.ctx.onRiteOutcome?.(this._outcomeMessage(outcome, before, result, rating));
    this._pendingMeta = null;
    if (!outcome.solved) this._failedAttempts += 1;
    if (outcome.solved && this._teaching) {
      // One success is the whole lesson. Burn it away and never lay another.
      this._teaching = false;
      this.ghost.retire();
      writePreferences({ onboarding: { ...readPreferences().onboarding, firstSolve: true } });
    }

    const state = store.get();
    this.ward.showWard(state.ward);

    if (result === 'retry') {
      // Same problem, wider rings, and the next attempt gets its own clock.
      this._lineTime = 0;
      this.ward.setLayout(state.layout, ELEMENT_ACCENT[state.layout?.elements?.[0]] ?? '#bfe8df');
    } else if (state.phase === 'close') {
      this.ward.setLayout(null);
      // Not `cut()`: a burn started by the `retire()` above belongs to this same
      // settle, and the close beat is long enough to let it play out.
      this.ghost.hide();
    } else {
      this._present();
    }
    this._publish();
  }

  /** Feed the suggestion the pointer's ground position while a stroke is live. */
  trackPointer(x, z) {
    if (this._teaching) this.ghost.trackPointer(x, z);
  }

  update(dt) {
    if (!this.active) return;
    this.ward.update(dt);
    this.ghost.update(dt);
    const phase = store.get().phase;
    if ((phase === 'present' || phase === 'draw') && !this._pending) this._lineTime += dt;

    if (this._pending) {
      this._timer += dt;
      if (this._timer >= BEAT) {
        const outcome = this._pending;
        this._pending = null;
        this._timer = 0;
        this._settle(outcome);
      }
      return;
    }

    if (store.get().phase === 'close') {
      this._timer += dt;
      if (this._timer >= CLOSE_HOLD) this.setAside();
    }
  }

  _publish() {
    const state = store.get();
    window.dispatchEvent(new CustomEvent(TO_UI.RITE_STATE, {
      detail: {
        phase: state.phase,
        lineIndex: state.lineIndex,
        lineCount: state.lineCount,
        attemptsLeft: state.attemptsLeft,
        ward: [...state.ward],
        elements: state.layout?.elements ?? [],
        persistent: state.persistent
      }
    }));
  }

  dispose() {
    this.ghost.dispose();
    this.ward.dispose();
    this.layouts = [];
  }
}
