import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { powerOff } from '../src/power.js';

test('powerOff runs systemctl poweroff detached', () => {
  const calls = [];
  const fakeRun = (command, args, options) => {
    calls.push({ command, args, options });
    return Object.assign(new EventEmitter(), { unref() {} });
  };
  powerOff(fakeRun);
  assert.deepEqual(calls.map((c) => [c.command, c.args]), [['systemctl', ['poweroff']]]);
  assert.equal(calls[0].options.detached, true);
});
