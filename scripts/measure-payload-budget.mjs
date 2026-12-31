#!/usr/bin/env node
/** Measure the remote-world incremental payload against the PRD budgets. */

import { readFile, stat, writeFile, mkdir } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import path from 'node:path';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const CATALOG = process.env.FYE_CATALOG_URL ?? 'https://avatar.wzrd.tech/api/worlds';
const MOBILE_BUDGET = 5_000_000;
const DESKTOP_BUDGET = 10_000_000;

async function sizeAt(url) {
  const response = await fetch(url, { method: 'HEAD', headers: { 'user-agent': 'fye-world-operator/1.0' } });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return Number(response.headers.get('content-length'));
}

async function gzipSize(file) {
  return gzipSync(await readFile(file)).length;
}

const response = await fetch(CATALOG, { headers: { 'user-agent': 'fye-world-operator/1.0' } });
if (!response.ok) throw new Error(`catalog HTTP ${response.status}`);
const catalog = await response.json();
const manifest = JSON.parse(await readFile(path.join(ROOT, 'dist', 'client', '.vite', 'manifest.json'), 'utf8'));
const worldEntry = manifest['src/world/WorldManager.js'];
if (!worldEntry) throw new Error('build manifest does not contain src/world/WorldManager.js; run npm run build first');
const worldChunk = path.join(ROOT, 'dist', 'client', worldEntry.file);
const worldChunkGzip = await gzipSize(worldChunk);

const worlds = {};
for (const entry of catalog.worlds ?? []) {
  const colliderBytes = (await stat(path.join(ROOT, 'public', 'colliders', `${entry.slug}.glb`))).size;
  const splat100k = await sizeAt(entry.splat100kUrl);
  const splat500k = entry.splat500kUrl ? await sizeAt(entry.splat500kUrl) : splat100k;
  const mobile = splat100k + colliderBytes + worldChunkGzip;
  const desktop = splat500k + colliderBytes + worldChunkGzip;
  worlds[entry.slug] = {
    splat100kBytes: splat100k,
    splat500kBytes: splat500k,
    colliderBytes,
    deferredWorldChunkGzipBytes: worldChunkGzip,
    mobileIncrementalBytes: mobile,
    desktopIncrementalBytes: desktop,
    pass: mobile <= MOBILE_BUDGET && desktop <= DESKTOP_BUDGET
  };
  console.log(`${entry.slug}: mobile ${mobile} / ${MOBILE_BUDGET}, desktop ${desktop} / ${DESKTOP_BUDGET}`);
}

await mkdir(path.join(ROOT, 'world-readiness'), { recursive: true });
await writeFile(path.join(ROOT, 'world-readiness', 'payload-budget.json'), `${JSON.stringify({
  generatedAt: new Date().toISOString(),
  budgets: { mobileIncrementalBytes: MOBILE_BUDGET, desktopIncrementalBytes: DESKTOP_BUDGET },
  worlds
}, null, 2)}\n`);
