#!/usr/bin/env node
/**
 * Optimize approved Marble collision meshes for browser delivery.
 *
 * The upstream colliders are accurate visual-mesh exports, not game collision
 * budgets: several megabytes and, in Sky Sanctuary's case, more triangles than
 * the release target. This script keeps the upstream URL as the source of
 * truth, welds/simplifies/quantizes a deterministic local copy, and writes
 * evidence an operator can review before publishing catalog metadata.
 *
 * Usage:
 *   node scripts/optimize-colliders.mjs [--catalog https://avatar.wzrd.tech/api/worlds]
 */

import { mkdir, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { dedup, prune, quantize, simplify, weld } from '@gltf-transform/functions';
import { MeshoptSimplifier } from 'meshoptimizer';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const OUT_DIR = path.join(ROOT, 'public', 'colliders');
const SOURCE_DIR = path.join(ROOT, 'output', 'world-collider-sources');
const EVIDENCE_DIR = path.join(ROOT, 'world-readiness');
const MAX_BYTES = 1_000_000;
const MAX_TRIANGLES = 150_000;
const RATIOS = [0.5, 0.4, 0.35, 0.3, 0.25, 0.2];

const args = process.argv.slice(2);
const catalogUrl = args[args.indexOf('--catalog') + 1] || 'https://avatar.wzrd.tech/api/worlds';

function stats(document) {
  let triangles = 0;
  let vertices = 0;
  for (const mesh of document.getRoot().listMeshes()) {
    for (const primitive of mesh.listPrimitives()) {
      const position = primitive.getAttribute('POSITION');
      vertices += position?.getCount() ?? 0;
      triangles += (primitive.getIndices()?.getCount() ?? position?.getCount() ?? 0) / 3;
    }
  }
  return { triangles: Math.round(triangles), vertices };
}

async function fetchJson(url) {
  const response = await fetch(url, { headers: { 'user-agent': 'fye-world-operator/1.0' } });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.json();
}

async function download(url, file) {
  if (existsSync(file)) return;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  await writeFile(file, Buffer.from(await response.arrayBuffer()));
}

await MeshoptSimplifier.ready;
await mkdir(OUT_DIR, { recursive: true });
await mkdir(SOURCE_DIR, { recursive: true });
await mkdir(EVIDENCE_DIR, { recursive: true });

const catalog = await fetchJson(catalogUrl);
const evidence = {};
for (const world of catalog.worlds ?? []) {
  if (!world.colliderUrl) continue;
  const source = path.join(SOURCE_DIR, `${world.slug}.source.glb`);
  await download(world.colliderUrl, source);
  let selected = null;
  for (const ratio of RATIOS) {
    const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
    const document = await io.read(source);
    const before = stats(document);
    await document.transform(
      dedup(),
      weld(),
      simplify({ simplifier: MeshoptSimplifier, ratio, error: 0.001 }),
      prune(),
      quantize()
    );
    const after = stats(document);
    const out = path.join(OUT_DIR, `${world.slug}.glb`);
    await io.write(out, document);
    const { size } = await stat(out);
    selected = { ratio, bytes: size, ...after, before };
    if (size <= MAX_BYTES && after.triangles <= MAX_TRIANGLES) break;
  }

  const sourceStat = await stat(source);
  evidence[world.slug] = {
    source: world.colliderUrl,
    output: `/colliders/${world.slug}.glb`,
    originalBytes: sourceStat.size,
    optimizedBytes: selected.bytes,
    originalTriangles: selected.before.triangles,
    triangles: selected.triangles,
    vertices: selected.vertices,
    simplifyRatio: selected.ratio,
    passes: {
      bytes: selected.bytes <= MAX_BYTES,
      triangles: selected.triangles <= MAX_TRIANGLES
    }
  };
  console.log(`${world.slug}: ${sourceStat.size} → ${selected.bytes} bytes, ${selected.before.triangles} → ${selected.triangles} triangles`);
}

await writeFile(
  path.join(EVIDENCE_DIR, 'collider-optimization.json'),
  `${JSON.stringify({ generatedAt: new Date().toISOString(), budgets: { bytes: MAX_BYTES, triangles: MAX_TRIANGLES }, worlds: evidence }, null, 2)}\n`
);
