import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PUBLIC_FILES } from '../src/public-files.js';

const PUBLIC_DIR = resolve(import.meta.dirname, '..', 'public');
const read = (name) => readFileSync(resolve(PUBLIC_DIR, name), 'utf8');

test('every public file exists on disk', () => {
  for (const file of Object.values(PUBLIC_FILES)) {
    assert.ok(existsSync(resolve(PUBLIC_DIR, file)), `missing public/${file}`);
  }
});

test('manifest is installable: standalone, with served 192 and 512 icons', () => {
  const manifest = JSON.parse(read('manifest.webmanifest'));
  assert.equal(manifest.display, 'standalone');
  assert.ok(manifest.name && manifest.start_url);
  for (const icon of manifest.icons) {
    assert.ok(Object.hasOwn(PUBLIC_FILES, icon.src), `icon not served: ${icon.src}`);
  }
  const sizes = manifest.icons.map((i) => i.sizes);
  assert.ok(sizes.includes('192x192') && sizes.includes('512x512'));
  assert.ok(manifest.icons.some((i) => i.purpose === 'maskable'));
});

// The service worker caches these while online; if one needed a login, the
// offline screen would break. Paths are the quoted '/…' strings in sw.js and
// the href/src attributes in offline.html.
test('everything the offline screen needs is served without a login', () => {
  const swPaths = [...read('sw.js').matchAll(/'(\/[^']+)'/g)].map((m) => m[1]);
  const pagePaths = [...read('offline.html').matchAll(/(?:href|src)="(\/[^"]+)"/g)].map(
    (m) => m[1],
  );
  assert.ok(swPaths.length && pagePaths.length);
  for (const path of [...swPaths, ...pagePaths]) {
    assert.ok(Object.hasOwn(PUBLIC_FILES, path), `not served without login: ${path}`);
  }
});
