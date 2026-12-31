import { Vector2 } from 'three';

import { TO_UI } from '../state/events.js';
import { ELEMENTS, settings } from '../config/settings.js';
import { clampRect, snapToEdge } from './drag.js';

/** Pose name to the engine's element index. `wind` is the engine's word for air. */
const ELEMENT_INDEX = Object.freeze(
  Object.fromEntries(ELEMENTS.map((element, index) => [element, index]))
);

const INSET = 0.15;
const PINCH_DOWN = 0.32;
const PINCH_UP = 0.48;
const DROPOUT_GRACE_MS = 120;
const POSE_HOLD_MS = 450;
/**
 * The four anti-misfire guards, which are required together.
 *
 * Shipping two of the four produces a tracker that fires on its own: a hand
 * that wanders into frame casts, a pose read for one noisy frame selects an
 * element, and one closed fist fires twice. Together they make the *state
 * machine*, not the model, the thing that makes hand casting reliable.
 *
 * 1. It boots disengaged. An open palm held for `WAKE_MS` engages it.
 * 2. Every threshold is a Schmitt trigger — see `PINCH_DOWN`/`PINCH_UP`.
 * 3. A pose must agree for `AGREE_FRAMES` consecutive frames before it emits.
 * 4. A refractory window follows a cast, and engagement itself.
 */
const WAKE_MS = 600;
const AGREE_FRAMES = 4;
const REFRACTORY_MS = 400;
/** A hand gone this long is lost, rather than momentarily occluded. */
const LOST_MS = 500;
/** Extension is a ratio, not a bare comparison, so it does not flip on noise. */
const EXTEND_RATIO = 1.15;
/** How often the continuous state is published. Never per frame. */
const PUBLISH_MS = 100;
const DOCK_DWELL_MS = 400;
/**
 * The off hand's pose has to agree with itself for this long before it changes
 * the element mid-stroke.
 *
 * Longer than the drawing hand's `POSE_HOLD_MS`, deliberately: the drawing hand
 * is doing one thing and the off hand is idle in frame for the whole stroke, so
 * it has far more opportunity to be read as a pose nobody made. A change here
 * also cannot be taken back — it is already in the stroke.
 */
const OFF_HAND_HOLD_MS = 320;
/** Inference passes per second below which the tracker hands back to the pointer. */
const WATCHDOG_FPS = 15;
const ONE_EURO = { minCutoff: 1.2, beta: 0.02, dCutoff: 1.0 };
/**
 * How high a raised hand lifts the cast, in metres.
 *
 * This is the axis a pointer does not have. `PathDrawer` raycasts onto the
 * ground plane, so every point of a mouse stroke is at y = 0 by construction —
 * not for want of a keybinding, but because there is no third axis to read. A
 * hand has one, and it is what lets a player take an element over a hazard that
 * only fire clears by nature.
 */
const LIFT_MAX = settings.input.liftMax;
/** Below this the hand is simply resting low; above it, deliberately raised. */
const LIFT_FLOOR = 0.42;
/** Spread of the four fingertips, normalised by hand scale, at full open. */
const SPREAD_MAX = 1.35;
const HAND_CONNECTIONS = [[0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8], [5, 9], [9, 10], [10, 11], [11, 12], [9, 13], [13, 14], [14, 15], [15, 16], [13, 17], [17, 18], [18, 19], [19, 20], [0, 17]];

const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, (a.z ?? 0) - (b.z ?? 0));
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

/**
 * A client-only MediaPipe source that speaks the same draw event vocabulary as
 * InputManager. The stage never receives frames: it only receives landmark
 * coordinates already calculated in this browser tab.
 */
