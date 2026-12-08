import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

const runtime = await mkdtemp(join(tmpdir(), 'waypoint-api-'));
const runner = spawn(process.execPath, ['apps/runner/dist/index.js'], {
  stdio: 'inherit',
  env: {
    ...process.env,
    WAYPOINT_RUNTIME_DIR: runtime,
    RUNNER_HOST: '127.0.0.1',
    RUNNER_PORT: '3210',
    BROWSER_ENGINE: 'chromium',
    BROWSER_HEADLESS: 'true',
    BROWSER_SLOW_MO: '0',
    BROWSER_KEEP_OPEN_MS: '0',
  },
});
const fixture = createServer((request, response) => {
  const path = new URL(request.url ?? '/', 'http://localhost').pathname;
  const button =
    path === '/dashboard' ? 'Refresh' : path === '/submit-demo' ? 'Submit' : undefined;
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  response.end(
    `<!doctype html><title>Waypoint API fixture</title>${
      button
        ? `<button data-truth-id="api-${button.toLowerCase()}"> ${button} </button>`
        : '<h1>Waypoint API test page</h1>'
    }`
  );
});
fixture.listen(3211, '127.0.0.1');
let stopping = false;
process.on('SIGTERM', () => {
  stopping = true;
  runner.kill('SIGTERM');
});
process.on('SIGINT', () => {
  stopping = true;
  runner.kill('SIGINT');
});
runner.on('exit', async (code) => {
  fixture.close();
  await rm(runtime, { recursive: true, force: true });
  process.exitCode = stopping ? 0 : (code ?? 1);
});
