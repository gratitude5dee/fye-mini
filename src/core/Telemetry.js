/**
 * Small runtime performance probe.
 *
 * It is intentionally boring: renderer counters the engine already collects,
 * frame times the game already pays for, and one DOM node only when `?debug=1`
 * is present. The same snapshot is exposed at `window.app.telemetry.snapshot()`
 * so browser tests and device evidence do not depend on reading pixels.
 */
export class Telemetry {
  constructor({ gl, post, worlds, quality }) {
    this.gl = gl;
    this.post = post;
    this.worlds = worlds;
    this.quality = quality;
    this.samples = new Float32Array(180);
    this.cursor = 0;
    this.filled = 0;
    this.enabled = typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('debug');
    this.node = null;
    this._nextDomUpdate = 0;
    if (this.enabled) {
      this.node = document.createElement('pre');
      this.node.id = 'fye-telemetry';
      this.node.setAttribute('aria-hidden', 'true');
      this.node.style.cssText = 'position:fixed;left:10px;top:10px;z-index:200;margin:0;padding:8px 10px;color:#dff8ef;background:#000b;border-radius:8px;font:11px/1.35 monospace;pointer-events:none;white-space:pre';
      document.body.appendChild(this.node);
    }
  }

  frame(rawDelta) {
    this.samples[this.cursor] = rawDelta * 1000;
    this.cursor = (this.cursor + 1) % this.samples.length;
    if (this.filled < this.samples.length) this.filled++;

    if (!this.node) return;
    const now = performance.now();
    if (now < this._nextDomUpdate) return;
    this._nextDomUpdate = now + 250;
    const s = this.snapshot();
    this.node.textContent = [
      `frame ${s.frameMs.median.toFixed(1)}ms med / ${s.frameMs.p95.toFixed(1)}ms p95`,
      `draws ${s.drawCalls} · tris ${s.triangles}`,
      `passes ${s.passes} · splats ${s.splats}`,
      `textures ${s.textures} · geometries ${s.geometries}`,
      `tier ${s.qualityTier} · pixel ${s.pixelRatio}x`
    ].join('\n');
  }

  _percentile(sorted, q) {
    if (!sorted.length) return 0;
    return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))];
  }

  snapshot() {
    const sorted = Array.from(this.samples.slice(0, this.filled)).sort((a, b) => a - b);
    const render = this.gl.info.render;
    const memory = this.gl.info.memory;
    return {
      frameMs: {
        median: this._percentile(sorted, 0.5),
        p95: this._percentile(sorted, 0.95),
        samples: this.filled
      },
      drawCalls: render.calls,
      triangles: render.triangles,
      points: render.points,
      lines: render.lines,
      textures: memory.textures,
      geometries: memory.geometries,
      programs: this.gl.info.programs?.length ?? 0,
      passes: this.post?.passCount?.() ?? 0,
      splats: this.worlds?.splatCount?.() ?? 0,
      qualityTier: this.quality?.tier ?? 'unknown',
      pixelRatio: this.gl.getPixelRatio(),
      preserveDrawingBuffer: this.gl.getContextAttributes().preserveDrawingBuffer
    };
  }

  dispose() {
    this.node?.remove();
    this.node = null;
  }
}
