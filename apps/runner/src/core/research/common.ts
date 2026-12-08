import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  WorkflowSchema,
  WorkflowStepSchema,
  type Locator,
  type LocatorFamily,
  type RunEvent,
  type Workflow,
  type WorkflowStep,
} from '@waypoint/shared-types';
import type { Browser, Locator as BrowserLocator, Page } from 'playwright';
import { installFeatures, snapshotElement } from '../dom-features.js';
import { executeWorkflow } from '../executor.js';
import { createPlaywrightLauncher } from '../playwright-launcher.js';

export const VIEWPORT = { width: 1280, height: 800 };
export function groupRows<T>(rows: T[], keyOf: (row: T) => string): T[][] {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return [...groups.values()];
}
export const FAMILIES = ['coordinate', 'structural', 'intent', 'testContract'] as const;
export const STRATEGIES = ['ranked', ...FAMILIES] as const;
export type Strategy = (typeof STRATEGIES)[number];
export type Operation =
  | { type: 'click' }
  | { type: 'type'; value: string }
  | { type: 'select'; option: { by: 'value'; value: string } }
  | { type: 'press'; key: string };

export const NO_CONTRACT = '__waypoint_absent_test_contract__';
export const STEP_TIMEOUT = 2300;
const retryPolicy = { maxAttempts: 1, backoffMs: 0, strategy: 'fixed' };

export async function writeJson(
  directory: string,
  name: string,
  data: unknown
): Promise<void> {
  await writeFile(join(directory, name), JSON.stringify(data, null, 2) + '\n');
}

export async function saveRows<T extends object>(
  directory: string,
  rows: T[]
): Promise<void> {
  await writeFile(
    join(directory, 'raw.jsonl'),
    rows.map((row) => JSON.stringify(row)).join('\n') + '\n'
  );
}

export async function saveCsv(
  directory: string,
  name: string,
  rows: object[]
): Promise<void> {
  const keys = [...new Set(rows.flatMap(Object.keys))];
  const quote = (value: unknown) =>
    '"' + String(value ?? '').replaceAll('"', '""') + '"';
  const body = rows.map((row) =>
    keys.map((key) => quote((row as Record<string, unknown>)[key])).join(',')
  );
  await writeFile(join(directory, name), [keys.join(','), ...body].join('\n') + '\n');
}

export const errorText = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error))
    .split('\n')
    .slice(0, 2)
    .join(' ');

export function captureStep(
  id: string,
  operation: Operation,
  locators: Locator[],
  annotations: object = {}
): WorkflowStep {
  return WorkflowStepSchema.parse({
    ...operation,
    id,
    primaryLocator: locators[0],
    fallbackLocators: locators.slice(1),
    timeoutMs: STEP_TIMEOUT,
    retryPolicy,
    ...annotations,
  });
}

export async function captureAction(
  page: Page,
  target: BrowserLocator,
  id: string,
  operation: Operation,
  grading = false,
  frameName?: string
): Promise<{ step: WorkflowStep; families: Record<LocatorFamily, Locator> }> {
  const frame = frameName ? page.frame({ name: frameName }) : page.mainFrame();
  if (!frame) throw new Error(`Capture frame ${frameName} is missing`);
  await target.waitFor({ state: 'visible', timeout: STEP_TIMEOUT });
  await target.scrollIntoViewIfNeeded();
  await installFeatures(frame);
  const snapshot = await snapshotElement(target, grading);
  const box = await target.boundingBox();
  if (!box) throw new Error(`Missing viewport box for ${id}`);
  const { path, testId } = await target.evaluate((el) => {
    const parts: string[] = [];
    let current: Element | null = el;
    while (current) {
      if (current.id) {
        parts.unshift('#' + CSS.escape(current.id));
        break;
      }
      const parent: Element | null = current.parentElement;
      const siblings = parent
        ? [...parent.children].filter((e) => e.tagName === current!.tagName)
        : [current];
      parts.unshift(
        `${current.localName}:nth-of-type(${1 + siblings.indexOf(current)})`
      );
      const root = current.getRootNode() as ShadowRoot;
      current = parent ?? root.host ?? null;
    }
    return { path: parts.join(' > '), testId: el.getAttribute('data-testid') };
  });
  if ((await frame.locator(path).count()) !== 1)
    throw new Error(`Capture path is not unique for ${id}: ${path}`);
  const families: Record<LocatorFamily, Locator> = {
    coordinate: {
      kind: 'coordinates',
      x: Math.round(box.x + box.width / 2),
      y: Math.round(box.y + box.height / 2),
    },
    structural: { kind: 'css', selector: path },
    intent:
      snapshot.role && snapshot.accessibleName
        ? { kind: 'role', role: snapshot.role, name: snapshot.accessibleName }
        : snapshot.placeholder
          ? { kind: 'placeholder', placeholder: snapshot.placeholder }
          : snapshot.innerText
            ? { kind: 'text', text: snapshot.innerText, exact: true }
            : { kind: 'text', text: '__waypoint_absent_intent__', exact: true },
    testContract: { kind: 'testId', testId: testId ?? NO_CONTRACT },
  };
  const framePath = frameName
    ? [{ name: frameName, index: page.mainFrame().childFrames().indexOf(frame) }]
    : undefined;
  const contract = testId ? [families.testContract] : [];
  return {
    families,
    step: captureStep(
      id,
      operation,
      [families.intent, ...contract, families.structural, families.coordinate],
      { snapshot, ...(framePath ? { framePath } : {}) }
    ),
  };
}

