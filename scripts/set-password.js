#!/usr/bin/env node
// Interactive first-run setup: asks for a launcher password (hidden input),
// generates a session secret, and writes hub.config.json. Re-run any time to
// change the password; existing host/port settings are preserved.
import { readFile, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { hashPassword, newSessionSecret } from '../src/auth.js';
import { HUB_CONFIG_PATH } from '../src/config.js';

function prompt(question, { hidden = false } = {}) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    if (hidden) {
      // Suppress echo so the typed password is not shown.
      const onData = () => rl.output.write('\x1b[2K\r' + question);
      rl.input.on('data', onData);
      rl.question(question, (answer) => {
        rl.input.off('data', onData);
        rl.output.write('\n');
        rl.close();
        resolve(answer);
      });
    } else {
      rl.question(question, (answer) => {
        rl.close();
        resolve(answer);
      });
    }
  });
}

async function existingConfig() {
  try {
    return JSON.parse(await readFile(HUB_CONFIG_PATH, 'utf8'));
  } catch {
    return null;
  }
}

const current = await existingConfig();

const password = await prompt('Choose a launcher password: ', { hidden: true });
if (password.length < 6) {
  console.error('Password must be at least 6 characters.');
  process.exit(1);
}
const confirm = await prompt('Confirm password: ', { hidden: true });
if (password !== confirm) {
  console.error('Passwords did not match.');
  process.exit(1);
}

const config = {
  host: current?.host ?? '0.0.0.0',
  port: current?.port ?? 8077,
  passwordHash: hashPassword(password),
  // Keep the existing secret so active sessions survive a password change,
  // unless this is first-time setup.
  sessionSecret: current?.sessionSecret ?? newSessionSecret(),
};

await writeFile(HUB_CONFIG_PATH, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
console.log(`Saved ${HUB_CONFIG_PATH}`);
console.log(`Launcher will listen on ${config.host}:${config.port}.`);
console.log('Start it with:  npm start');
