/**
 * Thin local-first facade for remote worlds.
 *
 * The Spark splat runtime is large and only needed after the player chooses a
 * remote destination. Keeping it behind a dynamic import prevents world
 * rendering code from becoming part of the first boot bundle while preserving
 * the synchronous local-floor fallback the rest of the app expects.
 */
export class LazyWorldManager {
  constructor({ renderer, scene }) {
    this.renderer = renderer;
    this.scene = scene;
    this.impl = null;
    this.qualityTier = 'high';
    this._loadModule = null;
  }

  get active() { return Boolean(this.impl?.active); }
  get entry() { return this.impl?.entry ?? null; }
  get loading() { return Boolean(this.impl?.loading); }

  splatCount() {
    return this.impl?.splatCount?.() ?? 0;
  }

  async _module() {
    this._loadModule ??= import('./WorldManager.js');
    return this._loadModule;
  }

  async _instance() {
    if (this.impl) return this.impl;
    const { WorldManager } = await this._module();
    if (!this.impl) {
      this.impl = new WorldManager({ renderer: this.renderer, scene: this.scene });
      this.impl.setQualityTier(this.qualityTier);
    }
    return this.impl;
  }

  async load(entry) {
    const worlds = await this._instance();
    return worlds.load(entry);
  }

  unload() {
    this.impl?.unload();
  }

  groundAt(point, out) {
    if (this.impl) return this.impl.groundAt(point, out);
    out.set(point.x, 0, point.z);
    return true;
  }

  canTraverse(from, to) {
    return this.impl ? this.impl.canTraverse(from, to) : true;
  }

  projectRay(ray, out) {
    return this.impl?.projectRay(ray, out) ?? null;
  }

  isWithinRitualArea(position) {
    return this.impl?.isWithinRitualArea(position) ?? true;
  }

  setQualityTier(tier) {
    this.qualityTier = tier;
    this.impl?.setQualityTier(tier);
  }

  dispose() {
    this.impl?.dispose();
    this.impl = null;
  }
}