export function forStrategy(
  recording: { step: WorkflowStep; families: Record<LocatorFamily, Locator> },
  strategy: Strategy
): WorkflowStep {
  if (strategy === 'ranked') return recording.step;
  return WorkflowStepSchema.parse({
    ...recording.step,
    primaryLocator: recording.families[strategy],
    fallbackLocators: [],
  });
}

export function sequence(id: string, url: string, steps: WorkflowStep[]): Workflow {
  const timestamp = new Date().toISOString();
  return WorkflowSchema.parse({
    schemaVersion: 1,
    workflowVersion: 1,
    workflowId: id,
    name: id,
    trigger: { type: 'manual' },
    createdAt: timestamp,
    updatedAt: timestamp,
    steps: [
      {
        id: 'open-page',
        type: 'goto',
        url,
        waitUntil: 'domcontentloaded',
        timeoutMs: 15_000,
        retryPolicy,
      },
      ...steps,
    ],
  });
}

export interface BrowserTrialOptions<State> {
  strategy: Strategy;
  healing: boolean;
  prepare?: (page: Page) => Promise<void>;
  observe: (page: Page) => Promise<State>;
  afterStep?: (page: Page, step: WorkflowStep) => Promise<void>;
}

/** Delegate each step to the application launcher and keep the page for the final oracle. */
export async function replaySequence<State>(
  browser: Browser,
  workflow: Workflow,
  options: BrowserTrialOptions<State>
) {
  let activePage: Page | undefined;
  const launcher = createPlaywrightLauncher({
    isolatedBrowser: browser,
    headless: true,
    slowMo: 0,
    keepOpenMs: 0,
    highlight: false,
    ...(options.strategy === 'ranked' ? {} : { allowedFamily: options.strategy }),
    onIsolatedPage: async (page) => {
      activePage = page;
      await options.prepare?.(page);
    },
  });
  const events: RunEvent[] = [];
  let observation: State | undefined;
  let observationError: string | undefined;
  const start = performance.now();
  let durationMs = 0;
  try {
    for await (const event of executeWorkflow(workflow, {
      // Retain the context after execution so the final application state can be audited.
      launcher: {
        async executeStep(step, ctx) {
          const result = await launcher.executeStep(step, ctx);
          await options.afterStep?.(activePage!, step);
          return result;
        },
      },
      healingEnabled: options.healing,
    }))
      events.push(event);
    durationMs = performance.now() - start;
    if (activePage) {
      try {
        observation = await options.observe(activePage);
      } catch (error) {
        observationError = errorText(error);
      }
    }
  } finally {
    await launcher.dispose();
  }
  return { events, durationMs, observation, observationError };
}

export async function makeScreenshotsDirectory(directory: string): Promise<string> {
  const screenshots = join(directory, 'screenshots');
  await mkdir(screenshots);
  return screenshots;
}
