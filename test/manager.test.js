import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ProcessManager } from '../src/manager.js';

test('a port served outside the hub shows as running and external', async () => {
  const server = createServer().listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const manager = new ProcessManager([{ id: 'svc', port }]);

  const running = await manager.status('svc');
  assert.equal(running.state, 'running');
  assert.equal(running.external, true);

  await new Promise((resolve) => server.close(resolve));
  const stopped = await manager.status('svc');
  assert.equal(stopped.state, 'stopped');
  assert.equal(stopped.external, false);
});

// --- apps survive a hub restart -------------------------------------------

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitFor(check, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await delay(50);
  }
  return false;
}

// A tiny app: logs a line and serves its port, like a real project.
const appProject = (port) => ({
  id: 'app',
  port,
  cwd: tmpdir(),
  command: process.execPath,
  args: [
    '-e',
    "console.log('hello from app'); require('node:http').createServer((q, s) => s.end('ok')).listen(Number(process.env.PORT), '127.0.0.1')",
  ],
});

test('a restarted hub adopts running apps and can still stop them', async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'hub-state-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const project = appProject(await freePort());

  const first = new ProcessManager([project], { stateDir });
  first.start('app');
  assert.ok(await waitFor(async () => (await first.status('app')).state === 'running'));
  assert.ok(await waitFor(() => first.logs('app').includes('hello from app')));
  const { pid } = JSON.parse(readFileSync(join(stateDir, 'running.json'), 'utf8')).app;

  // "Restart": a fresh manager on the same state dir, the old one is gone.
  const second = new ProcessManager([project], { stateDir });
  const adopted = await second.status('app');
  assert.equal(adopted.state, 'running');
  assert.equal(adopted.external, false, 'adopted apps can be stopped, not external');
  assert.ok(second.logs('app').includes('hello from app'));

  await second.stop('app');
  assert.ok(await waitFor(async () => (await second.status('app')).state === 'exited'));
  assert.throws(() => process.kill(pid, 0));
  assert.deepEqual(JSON.parse(readFileSync(join(stateDir, 'running.json'), 'utf8')), {});
});

test('never adopts a pid that now belongs to another process', async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'hub-state-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  // Our own pid is alive, but its identity does not match what was saved.
  writeFileSync(
    join(stateDir, 'running.json'),
    JSON.stringify({ app: { pid: process.pid, identity: 'other-boot:123', startedAt: 1 } }),
  );
  const manager = new ProcessManager([appProject(await freePort())], { stateDir });
  assert.equal((await manager.status('app')).state, 'stopped');
  assert.deepEqual(JSON.parse(readFileSync(join(stateDir, 'running.json'), 'utf8')), {});
});
