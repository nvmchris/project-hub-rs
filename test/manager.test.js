import assert from 'node:assert/strict';
import { createServer } from 'node:net';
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
