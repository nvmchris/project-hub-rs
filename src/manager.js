// Starts, stops and tracks project child processes. Each project runs in its
// own process group so the whole tree (e.g. npm -> node) can be stopped
// cleanly. A small ring buffer keeps recent output for the UI.
import { spawn } from 'node:child_process';
import { connect } from 'node:net';

const LOG_LINES = 200;
const PORT_CHECK_TIMEOUT_MS = 800;

export class ProcessManager {
  constructor(projects) {
    // id -> { child, state, logs:[], startedAt, exitInfo }
    this.state = new Map();
    this.setProjects(projects);
  }

  setProjects(projects) {
    this.projects = new Map(projects.map((p) => [p.id, p]));
  }

  get(id) {
    return this.projects.get(id);
  }

  start(id) {
    const project = this.projects.get(id);
    if (!project) throw new Error(`Unknown project: ${id}`);
    const current = this.state.get(id);
    if (current?.child && current.state !== 'exited') {
      return; // already starting/running
    }

    const env = {
      ...process.env,
      ...project.env,
      PORT: String(project.port),
      // Many frameworks read HOST/HOSTNAME; bind all interfaces so the app is
      // reachable over the tailnet, not just loopback.
      HOST: '0.0.0.0',
    };

    const child = spawn(project.command, project.args ?? [], {
      cwd: project.cwd,
      env,
      detached: true, // own process group -> killable as a tree
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const entry = {
      child,
      state: 'starting',
      logs: [],
      startedAt: Date.now(),
      exitInfo: null,
    };
    this.state.set(id, entry);

    const record = (buf) => {
      for (const line of buf.toString().split('\n')) {
        if (line.trim()) entry.logs.push(line);
      }
      if (entry.logs.length > LOG_LINES) {
        entry.logs.splice(0, entry.logs.length - LOG_LINES);
      }
    };
    child.stdout.on('data', record);
    child.stderr.on('data', record);

    child.on('error', (err) => {
      entry.state = 'error';
      entry.exitInfo = { error: err.message };
      entry.logs.push(`[launcher] failed to start: ${err.message}`);
    });
    child.on('exit', (code, signal) => {
      entry.state = 'exited';
      entry.child = null;
      entry.exitInfo = { code, signal };
      entry.logs.push(`[launcher] process exited (code=${code}, signal=${signal})`);
    });
  }

  async stop(id) {
    const entry = this.state.get(id);
    if (!entry?.child) return;
    const pid = entry.child.pid;
    entry.state = 'stopping';
    try {
      process.kill(-pid, 'SIGTERM'); // whole process group
    } catch {
      /* already gone */
    }
    // Give it a moment, then force-kill if still alive.
    await delay(2500);
    if (entry.child) {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        /* gone */
      }
    }
  }

  async stopAll() {
    await Promise.all([...this.state.keys()].map((id) => this.stop(id)));
  }

  // Combines process liveness with an actual TCP check on the port, so the UI
  // can show "running" only once the app is really accepting connections.
  async status(id) {
    const project = this.projects.get(id);
    const entry = this.state.get(id);
    const portOpen = project ? await isPortOpen(project.port) : false;
    let state = entry?.state ?? 'stopped';
    if (entry?.child && state === 'starting' && portOpen) state = 'running';
    if (entry?.child && state !== 'stopping' && portOpen) state = 'running';
    // Port served by a process the hub did not start (e.g. a systemd service):
    // show it as running so it can be opened, but the hub cannot stop it.
    const external = portOpen && !entry?.child;
    if (external) state = 'running';
    return {
      id,
      state,
      external,
      portOpen,
      startedAt: entry?.startedAt ?? null,
      exitInfo: entry?.exitInfo ?? null,
    };
  }

  logs(id) {
    return this.state.get(id)?.logs ?? [];
  }
}

function isPortOpen(port) {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(PORT_CHECK_TIMEOUT_MS);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
