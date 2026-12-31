#!/usr/bin/env node
/**
 * Derive geometric spawn/ritual anchors from the optimized collision meshes.
 *
 * This does not guess from the splat image and does not accept the Marble
 * transform as proof. It raycasts the exact collision asset the runtime will
 * load, scores real landing circles near the authored centre of each world,
 * and writes `world-readiness/calibration.json` for operator review.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { Group, Mesh, Raycaster, Vector3 } from 'three';
import { MeshBVH, acceleratedRaycast } from 'three-mesh-bvh';
import { generateRite } from '../src/game/layouts.js';

Mesh.prototype.raycast = acceleratedRaycast;

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const OUT = path.join(ROOT, 'world-readiness', 'calibration.json');
const CATALOG = process.env.FYE_CATALOG_URL ?? 'https://avatar.wzrd.tech/api/worlds';
const RADIUS = 9;
const down = new Vector3(0, -1, 0);

const round = (value, places = 3) => Number(value.toFixed(places));

async function catalog() {
  const response = await fetch(CATALOG, { headers: { 'user-agent': 'fye-world-operator/1.0' } });
  if (!response.ok) throw new Error(`catalog HTTP ${response.status}`);
  return response.json();
}

async function loadCollider(entry) {
  const bytes = await readFile(path.join(ROOT, 'public', 'colliders', `${entry.slug}.glb`));
  const gltf = await new GLTFLoader().parseAsync(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), '');
  const group = new Group();
  group.rotation.x = Math.PI;
  group.scale.setScalar(entry.metricScaleFactor);
  group.position.y = -entry.groundPlaneOffset;
  const calibrated = new Group();
  const transform = entry.colliderTransform ?? {};
  calibrated.position.set(transform.x ?? 0, transform.y ?? 0, transform.z ?? 0);
  calibrated.rotation.set(transform.rx ?? 0, transform.ry ?? 0, transform.rz ?? 0);
  calibrated.scale.setScalar(transform.scale ?? 1);
  calibrated.add(gltf.scene);
  group.add(calibrated);
  group.updateMatrixWorld(true);
  const meshes = [];
  gltf.scene.traverse((node) => {
    if (node.isMesh) {
      node.geometry.boundsTree = new MeshBVH(node.geometry);
      meshes.push(node);
    }
  });
  return meshes;
}

function groundAt(meshes, x, z, fromY = 120) {
  const ray = new Raycaster(new Vector3(x, fromY, z), down, 0, 400);
  return ray.intersectObjects(meshes, false)[0]?.point.y ?? null;
}

function measureCircle(meshes, x, z, radius = RADIUS) {
  const centreY = groundAt(meshes, x, z);
  if (centreY === null) return null;
  const heights = new Map();
  let total = 0;
  let hits = 0;
  for (let dx = -radius; dx <= radius; dx += 1) {
    for (let dz = -radius; dz <= radius; dz += 1) {
      if (dx * dx + dz * dz > radius * radius) continue;
      total++;
      const y = groundAt(meshes, x + dx, z + dz);
      if (y === null) continue;
      hits++;
      heights.set(`${dx},${dz}`, y);
    }
  }
  let links = 0;
  let continuous = 0;
  let stepTotal = 0;
  for (const [key, y] of heights) {
    const [dx, dz] = key.split(',').map(Number);
    for (const [nx, nz] of [[dx + 1, dz], [dx, dz + 1]]) {
      const next = heights.get(`${nx},${nz}`);
      if (next === undefined) continue;
      links++;
      const step = Math.abs(next - y);
      stepTotal += step;
      if (step <= 1.1) continuous++;
    }
  }
  const coverage = hits / total;
  const continuity = links ? continuous / links : 0;
  const meanStep = links ? stepTotal / links : 0;
  // A walkable court may slope; what it may not do is vanish or step between
  // terraces inside the rite circle. Continuity is therefore the gate, while
  // meanStep only breaks ties toward calmer ground.
  const score = coverage * 0.25 + continuity * 0.75 - meanStep * 0.08;
  return { y: centreY, coverage, agreement: continuity, rmse: meanStep, score };
}

function candidateScore(measured, x, z) {
  return measured.score - Math.hypot(x, z) * 0.006;
}

function findAnchor(meshes) {
  let best = null;
  const consider = (x, z) => {
    const measured = measureCircle(meshes, x, z);
    if (!measured) return;
    const scored = { x, z, ...measured, score: candidateScore(measured, x, z) };
    if (!best || scored.score > best.score) best = scored;
  };
  for (let x = -14; x <= 14; x += 2) for (let z = -14; z <= 14; z += 2) consider(x, z);
  if (!best) throw new Error('no collision surface found near world centre');
  const coarse = best;
  best = null;
  for (let x = coarse.x - 1.75; x <= coarse.x + 1.75; x += 0.25) {
    for (let z = coarse.z - 1.75; z <= coarse.z + 1.75; z += 0.25) consider(x, z);
  }
  return best;
}

function snapGround(meshes, x, z) {
  const direct = groundAt(meshes, x, z);
  if (direct !== null) return direct;
  for (const radius of [0.6, 1.2, 1.8, 2.4]) {
    for (let step = 0; step < 8; step++) {
      const angle = step / 8 * Math.PI * 2;
      const y = groundAt(meshes, x + Math.cos(angle) * radius, z + Math.sin(angle) * radius);
      if (y !== null) return y;
    }
  }
  return null;
}

/**
 * Count features a deterministic proof rite cannot ground near a candidate.
 * The runtime rotates a rigid generated layout and may choose any rotation, so
 * the candidate passes when every line has one zero-severity rotation.
 */
