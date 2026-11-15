// Powers off this PC. Allowed without a password for the user's own
// systemd service by logind's default polkit policy on most desktops.
import { spawn } from 'node:child_process';

export const POWER_OFF = { command: 'systemctl', args: ['poweroff'] };

export function powerOff(run = spawn) {
  const child = run(POWER_OFF.command, POWER_OFF.args, { stdio: 'ignore', detached: true });
  child.on('error', (err) => console.error('Power off failed:', err.message));
  child.unref();
  return child;
}
