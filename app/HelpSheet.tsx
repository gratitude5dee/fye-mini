'use client';

import { useDialog } from './useDialog';

/**
 * Everything the product does, in one place, written as rules rather than keys.
 *
 * The reference sandboxes this descends from take the same line: their help
 * panel lists the bindings and then spends as many rows on the things a player
 * would otherwise have to discover by losing — which casts are aimed with a
 * circle, that any cast reaching a target one-shots it, that pausing still
 * applies editor changes. Those notes are the useful half.
 *
 * So the sections below lead with what is true and put the key beside it. The
 * things worth knowing here are that only fire crosses a hazard on its own,
 * that a raised hand crosses with anything, that missing costs an attempt but
 * quietly widens the target, and that a Rite always ends even with a stone
 * dark.
 */

type Props = { onClose: () => void; open: boolean };

const ELEMENT_ROWS: Array<[string, string, string]> = [
  ['Fire', '1', 'Burns low through red volatile hazards; other hazards still demand lift or a detour.'],
  ['Water', '2', 'Flows low through blue warded hazards; rises deliberately elsewhere.'],
  ['Stone', '3', 'Anchors across ochre cracked hazards; almost never lifts, so route around the rest.'],
  ['Wind', '4', 'Rides low through pale gale hazards and answers lift quickest elsewhere.']
];

const KEY_ROWS: Array<[string, string]> = [
  ['W / A / S / D', 'Move the caster relative to the camera.'],
  ['Shift / Space', 'Sprint / jump. Hold Shift while drawing to lift the cast.'],
  ['1 – 4', 'Choose an element. Works mid-stroke.'],
  ['Q / E', 'Cycle elements.'],
  ['M', 'Arm the ride for your next stroke.'],
  ['H or ?', 'Open and close this.'],
  ['G', 'Open the live editor.'],
  ['P', 'Pause. The editor keeps working.'],
  ['C', 'Clear every effect in flight.'],
  ['T', 'Seat the caster.'],
  ['Escape', 'Close any panel.'],
  ['Right-drag', 'Orbit. Scroll to zoom.']
];

// The same notes, written for a hand instead of a keyboard: the pad toggle in
// the header brings the same intents the WASD row describes.
const TOUCH_ROWS: Array<[string, string]> = [
  ['Move pad', 'Arrows walk the caster relative to the camera.'],
  ['Run / Jump', 'Hold Run while moving to sprint. Tap Jump to leap.'],
  ['Controls', 'Header toggle that shows or hides the pad.'],
  ['Drag', 'Draw a path on the stage.'],
  ['Second finger', 'While drawing, slide upward to lift the cast.'],
  ['Two fingers', 'Outside a stroke, slide or pinch to orbit and zoom.'],
  ['Element slot', 'Tap a sigil to choose an element.'],
  ['Ride a path', 'Arms the ride for your next stroke.']
];

export function HelpSheet({ onClose, open }: Props) {
  const ref = useDialog<HTMLElement>(open, onClose);
  const coarse = open && typeof window !== 'undefined' && Boolean(window.matchMedia?.('(pointer: coarse)').matches);
  const controlRows = coarse ? TOUCH_ROWS : KEY_ROWS;
  if (!open) return null;

  return (
    <section className="side-sheet help-sheet" role="dialog" aria-modal="true" aria-labelledby="help-title" ref={ref} tabIndex={-1}>
      <button className="sheet-close" onClick={onClose} aria-label="Close help">×</button>
      <p className="eyebrow">How this works</p>
      <h2 id="help-title">Draw the line.</h2>

      <h3>The Rite</h3>
      <p className="sheet-copy">
        Rings light on the ground. Draw one continuous line that passes through every ring in any order without
        touching a hazard. There is no shape to copy: any line that does the job is right.
      </p>
      <ul className="help-notes">
        <li>Three attempts per line. Each miss quietly widens the rings.</li>
        <li>A stone lights for every line you answer, and may honestly stay dark. The Rite ends either way.</li>
        <li>Rings are drawn at exactly the size they are measured at. What you see is the target.</li>
        <li>Hazard colour names its answer: red volatile/fire, blue warded/water, ochre cracked/stone, pale gale/wind. Other elements must lift over it or go around.</li>
        <li>Today&rsquo;s Rite is the same for everyone who opens it.</li>
      </ul>

      <h3>The elements</h3>
      <dl className="help-rows">
        {ELEMENT_ROWS.map(([name, key, note]) => (
          <div key={name}><dt><kbd>{key}</kbd> {name}</dt><dd>{note}</dd></div>
        ))}
      </dl>

      <h3>Casting with your hands</h3>
      <p className="sheet-copy">
        The camera is optional. Hand mode enables natural lift and off-hand element control; pointer,
        keyboard, and touch remain complete ways to play without it.
      </p>
      <p className="sheet-copy">The <strong>Hand mode</strong> button is always available. It explains the
        local-only camera use before the browser asks, and <strong>Not now</strong> leaves pointer casting unchanged.</p>
      <ul className="help-notes">
        <li><strong>Wake it.</strong> Hold an open palm until the ring fills. Nothing casts before that.</li>
        <li><strong>Draw.</strong> Pinch thumb to finger, move, then open.</li>
        <li><strong>Lift.</strong> Raise your hand mid-stroke and the line leaves the ground. Hold Shift on
          keyboard, or slide a second finger upward on touch, for the same axis.</li>
        <li><strong>Spread</strong> your fingers to widen the cast.</li>
        <li><strong>Rest.</strong> Lower your hand. Raise it to go on.</li>
        <li>Camera frames and landmarks remain in this browser; nothing is recorded.</li>
      </ul>

      <h3>Worlds</h3>
      <p className="sheet-copy">
        Open <strong>Worlds</strong> to enter a prepared destination. FYE streams that approved world&rsquo;s public
        render and collision assets; no player can create a world from this screen. Rites stay near each world&rsquo;s
        landing mark where their flat layout is safe to draw.
      </p>

      <h3>Riding</h3>
      <p className="sheet-copy">
        Press <kbd>M</kbd> or <strong>Ride a path</strong>, then draw. Instead of casting, the caster leaps to the
        head of your line, folds onto an air scooter and rides it, banking into the turns, then dismounts.
      </p>

      <h3>The Workshop</h3>
      <p className="sheet-copy">
        Twelve presets and per-element dials. They change this browser&rsquo;s stage only — nothing is uploaded,
        and no preset can reach the rules of the Rite.
      </p>

      <h3>Controls</h3>
      <dl className="help-rows help-rows--keys">
        {controlRows.map(([key, note]) => (
          <div key={key}><dt>{coarse ? key : <kbd>{key}</kbd>}</dt><dd>{note}</dd></div>
        ))}
      </dl>
    </section>
  );
}