export class HandInput {
  constructor(input, { onElement, onStatus, onState, quality = null } = {}) {
    this.input = input;
    this.onElement = onElement;
    this.onStatus = onStatus;
    this.onState = onState;
    /** The quality ladder, asked each frame how often to run inference. */
    this.quality = quality;
    this._skipped = 0;
    /** Which of the tracked hands is drawing; -1 when nothing is. */
    this._drawHand = -1;
    /** The off hand's candidate element and how long it has agreed with itself. */
    this._offPose = null;
    this._offPoseAt = 0;
    /** Element index the off hand has committed to, or -1 for "leave it alone". */
    this.offHandElement = -1;
    this.pointer = new Vector2();
    this.filtered = new Vector2();
    this.active = false;
    this.isDrawing = false;
    this.lastHandAt = 0;
    this.lastFrameAt = 0;
    this.frameCount = 0;
    /** Metres of extra altitude the current hand height asks for. */
    this.lift = 0;
    /** 0..1 openness of the four fingers, for the cast's width. */
    this.spread = 0;
    this.pose = null;
    this.poseStartedAt = 0;
    this.poseTriggered = false;
    /** False until an open palm has been held. Nothing casts before it. */
    this.engaged = false;
    /** 0..1 progress toward engaging, for the interface to show. */
    this.wake = 0;
    this._wakeStart = 0;
    this._refractoryUntil = 0;
    this._candidate = null;
    this._agreed = 0;
    this._publishedAt = 0;
    this.dockElement = null;
    this.dockStartedAt = 0;
    this.dockTriggered = false;
    this._drawHand = -1;
    this._resetOffHand();
    this.input.elementIndex = -1;
    this._raf = 0;
    this._stream = null;
    this._landmarker = null;
    this._video = null;
    this._canvas = null;
    this._context = null;
    this._filter = null;
    this._delegate = null;
    this._mirrorDrag = null;
    this._mirrorPosition = null;
    this._onMirrorResize = () => this._positionMirror();
    // Starting a camera and compiling the tracker are both asynchronous. Keep
    // one owner for that work so a double-click cannot acquire two streams,
    // and make a pending start cancellable when the visitor skips the ritual.
    this._startPromise = null;
    this._startAttempt = 0;
    this._onElementAccent = (event) => this._setAccent(event.detail?.element);
    window.addEventListener(TO_UI.SELECTED, this._onElementAccent);
  }

  async start() {
    if (this.active || this._startPromise) return this._startPromise;
    const attempt = ++this._startAttempt;
    this._startPromise = this._start(attempt);
    try {
      await this._startPromise;
    } finally {
      if (attempt === this._startAttempt) this._startPromise = null;
    }
  }

