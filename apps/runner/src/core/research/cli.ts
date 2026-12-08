import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve, relative } from 'node:path';
import { arch, platform, release } from 'node:os';
import { chromium, type Browser } from 'playwright';
import { VIEWPORT, writeJson } from './common.js';
import { evaluateExternal } from './external.js';
import { evaluateThresholds } from './threshold.js';
import { evaluateSequential } from './sequential.js';
import { evaluateConsistency } from './consistency.js';

const suites: Record<string, (browser: Browser, directory: string) => Promise<void>> = {
  sequential: evaluateSequential,
  consistency: evaluateConsistency,
  'external-live': (browser, directory) => evaluateExternal(browser, directory, false),
  'real-world-mutations': (browser, directory) =>
    evaluateExternal(browser, directory, true),
  thresholds: async (browser, directory) => {
    const threshold = join(directory, 'thresholds');
    const weights = join(directory, 'weights-ablation');
    await Promise.all([mkdir(threshold), mkdir(weights)]);
    await evaluateThresholds(browser, threshold, weights);
  },
};

async function fileDigests(
  root: string,
  directory = root
): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const item of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, item.name);
    if (item.isDirectory()) Object.assign(files, await fileDigests(root, path));
    else
      files[relative(root, path)] = createHash('sha256')
        .update(await readFile(path))
        .digest('hex');
  }
  return files;
}

const [name, output] = process.argv.slice(2);
const suite = name ? suites[name] : undefined;
if (!suite || !output)
  throw new Error(
    `Usage: node apps/runner/dist/core/research/cli.js <${Object.keys(suites).join('|')}> <new-output-directory>`
  );

const directory = resolve(output);
await mkdir(directory); // Existing directories are immutable.
const startedAt = new Date().toISOString();
const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'core.fsmonitor=false', ...args], { encoding: 'utf8' });
const commit = git('rev-parse', 'HEAD').trim();
const scopes = [
  'apps',
  'packages',
  'tests',
  'scripts',
  'package.json',
  'pnpm-lock.yaml',
  'playwright.config.ts',
  'playwright.browser.config.ts',
];
const diff = git('diff', '--binary', 'HEAD', '--', ...scopes);
const source = join(directory, 'source');
await mkdir(source);
await writeFile(join(source, 'changes.patch'), diff);
const untracked = git(
  'ls-files',
  '--others',
  '--exclude-standard',
  '-z',
  '--',
  ...scopes
)
  .split('\0')
  .filter(Boolean);
for (const file of untracked) {
  const destination = join(source, 'new', file);
  await mkdir(resolve(destination, '..'), { recursive: true });
  await copyFile(file, destination);
}
const sourceFiles = await fileDigests(source);
const runtime = {
  commit,
  sourceFiles,
  trackedSourceDiffSha256: createHash('sha256').update(diff).digest('hex'),
  node: process.version,
  playwright: createRequire(import.meta.url)('playwright/package.json')
    .version as string,
  platform: platform(),
  architecture: arch(),
  osVersion: release(),
  timezone: 'America/Chicago',
  workers: 1,
  headless: true,
  viewport: name === 'consistency' ? { width: 1280, height: 1000 } : VIEWPORT,
  configuration:
    name === 'thresholds'
      ? ['thresholds/configuration.json', 'weights-ablation/configuration.json']
      : 'configuration.json',
  executionCommand: ['node', 'apps/runner/dist/core/research/cli.js', name, output],
};
const browser = await chromium.launch({ headless: true });
console.log(`Started ${name} at ${startedAt} in Chromium ${browser.version()}`);
try {
  await suite(browser, directory);
  if (name === 'thresholds') {
    for (const sub of ['thresholds', 'weights-ablation']) {
      const path = join(directory, sub);
      await writeJson(path, 'manifest.json', {
        ...runtime,
        experiment: sub,
        startedAt,
        finishedAt: new Date().toISOString(),
        browser: browser.version(),
        configuration: 'configuration.json',
        files: await fileDigests(path),
      });
    }
  }
  await writeJson(directory, 'manifest.json', {
    experiment: name,
    startedAt,
    finishedAt: new Date().toISOString(),
    ...runtime,
    browser: browser.version(),
    files: await fileDigests(directory),
  });
  console.log(`Completed ${name} in ${directory}`);
} finally {
  await browser.close();
}
