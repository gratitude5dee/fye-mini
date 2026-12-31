#!/usr/bin/env node
/**
 * Executable world-readiness gate.
 *
 * A world is not "ready" because a Marble job finished. It is ready when the
 * exact shipped collider passes byte/triangle budgets, the calibrated spawn and
 * ritual circle raycast as continuous ground, generated rites can be placed on
 * that ground, and operator evidence exists for the visual/performance checks
 * a geometry script cannot honestly perform.
 *
 * Exit 0 means every automated geometry/budget gate passed. The report also
 * carries `operatorReady`; missing screenshot or device evidence is explicit
 * rather than silently assumed.
 */

import { existsSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { Group, Mesh, Raycaster, Vector3 } from 'three';
import { MeshBVH, acceleratedRaycast } from 'three-mesh-bvh';
import { generateRite, isLayoutSolvable } from '../src/game/layouts.js';

Mesh.prototype.raycast = acceleratedRaycast;

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const READINESS = path.join(ROOT, 'world-readiness');
const CATALOG = process.env.FYE_CATALOG_URL ?? 'https://avatar.wzrd.tech/api/worlds';
const down = new Vector3(0, -1, 0);
const round = (value, places = 3) => Number(value.toFixed(places));

async function json(file) { return JSON.parse(await readFile(file, 'utf8')); }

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

function snapGround(meshes, x, z) {
  const direct = groundAt(meshes, x, z);
  if (direct !== null) return { y: direct, snapped: false };
  for (const radius of [0.6, 1.2, 1.8, 2.4]) {
    for (let step = 0; step < 8; step++) {
      const angle = step / 8 * Math.PI * 2;
      const y = groundAt(meshes, x + Math.cos(angle) * radius, z + Math.sin(angle) * radius);
      if (y !== null) return { y, snapped: true };
    }
  }
  return null;
}

function measureCircle(meshes, x, z, radius) {
  let total = 0;
  let hits = 0;
  const heights = new Map();
  for (let dx = -radius; dx <= radius; dx += 1) {
    for (let dz = -radius; dz <= radius; dz += 1) {
      if (dx * dx + dz * dz > radius * radius) continue;
      total++;
      const y = groundAt(meshes, x + dx, z + dz);
      if (y !== null) {
        hits++;
        heights.set(`${dx},${dz}`, y);
      }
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
  return {
    coverage: hits / total,
    continuity: links ? continuous / links : 0,
    meanStep: links ? stepTotal / links : Infinity
  };
}

function validateSpawnAndAnchor(entry, calibration, meshes) {
  const spawnGround = groundAt(meshes, calibration.spawn.x, calibration.spawn.z);
  const anchorGround = groundAt(meshes, calibration.ritualAnchor.x, calibration.ritualAnchor.z);
  const circle = measureCircle(meshes, calibration.ritualAnchor.x, calibration.ritualAnchor.z, calibration.ritualAnchor.radius);
  return {
    spawnGround,
    anchorGround,
    circle,
    pass: spawnGround !== null && anchorGround !== null &&
      Math.abs(spawnGround - calibration.spawn.y) <= 0.2 &&
      Math.abs(anchorGround - calibration.ritualAnchor.y) <= 0.2 &&
      circle.coverage >= 0.98 && circle.continuity >= 0.9 && circle.meanStep <= 0.5
  };
}

function validateTraversal(calibration, meshes) {
  let clearDirections = 0;
  const details = [];
  for (let direction = 0; direction < 8; direction++) {
    const angle = direction / 8 * Math.PI * 2;
    let previous = calibration.spawn.y;
    let clear = true;
    for (let distance = 1; distance <= calibration.ritualAnchor.radius; distance += 1) {
      const x = calibration.spawn.x + Math.cos(angle) * distance;
      const z = calibration.spawn.z + Math.sin(angle) * distance;
      const y = groundAt(meshes, x, z);
      if (y === null || Math.abs(y - previous) > 1.35) { clear = false; break; }
      previous = y;
    }
    if (clear) clearDirections++;
    details.push({ direction, clear });
  }
  return { clearDirections, details, pass: clearDirections >= 4 };
}

function validateRitePlacement(slug, calibration, meshes) {
  const lines = generateRite(`readiness:${slug}`, 3, 0);
  const results = [];
  for (const layout of lines) {
    if (!isLayoutSolvable(layout)) {
      results.push({ pass: false, reason: 'solver rejected generated layout' });
      continue;
    }
    let rotationPassed = false;
    let bestSevere = Infinity;
    for (let rotation = 0; rotation < 8; rotation++) {
      const angle = rotation * Math.PI / 4;
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      let severe = 0;
      for (const feature of [...layout.waystones, ...layout.hazards]) {
        const x = calibration.ritualAnchor.x + feature.x * cos - feature.z * sin;
        const z = calibration.ritualAnchor.z + feature.x * sin + feature.z * cos;
        const ground = snapGround(meshes, x, z);
        if (!ground || Math.abs(ground.y - calibration.ritualAnchor.y) > 1.35) severe++;
      }
      bestSevere = Math.min(bestSevere, severe);
      if (severe === 0) rotationPassed = true;
    }
    results.push({ pass: rotationPassed, bestSevere });
  }
  return { lines: results, pass: results.every((line) => line.pass) };
}

const catalogResponse = await fetch(CATALOG, { headers: { 'user-agent': 'fye-world-operator/1.0' } });
if (!catalogResponse.ok) throw new Error(`catalog HTTP ${catalogResponse.status}`);
const catalog = await catalogResponse.json();
const calibrationFile = await json(path.join(READINESS, 'calibration.json'));
const optimization = await json(path.join(READINESS, 'collider-optimization.json'));
const payloadBudget = await json(path.join(READINESS, 'payload-budget.json'));
const report = { generatedAt: new Date().toISOString(), catalog: CATALOG, worlds: {}, automatedPass: true, operatorReady: true };
let failed = false;

for (const entry of catalog.worlds ?? []) {
  const calibration = calibrationFile.worlds[entry.slug];
  const optimized = optimization.worlds[entry.slug];
  if (!calibration || !optimized) {
    report.worlds[entry.slug] = { pass: false, reason: 'missing calibration or collider optimization evidence' };
    failed = true;
    continue;
  }
  const meshes = await loadCollider(entry);
  const colliderPath = path.join(ROOT, 'public', 'colliders', `${entry.slug}.glb`);
  const bytes = (await stat(colliderPath)).size;
  const geometry = validateSpawnAndAnchor(entry, calibration, meshes);
  const traversal = validateTraversal(calibration, meshes);
  const rites = validateRitePlacement(entry.slug, calibration, meshes);
  const payload = payloadBudget.worlds[entry.slug];
  const visualEvidence = existsSync(path.join(READINESS, 'visual', `${entry.slug}.jpg`)) || existsSync(path.join(READINESS, 'visual', `${entry.slug}.png`));
  const performanceEvidence = existsSync(path.join(READINESS, 'performance', `${entry.slug}.json`));
  const automated = Boolean(
    optimized.passes.bytes && optimized.passes.triangles && bytes <= 1_000_000 &&
    payload?.pass && geometry.pass && traversal.pass && rites.pass
  );
  const operatorReady = automated && visualEvidence && performanceEvidence;
  report.worlds[entry.slug] = {
    automated,
    operatorReady,
    collider: { bytes, triangles: optimized.triangles, pass: optimized.passes.bytes && optimized.passes.triangles },
    payload: payload ? { ...payload, pass: Boolean(payload.pass) } : { pass: false, reason: 'missing payload-budget.json' },
    calibration,
    geometry: {
      pass: geometry.pass,
      spawnGround: round(geometry.spawnGround ?? NaN),
      anchorGround: round(geometry.anchorGround ?? NaN),
      circle: {
        coverage: round(geometry.circle.coverage, 4),
        continuity: round(geometry.circle.continuity, 4),
        meanStep: round(geometry.circle.meanStep, 4)
      }
    },
    traversal: { pass: traversal.pass, clearDirections: traversal.clearDirections },
    rites,
    evidence: { visual: visualEvidence, performance: performanceEvidence }
  };
  if (!automated) failed = true;
  if (!operatorReady) report.operatorReady = false;
  if (!automated) report.automatedPass = false;
}

await mkdir(READINESS, { recursive: true });
await writeFile(path.join(READINESS, 'latest-report.json'), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ automatedPass: report.automatedPass, operatorReady: report.operatorReady, worlds: Object.fromEntries(Object.entries(report.worlds).map(([slug, world]) => [slug, { automated: world.automated, operatorReady: world.operatorReady }])) }, null, 2));
process.exitCode = failed ? 1 : 0;
