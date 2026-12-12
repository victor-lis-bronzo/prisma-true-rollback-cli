// Vitest globalSetup: compile the CLI once, before any test file runs, so the
// e2e suites (which execute `dist/cli.js` as a child process) never race each
// other by building concurrently.
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export default function setup(): void {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const r = spawnSync('npm', ['run', 'build'], {
    cwd: root,
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  if (r.status !== 0) {
    throw new Error(`npm run build failed:\n${r.stdout}\n${r.stderr}`);
  }
}
