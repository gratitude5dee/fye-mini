import test from 'node:test';
import assert from 'node:assert/strict';
import { PerspectiveCamera, Vector3 } from 'three';
import { PathDrawer } from '../src/input/PathDrawer.js';

function camera() {
  const cam = new PerspectiveCamera(50, 1, 0.1, 100);
  cam.position.set(0, 8, 8);
  cam.lookAt(0, 0, 0);
  cam.updateMatrixWorld();
  return cam;
}

test('active terrain misses reject a stroke instead of falling through to the ritual plane', () => {
  const drawer = new PathDrawer(camera());
  drawer.setProjector(() => null);
  let rejected = 0;
  drawer.on('reject', () => rejected++);
  assert.equal(drawer.begin({ x: 0, y: 0 }), 0);
  assert.equal(rejected, 1);
  assert.equal(drawer.active, false);
  drawer.dispose?.();
});

test('no active terrain still falls back to the local ritual plane', () => {
  const drawer = new PathDrawer(camera());
  drawer.setProjector(() => undefined);
  const id = drawer.begin({ x: 0, y: 0 });
  assert.ok(id > 0);
  assert.equal(drawer.active, true);
  assert.ok(Number.isFinite(drawer.samples[0].x));
  drawer.end();
});
