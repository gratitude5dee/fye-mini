#!/usr/bin/env node
/**
 * Capture the operator evidence the readiness gate cannot derive from geometry:
 * one real rendered view and one runtime telemetry snapshot per remote world.
 *
 * Prerequisites: `npm run build` and `npm start -- --port 3000`. The script
 * routes catalog responses through the local optimized colliders so the evidence
 * measures the assets that will ship rather than Marble's multi-megabyte exports.
 * Set FYE_CATALOG_URL or FYE_LOCAL_URL to override either endpoint.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const LOCAL = process.env.FYE_LOCAL_URL ?? 'http://localhost:3000';
const CATALOG = process.env.FYE_CATALOG_URL ?? 'https://avatar.wzrd.tech/api/worlds';
const CHROME = process.env.CHROME_PATH ?? '/home/ubuntu/.local/bin/google-chrome';

async function fetchCatalog() {
  const response = await fetch(CATALOG, { headers: { 'user-agent': 'fye-world-operator/1.0' } });
  if (!response.ok) throw new Error(`catalog HTTP ${response.status}`);
  const payload = await response.json();
  for (const world of payload.worlds ?? []) world.colliderUrl = `/colliders/${world.slug}.glb`;
  return payload;
}

const catalog = await fetchCatalog();
await mkdir(path.join(ROOT, 'world-readiness', 'visual'), { recursive: true });
await mkdir(path.join(ROOT, 'world-readiness', 'performance'), { recursive: true });

const browser = await chromium.launch({
  executablePath: CHROME,
  headless: process.env.HEADLESS === '1',
  args: ['--use-angle=swiftshader', '--no-sandbox', '--disable-dev-shm-usage']
});

const errors = [];
try {
  for (const world of catalog.worlds ?? []) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(`${world.slug}: ${message.text()}`);
    });
    await page.route('**/api/worlds', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(catalog)
    }));
    await page.goto(`${LOCAL}/?debug=1`, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(3000);
    await page.locator('.intro__skip').click({ timeout: 12000 }).catch(() => undefined);
    const card = page.locator(`.world-card[title="Enter ${world.title}"]`);
    await card.waitFor({ state: 'visible', timeout: 30000 });
    await card.click();
    await page.waitForFunction(
      (slug) => window.app?.worlds?.entry?.slug === slug && !window.app.worlds.loading,
      world.slug,
      { timeout: 120000 }
    );
    // Let the telemetry ring fill after the large upload and first shader compile;
    // evidence is steady-state, not the hitch of first presentation.
    await page.waitForTimeout(12000);
    const snapshot = await page.evaluate(() => {
      const app = window.app;
      const gl = app.renderer.gl.getContext();
      const debug = gl.getExtension('WEBGL_debug_renderer_info');
      return {
        capturedAt: new Date().toISOString(),
        slug: app.worlds.entry.slug,
        telemetry: app.telemetry.snapshot(),
        renderer: debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : 'unknown',
        userAgent: navigator.userAgent,
        hardwareConcurrency: navigator.hardwareConcurrency,
        deviceMemory: navigator.deviceMemory ?? null,
        viewport: { width: innerWidth, height: innerHeight, devicePixelRatio },
        note: 'Captured in the operator browser named by renderer/userAgent. Software rasterizer results are lower-bound compatibility evidence, not a substitute for physical-device timing.'
      };
    });
    await page.screenshot({
      path: path.join(ROOT, 'world-readiness', 'visual', `${world.slug}.png`),
      fullPage: false,
      timeout: 120000
    });
    await writeFile(
      path.join(ROOT, 'world-readiness', 'performance', `${world.slug}.json`),
      `${JSON.stringify(snapshot, null, 2)}\n`
    );
    console.log(`${world.slug}: ${snapshot.telemetry.frameMs.median.toFixed(1)}ms median, ${snapshot.telemetry.drawCalls} draws, ${snapshot.telemetry.splats} splats`);
    await page.close();
  }
} finally {
  await browser.close();
}

if (errors.length) {
  console.warn('browser console errors during evidence capture:');
  for (const error of errors.slice(-10)) console.warn(`  ${error}`);
}
