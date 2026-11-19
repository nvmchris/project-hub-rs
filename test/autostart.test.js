import assert from 'node:assert/strict';
import { test } from 'node:test';
import { autostartProjects } from '../src/autostart.js';

const quiet = { log() {}, error() {} };

function fakeManager(running = [], failing = []) {
  const started = [];
  return {
    started,
    async status(id) {
      return { state: running.includes(id) ? 'running' : 'stopped' };
    },
    start(id) {
      if (failing.includes(id)) throw new Error('boom');
      started.push(id);
    },
  };
}

test('starts only flagged apps that are not running', async () => {
  const m = fakeManager(['b']);
  const projects = [
    { id: 'a', autostart: true },
    { id: 'b', autostart: true },
    { id: 'c' },
    { id: 'd', autostart: true, viewOnly: true },
  ];
  const r = await autostartProjects(m, projects, { delayMs: 0, log: quiet });
  assert.deepEqual(m.started, ['a']);
  assert.deepEqual(r, { started: ['a'], skipped: ['b'], failed: [] });
});

test('a failing app does not stop the others or throw', async () => {
  const m = fakeManager([], ['a']);
  const projects = [
    { id: 'a', autostart: true },
    { id: 'b', autostart: true },
  ];
  const r = await autostartProjects(m, projects, { delayMs: 0, log: quiet });
  assert.deepEqual(r, { started: ['b'], skipped: [], failed: ['a'] });
});

test('waits between starts', async () => {
  const m = fakeManager();
  const t0 = Date.now();
  await autostartProjects(
    m,
    [
      { id: 'a', autostart: true },
      { id: 'b', autostart: true },
    ],
    { delayMs: 60, log: quiet },
  );
  assert.ok(Date.now() - t0 >= 50);
});
