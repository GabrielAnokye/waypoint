import { join } from 'node:path';
import type { Browser, Page } from 'playwright';
import type { WorkflowStep } from '@waypoint/shared-types';
import { CONDITIONS } from '../benchmark/workflows.js';
import { startMutationServer } from '../mutation/server.js';
import { auditFixtureActions, forAction, type TargetEvent } from './action-audit.js';
import {
  captureAction,
  forStrategy,
  groupRows,
  makeScreenshotsDirectory,
  replaySequence,
  saveCsv,
  saveRows,
  sequence,
  VIEWPORT,
  writeJson,
  type Operation,
  type Strategy,
} from './common.js';

interface Action {
  truth: string;
  operation: Operation;
  frame?: string;
  revealDelayMs?: number;
}
interface WorkflowCase {
  name: string;
  fixture: string;
  actions: Action[];
  checks: Array<{
    truth: string;
    property: 'text' | 'value' | 'checked';
    expected: string | boolean;
    frame?: string;
  }>;
  hash?: string;
  settleMs?: number;
}
const click = (truth: string): Action => ({ truth, operation: { type: 'click' } });
const type = (truth: string, value: string): Action => ({
  truth,
  operation: { type: 'type', value },
});
const select = (truth: string, value: string): Action => ({
  truth,
  operation: { type: 'select', option: { by: 'value', value } },
});
const textIs = (truth: string, expected: string) => ({
  truth,
  property: 'text' as const,
  expected,
});
const valueIs = (truth: string, expected: string) => ({
  truth,
  property: 'value' as const,
  expected,
});
const selector = (truth: string) => `[data-truth-id="${truth}"]`;

export const WORKFLOWS: WorkflowCase[] = [
  {
    name: 'login-and-submit',
    fixture: 'forms',
    actions: [
      type('login-email', 'waypoint@example.test'),
      type('login-password', 'fixture-only'),
      click('remember-me'),
      click('login-submit'),
    ],
    checks: [
      textIs('login-result', 'Logged in as waypoint@example.test'),
      { truth: 'remember-me', property: 'checked', expected: true },
    ],
  },
  {
    name: 'filter-and-remove-demo-rows',
    fixture: 'tables',
    actions: [
      type('table-search', 'User 31'),
      click('select-all'),
      click('delete-selected'),
    ],
    checks: [
      textIs('table-status', 'Deleted 1 user(s)'),
      valueIs('table-search', 'User 31'),
    ],
  },
  {
    name: 'choose-country-and-priority',
    fixture: 'dropdowns',
    actions: [
      select('native-select', 'gh'),
      click('custom-trigger'),
      click('opt-high'),
    ],
    checks: [
      valueIs('native-select', 'gh'),
      textIs('selection-result', 'custom: High'),
    ],
  },
  {
    name: 'navigate-and-save-spa-settings',
    fixture: 'spa',
    actions: [click('nav-settings'), click('dark-mode'), click('save-settings')],
    checks: [
      textIs('settings-saved', 'Settings saved!'),
      { truth: 'dark-mode', property: 'checked', expected: true },
    ],
    hash: '#/settings',
  },
  {
    name: 'progressive-setup',
    fixture: 'delayed',
    actions: [
      click('reveal-step1'),
      type('step1-input', 'Weekly workflow'),
      click('reveal-step2'),
      select('step2-select', 'advanced'),
      click('reveal-step3'),
    ],
    checks: [
      valueIs('step1-input', 'Weekly workflow'),
      valueIs('step2-select', 'advanced'),
      textIs('step3-complete', 'Setup complete!'),
    ],
  },
  {
    name: 'delayed-modal-confirmation',
    fixture: 'delayed',
    actions: [
      { ...click('trigger-modal'), revealDelayMs: 1150 },
      click('modal-confirm'),
    ],
    checks: [textIs('modal-result', 'Modal confirmed')],
  },
  {
    name: 'sequential-ambiguous-buttons',
    fixture: 'ambiguous',
    actions: [click('delete-alpha'), click('delete-beta'), click('delete-gamma')],
    checks: [],
  },
  {
    name: 'host-and-embedded-submission',
    fixture: 'iframe',
    actions: [
      click('host-button'),
      type('iframe-name-input', 'Research participant'),
      type('iframe-email-input', 'waypoint@example.test'),
      click('iframe-submit'),
    ].map((action, index) => (index ? { ...action, frame: 'form-frame' } : action)),
    checks: [
      { ...valueIs('iframe-name-input', 'Research participant'), frame: 'form-frame' },
      {
        ...valueIs('iframe-email-input', 'waypoint@example.test'),
        frame: 'form-frame',
      },
      {
        ...textIs('iframe-result', 'Submitted: Research participant'),
        frame: 'form-frame',
      },
    ],
  },
  {
    name: 'shadow-input-and-submit',
    fixture: 'shadow-dom',
    actions: [
      type('light-input', 'Light entry'),
      type('shadow-input', 'Shadow entry'),
      click('shadow-button'),
    ],
    checks: [
      valueIs('light-input', 'Light entry'),
      textIs('shadow-result', 'Shadow clicked! Input: Shadow entry'),
    ],
  },
];
const strategies: Strategy[] = [
  'ranked',
  'structural',
  'intent',
  'testContract',
  'coordinate',
];
const seeds = ['sequence-a', 'sequence-b', 'sequence-c'];

