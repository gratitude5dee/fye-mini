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
