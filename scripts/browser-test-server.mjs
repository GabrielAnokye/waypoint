import { execFileSync, spawn } from 'node:child_process';
import { join } from 'node:path';

const runtime = process.env.WAYPOINT_RUNTIME_DIR;
if (!runtime)
  throw new Error('The browser suite requires a temporary runtime directory.');

execFileSync('corepack', ['pnpm', '--filter', '@waypoint/extension', 'build'], {
  stdio: 'inherit',
  env: {
    ...process.env,
    WAYPOINT_EXTENSION_OUT_DIR: join(runtime, 'extension'),
    VITE_RUNNER_BASE_URL: 'http://127.0.0.1:3101',
  },
});

const runner = spawn(process.execPath, ['apps/runner/dist/index.js'], {
  stdio: 'inherit',
  env: process.env,
});
for (const signal of ['SIGINT', 'SIGTERM'])
  process.on(signal, () => runner.kill(signal));
runner.on('exit', (code) => {
  process.exitCode = code ?? 0;
});