async function finalState(page: Page, spec: WorkflowCase) {
  const observed = [];
  for (const check of spec.checks) {
    const scope = check.frame ? page.frame({ name: check.frame }) : page.mainFrame();
    const target = scope?.locator(selector(check.truth));
    let actual: string | boolean | null = null;
    let visible = false;
    if (target && (await target.count()) === 1) {
      visible = await target.isVisible();
      actual = await target
        .evaluate((el, property) => {
          if (property === 'value') return (el as HTMLInputElement).value;
          if (property === 'checked') return (el as HTMLInputElement).checked;
          return el.textContent?.trim().replace(/\s+/g, ' ') ?? null;
        }, check.property)
        .catch(() => null);
    }
    observed.push({
      ...check,
      actual,
      visible,
      matched: visible && actual === check.expected,
    });
  }
  if (spec.name === 'sequential-ambiguous-buttons') {
    // status classes/ID are deliberately mutated, but the page's own output text
    // still exposes the final state. Target identity is checked on all 3 events.
    const status = await page
      .locator('body > div')
      .evaluateAll(
        (elements) =>
          elements
            .map((el) => el.textContent?.trim())
            .find((value) => value?.startsWith('Deleted ')) ?? null
      );
    observed.push({
      truth: 'page-status',
      property: 'text',
      expected: 'Deleted Gamma',
      actual: status,
      visible: status !== null,
      matched: status === 'Deleted Gamma',
    });
  }
  const hash = new URL(page.url()).hash;
  return {
    url: page.url(),
    hash,
    checks: observed,
    matched:
      observed.every((check) => check.matched) && (!spec.hash || spec.hash === hash),
  };
}

async function capture(browser: Browser, base: string, spec: WorkflowCase) {
  const context = await browser.newContext({ viewport: VIEWPORT });
  try {
    const page = await context.newPage();
    await page.goto(new URL(spec.fixture + '.html', base).href);
    const recording = [];
    for (const [index, action] of spec.actions.entries()) {
      const scope = action.frame
        ? page.frame({ name: action.frame })
        : page.mainFrame();
      const target = scope!.locator(selector(action.truth));
      recording.push(
        await captureAction(
          page,
          target,
          `action-${index + 1}`,
          action.operation,
          true,
          action.frame
        )
      );
      if (action.operation.type === 'type') await target.fill(action.operation.value);
      else if (action.operation.type === 'select')
        await target.selectOption(action.operation.option.value);
      else if (action.operation.type === 'press')
        await target.press(action.operation.key);
      else await target.click();
      if (action.revealDelayMs)
        await new Promise((resolve) => setTimeout(resolve, action.revealDelayMs));
    }
    const reference = await finalState(page, spec);
    if (!reference.matched)
      throw new Error(
        `Reference sequence ${spec.name} did not satisfy the independent oracle: ${JSON.stringify(reference)}`
      );
    return { recording, reference };
  } finally {
    await context.close();
  }
}

