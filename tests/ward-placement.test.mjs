import test from 'node:test';
import assert from 'node:assert/strict';
import { Scene } from 'three';
import { Ward } from '../src/game/Ward.js';

test('ward stone placement veto omits the stone instead of falling back', () => {
  const ward = new Ward(new Scene());
  ward.setRite(3, '#bfe8df', { x: 0, z: 0 }, null, (x, z, index) => (
    index === 2 ? null : { x, z, y: 1 }
  ));

  assert.equal(ward.stones[0].mesh.visible, true);
  assert.equal(ward.stones[1].mesh.visible, true);
  assert.equal(ward.stones[2].mesh.visible, false);
});

test('ghost suggestion targets the nearest unordered waystone, not the first in storage order', async () => {
  const { GhostLine } = await import('../src/game/GhostLine.js');
  const { Scene } = await import('three');
  const ghost = new GhostLine(new Scene());
  ghost.show({ x: 0, y: 0, z: 0 }, {
    waystones: [
      { x: 8, z: 0, radius: 1 },
      { x: 2, z: 0, radius: 1 }
    ],
    hazards: []
  });
  const end = ghost._points.at(-1);
  assert.equal(end.x, 2);
  assert.ok(Math.abs(end.z) < 1e-9);
  ghost.dispose();
});
