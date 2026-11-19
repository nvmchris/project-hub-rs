import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateProjects } from '../src/config.js';

const base = { id: 'app', cwd: '/tmp', command: 'npm', port: 8100 };

test('accepts a project with or without an icon', () => {
  assert.doesNotThrow(() => validateProjects([base]));
  assert.doesNotThrow(() => validateProjects([{ ...base, icon: '📡' }]));
});

test('a view-only project needs no command or cwd', () => {
  assert.doesNotThrow(() => validateProjects([{ id: 'svc', port: 8104, viewOnly: true }]));
  assert.throws(() => validateProjects([{ id: 'svc', port: 8104 }]), /cwd and command/);
  assert.throws(
    () => validateProjects([{ ...base, viewOnly: 'yes' }]),
    /viewOnly must be true or false/,
  );
});

test('rejects a non-string icon', () => {
  assert.throws(() => validateProjects([{ ...base, icon: 42 }]), /icon must be a string/);
});

test('rejects missing required fields and duplicate ids', () => {
  assert.throws(() => validateProjects([{ id: 'x' }]), /needs id and port, plus cwd and command/);
  assert.throws(() => validateProjects([base, base]), /Duplicate project id/);
});

test('validates autostart and links', () => {
  assert.doesNotThrow(() =>
    validateProjects([
      { ...base, autostart: true, links: [{ label: 'Wake', url: 'https://pi.example/music' }] },
    ]),
  );
  assert.throws(() => validateProjects([{ ...base, autostart: 'yes' }]), /autostart must be/);
  assert.throws(() => validateProjects([{ ...base, links: 'x' }]), /links must be/);
  assert.throws(
    () => validateProjects([{ ...base, links: [{ label: 'x', url: 'javascript:alert(1)' }] }]),
    /http\(s\)/,
  );
});