async function trial(
  browser: Browser,
  base: string,
  spec: WorkflowCase,
  recording: Awaited<ReturnType<typeof capture>>['recording'],
  condition: (typeof CONDITIONS)[number],
  strategy: Strategy,
  healing: boolean,
  seed: string,
  screenshot?: string
) {
  const url = new URL(spec.fixture + '.html', base);
  url.searchParams.set('seed', seed);
  if (condition !== 'none') url.searchParams.set('mutation', condition);
  const hits: TargetEvent[] = [];
  const stepHits: TargetEvent[][] = [];
  const pageErrors: string[] = [];
  let hitIndex = 0;
  const steps = recording.map((item) => forStrategy(item, strategy));
  const run = await replaySequence(browser, sequence(spec.name, url.href, steps), {
    strategy,
    healing,
    prepare: async (page) => {
      page.on('pageerror', (error) => pageErrors.push(error.message));
      await auditFixtureActions(page, hits);
    },
    afterStep: async (page, step: WorkflowStep) => {
      if (step.type === 'goto') return;
      await page.evaluate(() => document.readyState);
      stepHits.push(hits.slice(hitIndex));
      hitIndex = hits.length;
      const delay = spec.actions[stepHits.length - 1]?.revealDelayMs;
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    },
    observe: async (page) => {
      const state = await finalState(page, spec);
      if (screenshot) await page.screenshot({ path: screenshot });
      return state;
    },
  });
  const actionTrace = spec.actions.map((action, index) => {
    const stepId = steps[index]!.id;
    const outcome = run.events.find(
      (row) =>
        (row.kind === 'step.succeeded' || row.kind === 'step.failed') &&
        row.stepId === stepId
    );
    const actual = forAction(
      stepHits[index] ?? (outcome?.kind === 'step.failed' ? hits.slice(hitIndex) : []),
      action.operation.type
    );
    const wrong = actual.some((event) => event.resolvedTruthId !== action.truth);
    const correct =
      !wrong && actual.some((event) => event.resolvedTruthId === action.truth);
    return {
      stepId,
      expectedTruthId: action.truth,
      action: action.operation.type,
      actual,
      wrong,
      correct,
      outcome,
    };
  });
  const status = run.events.find((e) => e.kind === 'run.finished');
  const wrongActions = actionTrace.filter((row) => row.wrong).length;
  const firstFailure = run.events.find((e) => e.kind === 'step.failed');
  const manual = firstFailure?.error.code === 'needs_manual_intervention';
  const recovered = actionTrace.filter(
    (a) =>
      a.correct &&
      a.outcome?.kind === 'step.succeeded' &&
      a.outcome.healingOutcome === 'autonomous_repair'
  ).length;
  const wrong = actionTrace.find((a) => a.wrong);
  const unconfirmed = actionTrace.find((a) => !a.correct);
  const completed =
    status?.status === 'succeeded' &&
    !unconfirmed &&
    !manual &&
    Boolean(run.observation?.matched);
  return {
    workflow: spec.name,
    fixture: spec.fixture,
    url: url.href,
    condition,
    strategy,
    healing,
    seed,
    completed,
    manual,
    recovered,
    wrongActions,
    failureStep: wrong?.stepId ?? firstFailure?.stepId ?? unconfirmed?.stepId,
    reason: completed
      ? undefined
      : wrong
        ? 'wrong_target'
        : (firstFailure?.error.code ??
          (unconfirmed ? 'unconfirmed_target_delivery' : 'final_state_mismatch')),
    pageErrors,
    actionTrace,
    ...run,
  };
}

export async function evaluateSequential(browser: Browser, directory: string) {
  const server = await startMutationServer();
  const screenshots = await makeScreenshotsDirectory(directory);
  const rows: Awaited<ReturnType<typeof trial>>[] = [];
  const recordings = [];
  try {
    for (const spec of WORKFLOWS)
      recordings.push({ spec, ...(await capture(browser, server.url, spec)) });
    for (const reference of recordings) {
      const { spec } = reference;
      for (const condition of CONDITIONS) {
        for (const strategy of strategies) {
          for (const seed of seeds) {
            for (const healing of [false, true]) {
              const screenshot =
                seed === seeds[0] &&
                spec.name === 'login-and-submit' &&
                condition === 'attribute' &&
                strategy === 'testContract'
                  ? join(
                      screenshots,
                      `login-attribute-testContract-${healing ? 'on' : 'off'}.png`
                    )
                  : undefined;
              rows.push(
                await trial(
                  browser,
                  server.url,
                  spec,
                  reference.recording,
                  condition,
                  strategy,
                  healing,
                  seed,
                  screenshot
                )
              );
            }
          }
        }
      }
      await saveRows(directory, rows);
      await writeJson(directory, 'recordings.json', recordings);
      console.log(
        `Measured sequential workflow ${spec.name} (${rows.length} cumulative trials)`
      );
    }
    const summary = groupRows(
      rows,
      (r) => `${r.strategy}|${r.condition}|${r.healing}`
    ).map((group) => {
      const { strategy, condition, healing } = group[0]!;
      const successes = group.filter((r) => r.completed);
      const times = successes.map((r) => r.durationMs).sort((a, b) => a - b);
      return {
        strategy,
        condition,
        healing,
        n: group.length,
        completed: successes.length,
        failed: group.length - successes.length,
        wrongActions: group.reduce((sum, r) => sum + r.wrongActions, 0),
        recoveredActions: group.reduce((sum, r) => sum + r.recovered, 0),
        manual: group.filter((r) => r.manual).length,
        completionRate: successes.length / group.length,
        meanAllMs: group.reduce((sum, r) => sum + r.durationMs, 0) / group.length,
        meanCompletionMs: times.length
          ? times.reduce((a, b) => a + b, 0) / times.length
          : null,
        medianCompletionMs: times.length
          ? (times[Math.floor((times.length - 1) / 2)]! +
              times[Math.ceil((times.length - 1) / 2)]!) /
            2
          : null,
      };
    });
    await Promise.all([
      saveRows(directory, rows),
      saveCsv(directory, 'summary.csv', summary),
      writeJson(directory, 'summary.json', summary),
      writeJson(directory, 'recordings.json', recordings),
      writeJson(directory, 'configuration.json', {
        workflows: WORKFLOWS,
        strategies,
        conditions: CONDITIONS,
        seeds,
        repetitions: seeds.length,
        excluded: [],
        variants: ['labeled'],
        retries: 0,
        grading:
          'Executor succeeded; each required action hit the expected fixture ID and final postconditions passed. Record true Playwright actions and grade independently. No manual repair.',
      }),
    ]);
  } finally {
    await server.stop();
  }
}