function worstRiteSeverity(slug, meshes, x, z, centreY) {
  let worst = 0;
  for (const layout of generateRite(`readiness:${slug}`, 3, 0)) {
    let best = Infinity;
    for (let rotation = 0; rotation < 8; rotation++) {
      const angle = rotation * Math.PI / 4;
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      let severe = 0;
      for (const feature of [...layout.waystones, ...layout.hazards]) {
        const fx = x + feature.x * cos - feature.z * sin;
        const fz = z + feature.x * sin + feature.z * cos;
        const y = snapGround(meshes, fx, fz);
        if (y === null || Math.abs(y - centreY) > 1.35) severe++;
      }
      best = Math.min(best, severe);
    }
    worst = Math.max(worst, best);
    if (worst > 0) break;
  }
  return worst;
}

/** Prefer the geometric best, but repair it locally when the proof rite fails. */
function chooseRiteSafeAnchor(slug, meshes, best) {
  if (worstRiteSeverity(slug, meshes, best.x, best.z, best.y) === 0) return best;
  const candidates = [];
  for (let dx = -1.75; dx <= 1.75; dx += 0.25) {
    for (let dz = -1.75; dz <= 1.75; dz += 0.25) {
      if (dx === 0 && dz === 0) continue;
      const x = best.x + dx;
      const z = best.z + dz;
      const measured = measureCircle(meshes, x, z);
      if (!measured) continue;
      candidates.push({ x, z, ...measured, score: candidateScore(measured, x, z) });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  for (const candidate of candidates) {
    if (worstRiteSeverity(slug, meshes, candidate.x, candidate.z, candidate.y) === 0) return candidate;
  }
  return best;
}

const payload = await catalog();
const worlds = {};
for (const entry of payload.worlds ?? []) {
  const meshes = await loadCollider(entry);
  const best = chooseRiteSafeAnchor(entry.slug, meshes, findAnchor(meshes));
  const y = groundAt(meshes, best.x, best.z);
  worlds[entry.slug] = {
    colliderTransform: {
      x: entry.colliderTransform?.x ?? 0,
      y: entry.colliderTransform?.y ?? 0,
      z: entry.colliderTransform?.z ?? 0,
      rx: entry.colliderTransform?.rx ?? 0,
      ry: entry.colliderTransform?.ry ?? 0,
      rz: entry.colliderTransform?.rz ?? 0,
      scale: entry.colliderTransform?.scale ?? 1
    },
    spawn: { x: round(best.x), y: round(y), z: round(best.z), yaw: 0 },
    ritualAnchor: { x: round(best.x), y: round(y), z: round(best.z), radius: RADIUS },
    evidence: {
      coverage: round(best.coverage, 4),
      continuity: round(best.agreement, 4),
      meanStep: round(best.rmse, 4),
      score: round(best.score, 4)
    }
  };
  console.log(`${entry.slug}: anchor (${round(best.x)}, ${round(y)}, ${round(best.z)}) score ${round(best.score, 3)}`);
}

await mkdir(path.dirname(OUT), { recursive: true });
await writeFile(OUT, `${JSON.stringify({ generatedAt: new Date().toISOString(), radius: RADIUS, worlds }, null, 2)}\n`);
