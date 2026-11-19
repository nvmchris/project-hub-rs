#!/usr/bin/env node
// Project Hub: a password-gated web launcher. Serves a login page and a
// dashboard, and exposes a small JSON API to start/stop registered projects.
// Zero runtime dependencies — Node's standard library only.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';

import { loadHubConfig, loadProjects, ROOT } from './src/config.js';
import {
  verifyPassword,
  createSessionToken,
  verifySessionToken,
  parseCookies,
  sessionCookie,
  clearCookie,
  COOKIE_NAME,
} from './src/auth.js';
import { autostartProjects } from './src/autostart.js';
import { ProcessManager } from './src/manager.js';
import { PUBLIC_FILES } from './src/public-files.js';
import { powerOff } from './src/power.js';

const PUBLIC_DIR = resolve(ROOT, 'public');
const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const hub = await loadHubConfig();
if (!hub) {
  console.error('Not set up yet. Run:  npm run set-password');
  process.exit(1);
}

let projects = await loadProjects();
// Logs and the list of running apps live here, so apps survive a hub restart.
const manager = new ProcessManager(projects, { stateDir: join(import.meta.dirname, '.state') });

const server = createServer(async (req, res) => {
  try {
    await route(req, res);
  } catch (err) {
    console.error(err);
    send(res, 500, { error: 'Internal error' });
  }
});

function isAuthed(req) {
  const token = parseCookies(req.headers.cookie)[COOKIE_NAME];
  return verifySessionToken(token, hub.sessionSecret);
}

async function route(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname;

  // --- Public routes ---
  if (path === '/login' && req.method === 'GET') {
    return serveFile(res, 'login.html');
  }
  if (path === '/login' && req.method === 'POST') {
    const body = await readBody(req);
    const password = new URLSearchParams(body).get('password') ?? '';
    if (verifyPassword(password, hub.passwordHash)) {
      const token = createSessionToken(hub.sessionSecret);
      res.writeHead(303, { Location: '/', 'Set-Cookie': sessionCookie(token) });
      return res.end();
    }
    res.writeHead(303, { Location: '/login?error=1' });
    return res.end();
  }
  if (path === '/logout') {
    res.writeHead(303, { Location: '/login', 'Set-Cookie': clearCookie() });
    return res.end();
  }
  if (req.method === 'GET' && Object.hasOwn(PUBLIC_FILES, path)) {
    return serveFile(res, PUBLIC_FILES[path]);
  }

  // --- Everything below requires a valid session ---
  if (!isAuthed(req)) {
    if (path.startsWith('/api/')) return send(res, 401, { error: 'Not authenticated' });
    res.writeHead(303, { Location: '/login' });
    return res.end();
  }

  if (path === '/' && req.method === 'GET') {
    return serveFile(res, 'app.html');
  }

  // --- API ---
  if (path === '/api/projects' && req.method === 'GET') {
    const statuses = await Promise.all(
      projects.map(async (p) => ({
        id: p.id,
        name: p.name ?? p.id,
        description: p.description ?? '',
        icon: p.icon ?? '',
        port: p.port,
        viewOnly: p.viewOnly === true,
        links: p.links ?? [],
        ...(await manager.status(p.id)),
      })),
    );
    return send(res, 200, { projects: statuses });
  }

  const startMatch = path.match(/^\/api\/projects\/([^/]+)\/start$/);
  if (startMatch && req.method === 'POST') {
    const id = decodeURIComponent(startMatch[1]);
    if (!manager.get(id)) return send(res, 404, { error: 'Unknown project' });
    if (manager.get(id).viewOnly) return send(res, 403, { error: 'Project is view-only' });
    manager.start(id);
    return send(res, 200, await manager.status(id));
  }

  const stopMatch = path.match(/^\/api\/projects\/([^/]+)\/stop$/);
  if (stopMatch && req.method === 'POST') {
    const id = decodeURIComponent(stopMatch[1]);
    if (!manager.get(id)) return send(res, 404, { error: 'Unknown project' });
    if (manager.get(id).viewOnly) return send(res, 403, { error: 'Project is view-only' });
    await manager.stop(id);
    return send(res, 200, await manager.status(id));
  }

  const logsMatch = path.match(/^\/api\/projects\/([^/]+)\/logs$/);
  if (logsMatch && req.method === 'GET') {
    const id = decodeURIComponent(logsMatch[1]);
    if (!manager.get(id)) return send(res, 404, { error: 'Unknown project' });
    return send(res, 200, { logs: manager.logs(id) });
  }

  if (path === '/api/power/off' && req.method === 'POST') {
    // Answer first so the phone sees the confirmation before the PC goes down.
    send(res, 202, { ok: true });
    console.log('Power off requested from the dashboard, stopping projects...');
    await manager.stopAll();
    powerOff();
    return;
  }

  send(res, 404, { error: 'Not found' });
}

async function serveFile(res, name) {
  const filePath = normalize(join(PUBLIC_DIR, name));
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + sep)) {
    return send(res, 403, { error: 'Forbidden' });
  }
  try {
    const body = await readFile(filePath);
    res.writeHead(200, { 'Content-Type': CONTENT_TYPES[extname(filePath)] ?? 'text/plain' });
    res.end(body);
  } catch {
    send(res, 404, { error: 'Not found' });
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 1e6) {
        reject(new Error('Body too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

// SIGTERM (systemctl stop/restart) leaves running apps alone: the next start
// adopts them again. Ctrl+C in a terminal (SIGINT) still stops them.
process.on('SIGTERM', () => {
  console.log('Shutting down, apps keep running and will be picked up on the next start.');
  process.exit(0);
});
process.on('SIGINT', async () => {
  console.log('\nShutting down, stopping projects...');
  await manager.stopAll();
  process.exit(0);
});

server.listen(hub.port, hub.host, () => {
  console.log(`Project Hub running at http://${hub.host}:${hub.port}`);
  console.log(`Projects registered: ${projects.map((p) => p.id).join(', ') || '(none)'}`);
  // Adoption already happened in the ProcessManager constructor; now fill the gaps.
  autostartProjects(manager, projects).catch((err) => console.error('Autostart failed:', err));
});
