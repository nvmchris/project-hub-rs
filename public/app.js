// Dashboard client: lists projects, starts/stops them, and polls status.
// After Start, it waits until the project accepts connections and then sends
// you straight to it. Apps live on the same host as the hub, on their own
// port, so links work whether you came in over the LAN or the tailnet.
const POLL_MS = 3000;
const FAST_POLL_MS = 700; // while waiting for a project to come up
const START_TIMEOUT_MS = 30_000;
const LOG_TAIL_LINES = 12;
// Projects always run over plain HTTP on their own port, even when the hub
// itself is reached over HTTPS (Tailscale serve), so don't copy the hub's
// protocol into project links.
const APP_PROTOCOL = 'http:';

const list = document.getElementById('projects');
const emptyMsg = document.getElementById('empty');
const summary = document.getElementById('summary');
const template = document.getElementById('card-template');
const cards = new Map();
// Projects we started from this page and will open once they are up: id -> start time.
const pendingOpen = new Map();
let pollTimer = null;
let shuttingDown = false;

async function api(path, method = 'GET') {
  const res = await fetch(path, { method });
  if (res.status === 401) {
    location.href = '/login';
    throw new Error('Not authenticated');
  }
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}`);
  return res.json();
}

function appUrl(port) {
  return `${APP_PROTOCOL}//${location.hostname}:${port}/`;
}

// Stable hue per project so the fallback monogram tiles differ in colour.
function hueFor(id) {
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.codePointAt(0)) % 360;
  return h;
}

function initials(name) {
  return name
    .split(/[\s_-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join('');
}

// Collapse the server's process states into what the card shows.
function displayState(p) {
  if (pendingOpen.has(p.id) && p.state !== 'running') {
    if (p.state === 'exited' || p.state === 'error') return 'crashed';
    return 'starting';
  }
  if (p.state === 'error') return 'crashed';
  if (p.state === 'exited') {
    const { code, signal } = p.exitInfo ?? {};
    return code && !signal ? 'crashed' : 'stopped';
  }
  return p.state; // running | starting | stopping | stopped
}

const LABELS = {
  running: 'Running',
  starting: 'Starting…',
  stopping: 'Stopping…',
  stopped: 'Stopped',
  crashed: 'Crashed',
};

function createCard(p) {
  const card = template.content.firstElementChild.cloneNode(true);
  const icon = card.querySelector('.icon');
  if (p.icon) {
    icon.textContent = p.icon;
  } else {
    icon.textContent = initials(p.name);
    icon.classList.add('monogram');
    icon.style.setProperty('--hue', hueFor(p.id));
  }
  card.querySelector('.name').textContent = p.name;
  card.querySelector('.description').textContent = p.description;
  const links = card.querySelector('.links');
  for (const l of p.links ?? []) {
    const a = document.createElement('a');
    a.href = l.url;
    a.textContent = l.label;
    a.rel = 'noopener';
    links.append(a);
  }
  links.hidden = !links.children.length;
  card.querySelector('.start').addEventListener('click', () => start(p.id));
  card.querySelector('.stop').addEventListener('click', () => stop(p.id));
  card.querySelector('.open').addEventListener('click', () => location.assign(appUrl(p.port)));
  list.append(card);
  cards.set(p.id, card);
  return card;
}

function render(projects) {
  emptyMsg.hidden = projects.length > 0;
  const running = projects.filter((p) => p.state === 'running').length;
  summary.textContent = projects.length
    ? `${running} of ${projects.length} running`
    : '';

  for (const p of projects) {
    const card = cards.get(p.id) ?? createCard(p);
    const state = displayState(p);
    card.dataset.state = state;
    card.querySelector('.state').textContent =
      state === 'running'
        ? `Running · port ${p.port}${p.external ? ' · service' : ''}`
        : LABELS[state];

    const startBtn = card.querySelector('.start');
    startBtn.hidden = p.viewOnly || state === 'running';
    startBtn.disabled = state === 'starting' || state === 'stopping';
    startBtn.querySelector('span').textContent = state === 'starting' ? 'Starting…' : 'Start';
    card.querySelector('.open').hidden = state !== 'running';
    const stopBtn = card.querySelector('.stop');
    stopBtn.hidden = p.viewOnly;
    stopBtn.disabled = p.external || !(state === 'running' || state === 'starting');

    if (pendingOpen.has(p.id)) handlePending(p, state);
  }
}

function handlePending(p, state) {
  if (state === 'running') {
    pendingOpen.clear();
    location.assign(appUrl(p.port));
    return;
  }
  if (state === 'crashed') {
    pendingOpen.delete(p.id);
    showLog(p.id, 'It stopped right after starting. Last output:');
    return;
  }
  if (Date.now() - pendingOpen.get(p.id) > START_TIMEOUT_MS) {
    pendingOpen.delete(p.id);
    showLog(p.id, `No answer on port ${p.port} after 30 seconds. Last output:`);
  }
}

async function showLog(id, heading) {
  const box = cards.get(id).querySelector('.log');
  let lines = [];
  try {
    ({ logs: lines } = await api(`/api/projects/${encodeURIComponent(id)}/logs`));
  } catch (err) {
    console.error(err);
  }
  box.textContent = [heading, ...lines.slice(-LOG_TAIL_LINES)].join('\n');
  box.hidden = false;
}

async function start(id) {
  const card = cards.get(id);
  card.querySelector('.log').hidden = true;
  pendingOpen.set(id, Date.now());
  card.dataset.state = 'starting';
  card.querySelector('.start').disabled = true;
  try {
    await api(`/api/projects/${encodeURIComponent(id)}/start`, 'POST');
  } catch (err) {
    console.error(err);
  }
  schedule(0);
}

async function stop(id) {
  const card = cards.get(id);
  pendingOpen.delete(id);
  card.dataset.state = 'stopping';
  card.querySelector('.state').textContent = LABELS.stopping;
  card.querySelectorAll('button').forEach((b) => (b.disabled = true));
  try {
    await api(`/api/projects/${encodeURIComponent(id)}/stop`, 'POST');
  } catch (err) {
    console.error(err);
  }
  schedule(0);
}

async function refresh() {
  try {
    const { projects } = await api('/api/projects');
    render(projects);
  } catch (err) {
    console.error(err);
  }
  schedule(pendingOpen.size ? FAST_POLL_MS : POLL_MS);
}

function schedule(ms) {
  clearTimeout(pollTimer);
  if (shuttingDown) return;
  pollTimer = setTimeout(refresh, ms);
}

// Coming back with the Back button can restore this page from cache with a
// pending redirect still queued; drop it so you aren't bounced straight back.
window.addEventListener('pageshow', (event) => {
  if (event.persisted) {
    pendingOpen.clear();
    schedule(0);
  }
});

document.getElementById('power-off').addEventListener('click', async () => {
  if (!confirm('Shut down the PC? All running projects stop, and you need to switch the PC on by hand to use the hub again.')) return;
  try {
    await api('/api/power/off', 'POST');
  } catch (err) {
    alert(`Could not shut down: ${err.message}`);
    return;
  }
  shuttingDown = true;
  clearTimeout(pollTimer);
  summary.textContent = 'PC is shutting down…';
  list.replaceChildren();
  emptyMsg.hidden = true;
});

refresh();
