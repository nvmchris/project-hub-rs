// Start projects flagged `autostart: true` when the hub boots. Apps that are
// already running (adopted, or served outside the hub) are left alone.

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @returns {Promise<{started: string[], skipped: string[], failed: string[]}>}
 */
export async function autostartProjects(manager, projects, { delayMs = 1000, log = console } = {}) {
  const result = { started: [], skipped: [], failed: [] };
  const flagged = projects.filter((p) => p.autostart && !p.viewOnly);
  for (const [i, p] of flagged.entries()) {
    try {
      if ((await manager.status(p.id)).state === 'running') {
        log.log(`Autostart: ${p.id} is already running`);
        result.skipped.push(p.id);
        continue;
      }
      if (i > 0 && delayMs > 0) await wait(delayMs); // spread the load on small machines
      manager.start(p.id);
      log.log(`Autostart: started ${p.id}`);
      result.started.push(p.id);
    } catch (err) {
      log.error(`Autostart: could not start ${p.id}: ${err.message}`);
      result.failed.push(p.id);
    }
  }
  return result;
}