  async _start(attempt) {
    if (!navigator.mediaDevices?.getUserMedia) {
      this.onStatus?.('Camera input is not available here. Pointer casting is ready.', 'unavailable');
      return;
    }

    try {
      this._createMirror();
      this._stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } },
        audio: false
      });
      if (attempt !== this._startAttempt) {
        this._stream.getTracks().forEach((track) => track.stop());
        this._stream = null;
        return;
      }
      this._video.srcObject = this._stream;
      await this._video.play();
      if (attempt !== this._startAttempt) return;

      const { FilesetResolver, HandLandmarker } = await import('@mediapipe/tasks-vision');
      const vision = await FilesetResolver.forVisionTasks('https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.35/wasm');
      const options = {
        baseOptions: {
          modelAssetPath: 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task'
        },
        runningMode: 'VIDEO',
        // Two, so the off hand can hold an element while the drawing hand keeps
        // tracing. The second inference pass is the most expensive thing in a
        // frame on a slow machine, so the quality ladder refuses it at its
        // conservative tier — see `_wantsTwoHands`.
        numHands: this._wantsTwoHands() ? 2 : 1
      };
      try {
        this._landmarker = await HandLandmarker.createFromOptions(vision, {
          ...options,
          baseOptions: { ...options.baseOptions, delegate: 'GPU' }
        });
        this._delegate = 'GPU';
      } catch (gpuError) {
        // GPU acceleration is preferable, but a browser with an unavailable
        // WebGL delegate can still track hands accurately on the CPU.
        console.warn('[HandInput] GPU tracker unavailable; retrying on CPU', gpuError);
        if (attempt !== this._startAttempt) return;
        this._landmarker = await HandLandmarker.createFromOptions(vision, {
          ...options,
          baseOptions: { ...options.baseOptions, delegate: 'CPU' }
        });
        this._delegate = 'CPU';
      }
      if (attempt !== this._startAttempt) {
        this._landmarker?.close?.();
        this._landmarker = null;
        return;
      }
      this.active = true;
      this.lastFrameAt = performance.now();
      this._loop();
      this.onStatus?.(`Hand tracking is ready (${this._delegate}). Video stays in this browser.`, 'ready');
    } catch (error) {
      if (attempt !== this._startAttempt) return;
      console.warn('[HandInput] camera or tracker unavailable', error);
      this.stop();
      this.onStatus?.('Camera permission or hand tracking was unavailable. Pointer casting is ready.', 'fallback');
    }
  }

  _createMirror() {
    if (this._video) return;
    const mirror = document.createElement('div');
    mirror.className = 'hand-mirror';
    mirror.innerHTML = '<video muted playsinline></video><canvas aria-hidden="true"></canvas><i aria-hidden="true"></i><span>Seeking your hand…</span>';
    document.body.append(mirror);
    this._video = mirror.querySelector('video');
    this._canvas = mirror.querySelector('canvas');
    this._context = this._canvas.getContext('2d');
    this._label = mirror.querySelector('span');
    this._ring = mirror.querySelector('i');
    this._mirror = mirror;
    mirror.addEventListener('pointerdown', this._onMirrorPointerDown);
    mirror.addEventListener('pointermove', this._onMirrorPointerMove);
    mirror.addEventListener('pointerup', this._onMirrorPointerUp);
    mirror.addEventListener('pointercancel', this._onMirrorPointerUp);
    mirror.addEventListener('lostpointercapture', this._onMirrorPointerUp);
    window.addEventListener('resize', this._onMirrorResize);
    this._positionMirror();
    this._setAccent('air');
  }

  _positionMirror() {
    if (!this._mirror) return;
    const rect = this._mirror.getBoundingClientRect();
    const margin = 8;
    let position = this._mirrorPosition;
    if (!position) {
      let stored = null;
      try {
        stored = JSON.parse(localStorage.getItem('fye.handMirror.pos') || 'null');
      } catch {}
      if (stored && ['left', 'right'].includes(stored.side) && Number.isFinite(stored.yFrac)) position = stored;
      else {
        const snapped = snapToEdge(
          { x: rect.left, y: rect.top, w: rect.width, h: rect.height },
          { vw: window.innerWidth, vh: window.innerHeight },
          margin
        );
        const maxY = Math.max(margin, window.innerHeight - rect.height - margin);
        position = {
          side: snapped.side,
          yFrac: maxY > margin ? (snapped.y - margin) / (maxY - margin) : 0
        };
      }
    }
    const maxY = Math.max(margin, window.innerHeight - rect.height - margin);
    const y = clampRect(
      { x: position.side === 'left' ? margin : window.innerWidth - rect.width - margin, y: margin + position.yFrac * Math.max(0, maxY - margin), w: rect.width, h: rect.height },
      { vw: window.innerWidth, vh: window.innerHeight },
      margin
    ).y;
    const x = position.side === 'left' ? margin : Math.max(margin, window.innerWidth - rect.width - margin);
    this._mirror.style.left = `${x}px`;
    this._mirror.style.top = `${y}px`;
    this._mirror.style.right = 'auto';
    this._mirror.style.bottom = 'auto';
    this._mirrorPosition = {
      side: position.side,
      yFrac: maxY > margin ? (y - margin) / (maxY - margin) : 0
    };
  }

  _onMirrorPointerDown = (event) => {
    if (event.button !== 0 || !this._mirror) return;
    event.preventDefault();
    event.stopPropagation();
    const rect = this._mirror.getBoundingClientRect();
    this._mirror.classList.remove('is-snapping');
    this._mirror.style.cursor = 'grabbing';
    this._mirrorDrag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      left: rect.left,
      top: rect.top,
      moved: false
    };
    this._mirror.setPointerCapture(event.pointerId);
  };

  _onMirrorPointerMove = (event) => {
    const drag = this._mirrorDrag;
    if (!drag || drag.pointerId !== event.pointerId || !this._mirror) return;
    event.preventDefault();
    event.stopPropagation();
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) < 6) return;
    drag.moved = true;
    const rect = this._mirror.getBoundingClientRect();
    const clamped = clampRect(
      { x: drag.left + dx, y: drag.top + dy, w: rect.width, h: rect.height },
      { vw: window.innerWidth, vh: window.innerHeight }
    );
    this._mirror.style.left = `${clamped.x}px`;
    this._mirror.style.top = `${clamped.y}px`;
    this._mirror.style.right = 'auto';
    this._mirror.style.bottom = 'auto';
  };

  _onMirrorPointerUp = (event) => {
    const drag = this._mirrorDrag;
    if (!drag || drag.pointerId !== event.pointerId || !this._mirror) return;
    this._mirrorDrag = null;
    this._mirror.style.cursor = 'grab';
    if (!drag.moved) return;
    const rect = this._mirror.getBoundingClientRect();
    const snapped = snapToEdge(
      { x: rect.left, y: rect.top, w: rect.width, h: rect.height },
      { vw: window.innerWidth, vh: window.innerHeight }
    );
    const maxY = Math.max(8, window.innerHeight - rect.height - 8);
    this._mirrorPosition = {
      side: snapped.side,
      yFrac: maxY > 8 ? (snapped.y - 8) / (maxY - 8) : 0
    };
    this._mirror.classList.add('is-snapping');
    this._mirror.style.left = `${snapped.x}px`;
    this._mirror.style.top = `${snapped.y}px`;
    try {
      localStorage.setItem('fye.handMirror.pos', JSON.stringify(this._mirrorPosition));
    } catch {}
  };

  _setAccent(element) {
    const colors = { fire: '#ff6a3c', water: '#3fb8c9', earth: '#a08a63', air: '#bfe8df', wind: '#bfe8df' };
    this._mirror?.style.setProperty('--hand-accent', colors[element] ?? colors.air);
  }

  _smoothPoint(next, now) {
    const alpha = (cutoff, delta) => {
      const tau = 1 / (2 * Math.PI * cutoff);
      return 1 / (1 + tau / delta);
    };
    if (!this._filter) {
      this._filter = { raw: next.clone(), value: next.clone(), derivative: new Vector2(), at: now };
      return next.clone();
    }
    const delta = clamp((now - this._filter.at) / 1000, 1 / 240, 0.1);
    const derivative = next.clone().sub(this._filter.raw).multiplyScalar(1 / delta);
    this._filter.derivative.lerp(derivative, alpha(ONE_EURO.dCutoff, delta));
    const cutoff = ONE_EURO.minCutoff + ONE_EURO.beta * this._filter.derivative.length();
    this._filter.value.lerp(next, alpha(cutoff, delta));
    this._filter.raw.copy(next);
    this._filter.at = now;
    return this._filter.value;
  }

  _loop = () => {
    if (!this.active || !this._landmarker || !this._video) return;
    const now = performance.now();

    // Inference is the single most expensive thing in a frame on a slow
    // machine, so the ladder thins it rather than the stage. The filter is fed
    // `performance.now()` either way, and it already derives its own elapsed
    // time from that — so a variable rate is a thing it handles rather than a
    // thing that has to be corrected for.
    const cadence = this.quality?.cadence ?? 1;
    if (cadence > 1 && ++this._skipped % cadence !== 0) {
      this._raf = requestAnimationFrame(this._loop);
      return;
    }

    let result;
    try {
      result = this._landmarker.detectForVideo(this._video, now);
    } catch (error) {
      console.warn('[HandInput] tracker frame failed', error);
    }
    this.frameCount++;
    const { draw, off } = this._assignHands(result);
    const drawing = result?.landmarks?.[draw];
    if (drawing) {
      this._drawHand = draw;
      // The off hand first: its pose is a property of the sample the drawing
      // hand is about to produce, so reading it afterwards would put the change
      // one sample late — visible as a cast that switches element a fingertip
      // past where the player switched it.
      this._trackOffHand(result?.landmarks?.[off], now);
      this._process(drawing, now);
    } else {
      this._drawHand = -1;
      this._resetOffHand();
      this._handleDropout(now);
    }
    this._drawMirror(drawing, result?.landmarks?.[off]);

    // If the tracker cannot keep a usable cadence, return control to mouse
    // input instead of making a gesture feel sticky or late.
    if (now - this.lastFrameAt >= 3000) {
      const fps = this.frameCount / ((now - this.lastFrameAt) / 1000);
      this.lastFrameAt = now;
      this.frameCount = 0;
      // `fps` counts inference passes, not animation frames, so thinning the
      // cadence lowers it by construction. The threshold has to fall with it or
      // the watchdog kills tracking *because* the ladder just saved it.
      if (fps < WATCHDOG_FPS / cadence) {
        this.onStatus?.('Tracking slowed, so pointer casting is ready.', 'fallback');
        this.stop();
        return;
      }
    }
    this._raf = requestAnimationFrame(this._loop);
  };

  _process(landmarks, now) {
    this.lastHandAt = now;
    this._label.textContent = 'Hand found';
    this._mirror.classList.add('is-tracking');

    const rawX = 1 - landmarks[8].x;
    const rawY = landmarks[8].y;
    this.pointer.set(
      clamp((rawX - INSET) / (1 - INSET * 2), 0, 1) * 2 - 1,
      -(clamp((rawY - INSET) / (1 - INSET * 2), 0, 1) * 2 - 1)
    );

    // One-Euro filtering gives a steady idle cursor without making a fast
    // fingertip feel delayed. Values match the documented starting tune.
    this.filtered.copy(this._smoothPoint(this.pointer, now));

    const handScale = Math.max(.0001, distance(landmarks[0], landmarks[9]));
    const pinchRatio = this._pinchRatio(landmarks, handScale);

    // Guard 1: it boots disengaged. A hand that simply wanders into frame must
    // not be able to cast, so an open palm has to be held first.
    if (!this.engaged) {
      const open = this._isOpenPalm(landmarks);
      if (!open) { this._wakeStart = 0; this.wake = 0; }
      else {
        if (!this._wakeStart) this._wakeStart = now;
        this.wake = clamp((now - this._wakeStart) / WAKE_MS, 0, 1);
        if (this.wake >= 1) {
          this.engaged = true;
          // Guard 4: engagement itself opens a refractory window, or the very
          // palm that woke the tracker immediately reads as a pose.
          this._refractoryUntil = now + REFRACTORY_MS;
          this.onStatus?.('Hands are ready. Nothing is recorded.', 'tracking');
        }
      }
      this._ring?.style.setProperty('--hold', `${this.wake}`);
      this._mirror?.classList.toggle('is-pose', this.wake > 0);
      if (this._label) this._label.textContent = this.wake > 0 ? 'Hold…' : 'Open your hand';
      this._publish(now, 'found');
      return;
    }

    // Height of the wrist in the frame, inverted because image y grows
    // downward. Below the floor the hand is just resting low rather than being
    // raised, so the lift stays at zero and a flat stroke stays flat.
    const raised = clamp((1 - landmarks[0].y - LIFT_FLOOR) / (1 - LIFT_FLOOR), 0, 1);
    this.lift = raised * LIFT_MAX;
    // Spread of the four fingertips about the palm, normalised by hand scale so
    // it means the same at any distance from the camera.
    const fingertips = [8, 12, 16, 20];
    let spread = 0;
    for (let i = 1; i < fingertips.length; i++) {
      spread += distance(landmarks[fingertips[i]], landmarks[fingertips[i - 1]]);
    }
    this.spread = clamp(spread / handScale / SPREAD_MAX, 0, 1);
    // Written to the shared input object, not to a private field: pointer and
    // hand must stay indistinguishable to everything downstream.
    this.input.lift = this.lift;
    this.input.spread = this.spread;
    if (!this.isDrawing && pinchRatio < PINCH_DOWN) {
      this.isDrawing = true;
      // Mirrored onto the shared input, which is what the keyboard asks when it
      // decides whether a held digit selects or writes the element channel.
      this.input.isDrawing = true;
      this.input.emit('draw:start', this.filtered);
    } else if (this.isDrawing && pinchRatio > PINCH_UP) {
      this.isDrawing = false;
      this.input.isDrawing = false;
      this.input.emit('draw:end', this.filtered);
    }
    if (this.isDrawing) this.input.emit('draw:move', this.filtered);

    if (!this.isDrawing) {
      this._trackPose(landmarks, now);
      this._trackDock(rawX, rawY, now);
    }
    else this._resetPose();
    // Published last, so what the panel mirrors is this frame's pose and this
    // frame's dwell. Publishing before the two trackers ran meant the rings on
    // screen were always one frame behind the hand that drove them.
    this._publish(now, 'found');
  }

  _handleDropout(now) {
    this._mirror?.classList.remove('is-tracking');
    if (this._label) this._label.textContent = 'Seeking your hand…';
    this._resetPose();
    if (this.isDrawing && now - this.lastHandAt > DROPOUT_GRACE_MS) {
      this.isDrawing = false;
      this.input.isDrawing = false;
      this.input.emit('draw:end', this.filtered);
    }
    // Lowering the hand is a control, not an error. Past `LOST_MS` the tracker
    // disengages and has to be woken again, which is what stops a hand drifting
    // back into frame from casting on its way past.
    if (this.engaged && this.lastHandAt && now - this.lastHandAt > LOST_MS) {
      this.engaged = false;
      this.wake = 0;
      this._wakeStart = 0;
      this.lift = 0;
      this.spread = 0;
      this.input.lift = 0;
      this.input.spread = 0;
    }
    this._publish(now, this.engaged ? 'seeking' : 'lost');
  }

  /**
   * Thumb-to-index distance, normalised by hand scale.
   *
   * One function, because the draw gate and the two-handed assignment both ask
   * this question and an answer that differed between them would mean the hand
   * picked as "the one drawing" was not the one the gate let draw.
   */
  _pinchRatio(landmarks, handScale = Math.max(.0001, distance(landmarks[0], landmarks[9]))) {
    return distance(landmarks[4], landmarks[8]) / handScale;
  }

  /**
   * Read the element the off hand is holding.
   *
   * It only speaks while the drawing hand is drawing. Outside a stroke the dock
   * and the drawing hand's own pose already decide the element, and a third
   * thing quietly overriding them would make the dock look broken.
   *
   * It also never *clears* the element. Lowering the off hand means "carry on
   * with what I gave you", not "go back to whatever was selected before" — the
   * player has already watched that part of the line be drawn.
   */
  _trackOffHand(landmarks, now) {
    if (!landmarks || !this.isDrawing) { this._resetOffHand(); return; }
    const pose = this._poseOf(landmarks);
    if (pose !== this._offPose) {
      this._offPose = pose;
      this._offPoseAt = now;
      return;
    }
    if (!pose || now - this._offPoseAt < OFF_HAND_HOLD_MS) return;
    const index = ELEMENT_INDEX[pose];
    if (index === undefined || index === this.offHandElement) return;
    this.offHandElement = index;
    this.input.elementIndex = index;
  }

  _resetOffHand() {
    this._offPose = null;
    this._offPoseAt = 0;
    this.offHandElement = -1;
  }

  /** Whether the machine can afford a second inference pass this session. */
  _wantsTwoHands() {
    return this.quality?.allowsTwoHands !== false;
  }

  /**
   * Which hand this is, from the player's point of view.
   *
   * **MediaPipe's handedness is mirror-relative and this class mirrors x.** The
   * preview and the pointer mapping both flip (`1 - landmarks[n].x`), so the
   * hand the player sees on the left of the mirror is the one MediaPipe calls
   * `Right`. Any Left/Right logic that skips this flip is inverted relative to
   * what the player is looking at — the single most likely bug in two-handed
   * work, which is why it is one function rather than a comparison at each use.
   *
   * @returns {'left'|'right'|null} as the *player* would name it
   */
  static handOf(result, index) {
    const label = result?.handednesses?.[index]?.[0]?.categoryName
      ?? result?.handedness?.[index]?.[0]?.categoryName;
    if (label === 'Left') return 'right';
    if (label === 'Right') return 'left';
    return null;
  }

  /**
   * Pick the drawing hand out of what the tracker found.
   *
   * The pinching hand draws, whichever it is: a left-handed player should not
   * have to be told which hand the product expects, and a player who swaps
   * hands mid-session should not have to announce it. With one hand in frame
   * there is nothing to choose. Ties go to the hand that was already drawing,
   * so a stroke is never handed over halfway through.
   *
   * @returns {{ draw: number, off: number }} indices into `result.landmarks`
   */
  _assignHands(result) {
    const hands = result?.landmarks ?? [];
    if (hands.length < 2) return { draw: 0, off: -1 };
    // The hand that is pinching is the one drawing. `_pinchRatio` is the same
    // measure the draw gate uses, so this cannot disagree with it.
    const ratios = [this._pinchRatio(hands[0]), this._pinchRatio(hands[1])];
    let draw;
    if (this.isDrawing && this._drawHand >= 0 && ratios[this._drawHand] < PINCH_UP) {
      draw = this._drawHand;            // mid-stroke: never hand it over
    } else {
      draw = ratios[0] <= ratios[1] ? 0 : 1;
    }
    return { draw, off: draw === 0 ? 1 : 0 };
  }

  /** An open palm: four fingers extended, spread apart, thumb clear. */
  _isOpenPalm(landmarks) {
    const extended = (tip, pip) =>
      distance(landmarks[tip], landmarks[0]) > distance(landmarks[pip], landmarks[0]) * EXTEND_RATIO;
    return extended(8, 6) && extended(12, 10) && extended(16, 14) && extended(20, 18);
  }

  /**
   * Publish what the tracker can see, for the interface to mirror.
   *
   * Throttled, never per frame: this drives a panel, and a panel does not need
   * sixty updates a second to be legible.
   */
  _publish(now, tracking) {
    if (now - this._publishedAt < PUBLISH_MS) return;
    this._publishedAt = now;
    this.onState?.({
      engaged: this.engaged,
      wake: this.wake,
      pose: this.pose === 'wind' ? 'air' : this.pose,
      hold: this.pose ? clamp((now - this.poseStartedAt) / POSE_HOLD_MS, 0, 1) : 0,
      pinch: this.isDrawing ? 1 : 0,
      lift: this.lift,
      spread: this.spread,
      // The slot the hand is resting over, and how far its dwell has filled.
      // Without these the dock's 400 ms dwell was invisible until it fired,
      // which reads as the interface choosing an element on its own.
      // Which element the off hand is holding into the live stroke, if any.
      offHand: this.offHandElement >= 0 ? ELEMENTS[this.offHandElement] : null,
      dock: this.dockElement,
      dockHold: this.dockElement && !this.dockTriggered
        ? clamp((now - this.dockStartedAt) / DOCK_DWELL_MS, 0, 1)
        : (this.dockTriggered ? 1 : 0),
      tracking,
      delegate: this._delegate
    });
  }

  /**
   * Which element a hand is shaped like, or null.
   *
   * One classifier, used by both hands. Two would be two sets of rules that
   * could disagree, and a player whose off hand means something different from
   * their drawing hand has no way to discover why.
   *
   * @returns {'fire'|'water'|'earth'|'wind'|null}
   */
  _poseOf(landmarks) {
    // A ratio rather than a bare comparison: two distances from the wrist with
    // no margin flip back and forth on noise near the threshold, which is what
    // makes a pose read as three different elements in as many frames.
    const isExtended = (tip, pip) =>
      distance(landmarks[tip], landmarks[0]) > distance(landmarks[pip], landmarks[0]) * EXTEND_RATIO;
    const fingers = {
      thumb: isExtended(4, 3), index: isExtended(8, 6), middle: isExtended(12, 10), ring: isExtended(16, 14), pinky: isExtended(20, 18)
    };
    const four = [fingers.index, fingers.middle, fingers.ring, fingers.pinky];
    // A closed fist is four fingers curled AND the thumb in. Without the thumb
    // term a thumbs-up reads as a fist and silently selects stone.
    if (!four.some(Boolean) && !fingers.thumb) return 'earth';
    if (fingers.thumb && four.every(Boolean)) return 'wind';
    if (fingers.index && fingers.middle && !fingers.ring && !fingers.pinky) return 'water';
    if (fingers.index && fingers.pinky && !fingers.middle && !fingers.ring) return 'fire';
    return null;
  }

  _trackPose(landmarks, now) {
    const next = this._poseOf(landmarks);

    // Guard 3: a pose has to agree with itself for several consecutive frames
    // before it is believed at all.
    if (next === this._candidate) this._agreed += 1;
    else { this._candidate = next; this._agreed = 1; }
    if (this._agreed < AGREE_FRAMES) return;

    if (next !== this.pose) {
      this.pose = next;
      this.poseStartedAt = now;
      this.poseTriggered = false;
    }
    if (next && this._ring) {
      this._ring.style.setProperty('--hold', `${Math.min(1, (now - this.poseStartedAt) / POSE_HOLD_MS)}`);
      this._mirror?.classList.add('is-pose');
    } else {
      this._mirror?.classList.remove('is-pose');
    }
    if (next && !this.poseTriggered && now - this.poseStartedAt >= POSE_HOLD_MS && now >= this._refractoryUntil) {
      this.poseTriggered = true;
      this._refractoryUntil = now + REFRACTORY_MS;
      this.onElement?.(next);
      this.onStatus?.(`${next === 'wind' ? 'Gale' : next[0].toUpperCase() + next.slice(1)} answers your pose.`, 'tracking');
    }
  }

  _trackDock(rawX, rawY, now) {
    const target = document.elementFromPoint(rawX * window.innerWidth, rawY * window.innerHeight)?.closest?.('[data-element]');
    // Scoped to the dock. The Workshop's preset tiles carry `data-element` too,
    // so a hand resting over one used to take that element after 400 ms without
    // applying the preset it was resting on — half of an action nobody asked
    // for. Only a slot inside `[data-dock]` counts.
    const next = target?.closest?.('[data-dock]') ? (target.dataset?.element ?? null) : null;
    if (next !== this.dockElement) {
      this.dockElement = next;
      this.dockStartedAt = now;
      this.dockTriggered = false;
    }
    if (next && !this.dockTriggered && now - this.dockStartedAt >= DOCK_DWELL_MS) {
      this.dockTriggered = true;
      this.onElement?.(next === 'air' ? 'wind' : next);
      this.onStatus?.(`${next[0].toUpperCase() + next.slice(1)} rests in your hand.`, 'tracking');
    }
  }

  _resetPose() {
    this.pose = null;
    this.poseStartedAt = 0;
    this.poseTriggered = false;
    this.dockElement = null;
    this.dockStartedAt = 0;
    this.dockTriggered = false;
    this._mirror?.classList.remove('is-pose');
  }

  /**
   * Draw both hands over the preview.
   *
   * The off hand is drawn faint. It is doing something real — it holds the
   * element the line is currently being drawn with — and a player who cannot
   * see it being tracked has no way to tell "my pose was not read" from "the
   * camera cannot see that hand at all".
   */
  _drawMirror(landmarks, offLandmarks = null) {
    if (!this._canvas || !this._context || !this._video) return;
    const width = this._video.videoWidth || 320;
    const height = this._video.videoHeight || 240;
    if (this._canvas.width !== width) {
      this._canvas.width = width;
      this._canvas.height = height;
    }
    const ctx = this._context;
    ctx.clearRect(0, 0, width, height);
    const accent = getComputedStyle(this._mirror).getPropertyValue('--hand-accent') || '#bfe8df';
    if (offLandmarks) this._paintHand(ctx, offLandmarks, width, height, accent, 0.38);
    if (landmarks) this._paintHand(ctx, landmarks, width, height, accent, 1);
  }

  _paintHand(ctx, landmarks, width, height, accent, alpha) {
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = accent;
    ctx.lineWidth = 2.4;
    ctx.lineCap = 'round';
    for (const [from, to] of HAND_CONNECTIONS) {
      ctx.beginPath();
      // Mirrored, like everything else that reaches the player: they are
      // looking at themselves, not at a camera feed of themselves.
      ctx.moveTo((1 - landmarks[from].x) * width, landmarks[from].y * height);
      ctx.lineTo((1 - landmarks[to].x) * width, landmarks[to].y * height);
      ctx.stroke();
    }
    ctx.fillStyle = accent;
    for (const point of landmarks) {
      ctx.beginPath();
      ctx.arc((1 - point.x) * width, point.y * height, 3.2, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }

  stop() {
    // Invalidate a pending getUserMedia / dynamic-import sequence before
    // tearing down current resources. A late permission result then closes its
    // own stream instead of resurrecting the mirror after the user skipped.
    this._startAttempt++;
    this._startPromise = null;
    // A stale lift would keep raising pointer strokes after the camera is gone.
    this.lift = 0;
    this.spread = 0;
    this.input.lift = 0;
    this.input.spread = 0;
    this.engaged = false;
    this.wake = 0;
    this._wakeStart = 0;
    cancelAnimationFrame(this._raf);
    this._raf = 0;
    if (this.isDrawing) this.input.emit('draw:end', this.filtered);
    this.isDrawing = false;
    this.input.isDrawing = false;
    this.active = false;
    this._landmarker?.close?.();
    this._landmarker = null;
    this._stream?.getTracks().forEach((track) => track.stop());
    this._stream = null;
    if (this._mirror) {
      this._mirror.removeEventListener('pointerdown', this._onMirrorPointerDown);
      this._mirror.removeEventListener('pointermove', this._onMirrorPointerMove);
      this._mirror.removeEventListener('pointerup', this._onMirrorPointerUp);
      this._mirror.removeEventListener('pointercancel', this._onMirrorPointerUp);
      this._mirror.removeEventListener('lostpointercapture', this._onMirrorPointerUp);
    }
    window.removeEventListener('resize', this._onMirrorResize);
    this._mirrorDrag = null;
    this._mirror?.remove();
    // Hot reloads and interrupted browser permission flows can leave a mirror
    // from an instance that no longer owns a stream. It never needs to survive
    // a stop: remove any such orphan so pointer fallback is visually clean.
    document.querySelectorAll('.hand-mirror').forEach((mirror) => mirror.remove());
    this._mirror = null;
    this._video = null;
    this._canvas = null;
    this._context = null;
    this._filter = null;
    this._delegate = null;
    // These pointed into the mirror that was just removed.
    this._label = null;
    this._ring = null;
    this.dockElement = null;
    this.dockStartedAt = 0;
    this.dockTriggered = false;
    // One last word, so the panel stops asserting things that are no longer
    // true. `_publish` would be swallowed by its own throttle here, and the
    // point of this call is that it is the final one.
    this._publishedAt = 0;
    this.onState?.({
      engaged: false, wake: 0, pose: null, hold: 0, pinch: 0,
      lift: 0, spread: 0, dock: null, dockHold: 0, offHand: null,
      tracking: 'lost', delegate: null
    });
  }

  dispose() {
    this.stop();
    window.removeEventListener(TO_UI.SELECTED, this._onElementAccent);
  }
}
