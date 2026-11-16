// Starts, stops and tracks project child processes. Each project runs in its
// own process group so the whole tree (e.g. npm -> node) can be stopped
// cleanly.
//
// Apps must survive a restart of the hub itself, so:
// - output goes to a log file per project, not to pipes the hub owns;
// - running apps are recorded in a state file and adopted again on start.
//   A pid is only adopted when it still belongs to the same process (same boot,
//   same process start time), so a reused pid is never mistaken for an app.
import { spawn } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  writeFileSync,
} from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';

const LOG_LINES = 200;
const LOG_TAIL_BYTES = 64 * 1024;
const PORT_CHECK_TIMEOUT_MS = 800;
const STOP_GRACE_MS = 2500;

export class ProcessManager {
  /**
   * @param {object[]} projects
   * @param {{ stateDir?: string }} [options] where logs and the running-apps
   *   file live; without it nothing is persisted (used by some tests).
   */
  constructor(projects, { stateDir } = {}) {
    // id -> { pid, identity, state, startedAt, exitInfo }
    this.state = new Map();
    this.stateDir = stateDir;
    if (stateDir) mkdirSync(join(stateDir, 'logs'), { recursive: true });
    this.setProjects(projects);
    this.adopt();
  }

  setProjects(projects) {
    this.projects = new Map(projects.map((p) => [p.id, p]));
  }

  get(id) {
    return this.projects.get(id);
  }

  logPath(id) {
    return this.stateDir ? join(this.stateDir, 'logs', `${id}.log`) : null;
  }

  start(id) {
    const project = this.projects.get(id);
    if (!project) throw new Error(`Unknown project: ${id}`);
    if (this.isAlive(this.state.get(id))) return; // already starting/running

    const env = {
      ...process.env,
      ...project.env,
      PORT: String(project.port),
      // Many frameworks read HOST/HOSTNAME; bind all interfaces so the app is
      // reachable over the tailnet, not just loopback.
      HOST: '0.0.0.0',
    };

    const logPath = this.logPath(id);
    const out = logPath ? openSync(logPath, 'w') : 'ignore';
    let child;
    try {
      child = spawn(project.command, project.args ?? [], {
        cwd: project.cwd,
        env,
        detached: true, // own process group -> killable as a tree, outlives the hub
        stdio: ['ignore', out, out],
      });
    } finally {
      if (typeof out === 'number') closeSync(out); // the child keeps its own copy
    }
    child.unref();

    const entry = {
      pid: child.pid,
      identity: child.pid ? processIdentity(child.pid) : null,
      state: 'starting',
      startedAt: Date.now(),
      exitInfo: null,
    };
    this.state.set(id, entry);
    this.save();

    child.on('error', (err) => {
      entry.state = 'error';
      entry.pid = null;
      entry.exitInfo = { error: err.message };
      this.log(id, `[launcher] failed to start: ${err.message}`);
      this.save();
    });
    child.on('exit', (code, signal) => {
      if (entry.pid !== child.pid) return; // already handled by stop()
      entry.state = 'exited';
      entry.pid = null;
      entry.exitInfo = { code, signal };
      this.log(id, `[launcher] process exited (code=${code}, signal=${signal})`);
      this.save();
    });
  }

  async stop(id) {
    const entry = this.state.get(id);
    if (!this.isAlive(entry)) return;
    const { pid } = entry;
    entry.state = 'stopping';
    signalGroup(pid, 'SIGTERM');
    // Give it a moment, then force-kill if still alive.
    const deadline = Date.now() + STOP_GRACE_MS;
    while (Date.now() < deadline && isPidAlive(pid)) await delay(100);
    if (isPidAlive(pid)) signalGroup(pid, 'SIGKILL');
    if (entry.pid === pid) {
      entry.state = 'exited';
      entry.pid = null;
      entry.exitInfo = { signal: 'SIGTERM' };
      this.log(id, '[launcher] stopped');
    }
    this.save();
  }

  async stopAll() {
    await Promise.all([...this.state.keys()].map((id) => this.stop(id)));
  }

  // Combines process liveness with an actual TCP check on the port, so the UI
  // can show "running" only once the app is really accepting connections.
  async status(id) {
    const project = this.projects.get(id);
    const entry = this.state.get(id);
    const alive = this.isAlive(entry);
    if (entry && !alive && ['starting', 'running'].includes(entry.state)) {
      // An adopted process has no 'exit' event; notice here that it is gone.
      entry.state = 'exited';
      entry.pid = null;
      this.save();
    }
    const portOpen = project ? await isPortOpen(project.port) : false;
    let state = entry?.state ?? 'stopped';
    if (alive && state !== 'stopping' && portOpen) state = 'running';
    // Port served by a process the hub did not start (e.g. a systemd service):
    // show it as running so it can be opened, but the hub cannot stop it.
    const external = portOpen && !alive;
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
    const path = this.logPath(id);
    if (!path) return [];
    let text;
    try {
      text = readTail(path, LOG_TAIL_BYTES);
    } catch {
      return [];
    }
    return text
      .split('\n')
      .filter((line) => line.trim())
      .slice(-LOG_LINES);
  }

  isAlive(entry) {
    return Boolean(
      entry?.pid && isPidAlive(entry.pid) && sameIdentity(processIdentity(entry.pid), entry.identity),
    );
  }

  log(id, line) {
    const path = this.logPath(id);
    if (!path) return;
    try {
      appendFileSync(path, `${line}\n`);
    } catch {
      /* logging must never break process management */
    }
  }

  // Persist what is running so a restarted hub can find it again.
  save() {
    if (!this.stateDir) return;
    const running = {};
    for (const [id, entry] of this.state) {
      if (entry.pid && entry.identity) {
        running[id] = { pid: entry.pid, identity: entry.identity, startedAt: entry.startedAt };
      }
    }
    writeFileSync(join(this.stateDir, 'running.json'), `${JSON.stringify(running, null, 2)}\n`);
  }

  adopt() {
    if (!this.stateDir) return;
    let running;
    try {
      running = JSON.parse(readFileSync(join(this.stateDir, 'running.json'), 'utf8'));
    } catch {
      return; // first start or unreadable: nothing to adopt
    }
    for (const [id, saved] of Object.entries(running)) {
      if (!this.projects.has(id)) continue;
      const entry = { ...saved, state: 'running', exitInfo: null };
      if (this.isAlive(entry)) this.state.set(id, entry);
    }
    this.save(); // drop entries that are gone
  }
}

function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal); // whole process group
  } catch {
    /* already gone */
  }
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/**
 * Boot id + start time (clock ticks since boot) of a process, from /proc.
 * Together they identify one specific process; null where /proc is missing,
 * which means nothing gets adopted there (safe default).
 */
export function processIdentity(pid) {
  try {
    const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // Fields after the "(comm)" part; starttime is field 22 overall.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return `${bootId}:${fields[19]}`;
  } catch {
    return null;
  }
}

function sameIdentity(current, saved) {
  // Without /proc both are null: only processes this hub spawned itself are
  // tracked then (save() never persists them, so nothing is adopted).
  return current === saved;
}

function readTail(path, maxBytes) {
  const fd = openSync(path, 'r');
  try {
    const { size } = fstatSync(fd);
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    return buffer.toString('utf8');
  } finally {
    closeSync(fd);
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
