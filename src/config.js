// Loads launcher settings (hub.config.json) and the project registry
// (projects.json). Both live beside the project root and are git-ignored so
// local paths and the password hash never get committed.
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

export const ROOT = resolve(import.meta.dirname, '..');
const HUB_CONFIG_PATH = resolve(ROOT, 'hub.config.json');
const PROJECTS_PATH = resolve(ROOT, 'projects.json');

const DEFAULT_SETTINGS = {
  host: '0.0.0.0',
  port: 8077,
};

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new Error(`Could not read ${path}: ${err.message}`);
  }
}

// Launcher settings plus the password hash and session secret. Missing file
// means the launcher has not been set up yet (run `npm run set-password`).
export async function loadHubConfig() {
  const config = await readJson(HUB_CONFIG_PATH);
  if (!config) return null;
  return { ...DEFAULT_SETTINGS, ...config };
}

// The list of projects the launcher can start. An absent or empty file is
// valid: the dashboard simply shows no projects yet.
export async function loadProjects() {
  const data = await readJson(PROJECTS_PATH);
  return validateProjects(data?.projects ?? []);
}

// Fails fast on a broken registry so mistakes show at startup, not on click.
function validateLinks(p) {
  const ok =
    Array.isArray(p.links) &&
    p.links.every((l) => l && typeof l.label === 'string' && l.label && /^https?:\/\//.test(l.url));
  if (!ok) {
    throw new Error(`Project "${p.id}": links must be a list of {label, url} with http(s) urls.`);
  }
}

export function validateProjects(projects) {
  const seen = new Set();
  for (const p of projects) {
    if (p.viewOnly !== undefined && typeof p.viewOnly !== 'boolean') {
      throw new Error(`Project "${p.id}": viewOnly must be true or false.`);
    }
    // View-only projects run on their own (e.g. a systemd service): the hub
    // only opens them, so it needs no command to start them.
    if (!p.id || !p.port || (!p.viewOnly && (!p.command || !p.cwd))) {
      throw new Error(
        `Project "${p.id ?? '(no id)'}" needs id and port, plus cwd and command unless viewOnly.`,
      );
    }
    if (p.icon !== undefined && typeof p.icon !== 'string') {
      throw new Error(`Project "${p.id}": icon must be a string (an emoji or short text).`);
    }
    if (p.autostart !== undefined && typeof p.autostart !== 'boolean') {
      throw new Error(`Project "${p.id}": autostart must be true or false.`);
    }
    if (p.links !== undefined) validateLinks(p);
    if (seen.has(p.id)) throw new Error(`Duplicate project id: ${p.id}`);
    seen.add(p.id);
  }
  return projects;
}

export { HUB_CONFIG_PATH, PROJECTS_PATH };
