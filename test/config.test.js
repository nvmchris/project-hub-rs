import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateProjects } from '../src/config.js';

const base = { id: 'app', cwd: '/tmp', command: 'npm', port: 8100 };

test('accepts a project with or without an icon', () => {
  assert.doesNotThrow(() => validateProjects([base]));
  assert.doesNotThrow(() => validateProjects([{ ...base, icon: '📡' }]));
});

test('rejects a non-string icon', () => {
  assert.throws(() => validateProjects([{ ...base, icon: 42 }]), /icon must be a string/);
});

test('rejects missing required fields and duplicate ids', () => {
  assert.throws(() => validateProjects([{ id: 'x' }]), /needs id, cwd, command and port/);
  assert.throws(() => validateProjects([base, base]), /Duplicate project id/);
});
