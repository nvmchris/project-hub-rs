// Dashboard client: lists projects, starts/stops them, and polls status.
// The "Open" link points at the same host the launcher is served from, on the
// project's own port — so it works whether you reached the hub over the LAN
// or the tailnet.
const list = document.getElementById('projects');
const emptyMsg = document.getElementById('empty');
const template = document.getElementById('card-template');
const cards = new Map();

async function api(path, method = 'GET') {
  const res = await fetch(path, { method });
  if (res.status === 401) {
    location.href = '/login';
    throw new Error('Not authenticated');
  }
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}`);
  return res.json();
}

function openUrl(port) {
  return `${location.protocol}//${location.hostname}:${port}/`;
}

function render(projects) {
  emptyMsg.hidden = projects.length > 0;

  for (const p of projects) {
    let card = cards.get(p.id);
    if (!card) {
      card = template.content.firstElementChild.cloneNode(true);
      card.querySelector('.name').textContent = p.name;
      card.querySelector('.description').textContent = p.description;
      card.querySelector('.start').addEventListener('click', () => act(p.id, 'start'));
      card.querySelector('.stop').addEventListener('click', () => act(p.id, 'stop'));
      list.append(card);
      cards.set(p.id, card);
    }

    const running = p.state === 'running';
    const busy = p.state === 'starting' || p.state === 'stopping';
    card.dataset.state = p.state;
    card.querySelector('.state').textContent = running
      ? `Running on port ${p.port}`
      : p.state;
    card.querySelector('.start').disabled = running || busy;
    card.querySelector('.stop').disabled = p.state === 'stopped' || p.state === 'exited' || busy;

    const open = card.querySelector('.open');
    open.href = openUrl(p.port);
    open.setAttribute('aria-disabled', String(!running));
  }
}

async function act(id, action) {
  const card = cards.get(id);
  card.querySelectorAll('button').forEach((b) => (b.disabled = true));
  try {
    await api(`/api/projects/${encodeURIComponent(id)}/${action}`, 'POST');
  } catch (err) {
    console.error(err);
  }
  await refresh();
}

async function refresh() {
  try {
    const { projects } = await api('/api/projects');
    render(projects);
  } catch (err) {
    console.error(err);
  }
}

refresh();
setInterval(refresh, 3000);
