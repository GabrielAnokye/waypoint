import { join } from 'node:path';
import type { Browser, Page } from 'playwright';
import type {
  FeatureScores,
  HealingTelemetry,
  WorkflowStep,
} from '@waypoint/shared-types';
import { executeElementAction } from '../element-action.js';
import { DEFAULT_THRESHOLDS, DEFAULT_WEIGHTS, HealingError } from '../healer.js';
import type { MutationType } from '../mutation/mutators.js';
import { startMutationServer } from '../mutation/server.js';
import { auditFixtureActions, forAction, type TargetEvent } from './action-audit.js';
import {
  captureAction,
  errorText,
  groupRows,
  makeScreenshotsDirectory,
  saveCsv,
  saveRows,
  VIEWPORT,
  writeJson,
  type Operation,
} from './common.js';

interface Case {
  id: string;
  fixture: string;
  truth: string;
  change: MutationType | 'removed' | 'reordered' | 'icon-only' | 'replacement';
  operation: Operation;
  setup?: string;
  frame?: string;
}
const click: Operation = { type: 'click' };
const type = (value: string): Operation => ({ type: 'type', value });
const select = (value: string): Operation => ({
  type: 'select',
  option: { by: 'value', value },
});

export const CASES: Case[] = [
  {
    id: 'login-submit-id',
    fixture: 'forms',
    truth: 'login-submit',
    change: 'attribute',
    operation: click,
  },
  {
    id: 'registration-similar-form',
    fixture: 'forms',
    truth: 'reg-submit',
    change: 'structural',
    operation: click,
  },
  {
    id: 'email-label-degraded',
    fixture: 'forms',
    truth: 'login-email',
    change: 'semantic',
    operation: type('waypoint@example.test'),
  },
  {
    id: 'phone-layout',
    fixture: 'forms',
    truth: 'reg-phone',
    change: 'layout',
    operation: type('+15550111'),
  },
  {
    id: 'password-removed',
    fixture: 'forms',
    truth: 'login-password',
    change: 'removed',
    operation: type('fixture-only'),
  },
  {
    id: 'registration-renamed',
    fixture: 'forms',
    truth: 'reg-submit',
    change: 'content',
    operation: click,
  },
  {
    id: 'native-select-attribute',
    fixture: 'dropdowns',
    truth: 'native-select',
    change: 'attribute',
    operation: select('gh'),
  },
  {
    id: 'priority-option',
    fixture: 'dropdowns',
    truth: 'opt-high',
    change: 'semantic',
    operation: click,
    setup: 'toggleCustom()',
  },
  {
    id: 'option-layout',
    fixture: 'dropdowns',
    truth: 'opt-medium',
    change: 'layout',
    operation: click,
    setup: 'toggleCustom()',
  },
  {
    id: 'city-input-label',
    fixture: 'dropdowns',
    truth: 'combobox-input',
    change: 'content',
    operation: type('Accra'),
  },
  {
    id: 'multiple-select',
    fixture: 'dropdowns',
    truth: 'multi-select',
    change: 'structural',
    operation: select('js'),
  },
  {
    id: 'alpha-reordered',
    fixture: 'ambiguous',
    truth: 'delete-alpha',
    change: 'reordered',
    operation: click,
  },
  {
    id: 'identical-beta',
    fixture: 'ambiguous',
    truth: 'delete-beta',
    change: 'structural',
    operation: click,
  },
  {
    id: 'repeated-link-missing',
    fixture: 'ambiguous',
    truth: 'view-b',
    change: 'removed',
    operation: click,
  },
  {
    id: 'icon-only-action',
    fixture: 'ambiguous',
    truth: 'action-save',
    change: 'icon-only',
    operation: click,
  },
  {
    id: 'row-delete',
    fixture: 'tables',
    truth: 'delete-2',
    change: 'reordered',
    operation: click,
  },
  {
    id: 'row-checkbox-missing',
    fixture: 'tables',
    truth: 'row-check-2',
    change: 'removed',
    operation: click,
  },
  {
    id: 'table-search',
    fixture: 'tables',
    truth: 'table-search',
    change: 'layout',
    operation: type('User 31'),
  },
  {
    id: 'sort-header',
    fixture: 'tables',
    truth: 'col-name',
    change: 'content',
    operation: click,
  },
  {
    id: 'next-disclosure',
    fixture: 'delayed',
    truth: 'reveal-step2',
    change: 'structural',
    operation: click,
    setup: 'revealStep(1)',
  },
  {
    id: 'setup-input',
    fixture: 'delayed',
    truth: 'step1-input',
    change: 'attribute',
    operation: type('Waypoint project'),
    setup: 'revealStep(1)',
  },
  {
    id: 'delayed-missing',
    fixture: 'delayed',
    truth: 'load-skeleton',
    change: 'removed',
    operation: click,
  },
  {
    id: 'navigation-reordered',
    fixture: 'spa',
    truth: 'nav-profile',
    change: 'reordered',
    operation: click,
  },
  {
    id: 'navigation-semantic',
    fixture: 'spa',
    truth: 'nav-settings',
    change: 'semantic',
    operation: click,
  },
  {
    id: 'settings-replacement',
    fixture: 'spa',
    truth: 'save-settings',
    change: 'replacement',
    operation: click,
    setup: "renderPage('/settings')",
  },
  {
    id: 'settings-checkbox-layout',
    fixture: 'spa',
    truth: 'dark-mode',
    change: 'layout',
    operation: click,
    setup: "renderPage('/settings')",
  },
  {
    id: 'iframe-email',
    fixture: 'iframe',
    truth: 'iframe-email-input',
    change: 'semantic',
    operation: type('waypoint@example.test'),
    frame: 'form-frame',
  },
  {
    id: 'iframe-repeated-approve',
    fixture: 'iframe',
    truth: 'iframe-btn-approve',
    change: 'structural',
    operation: click,
    frame: 'actions-frame',
  },
  {
    id: 'iframe-reject-icon',
    fixture: 'iframe',
    truth: 'iframe-btn-reject',
    change: 'icon-only',
    operation: click,
    frame: 'actions-frame',
  },
  {
    id: 'shadow-control',
    fixture: 'shadow-dom',
    truth: 'shadow-button',
    change: 'attribute',
    operation: click,
  },
  {
    id: 'shadow-input-moved',
    fixture: 'shadow-dom',
    truth: 'shadow-input',
    change: 'layout',
    operation: type('Across the shadow root'),
  },
  {
    id: 'slotted-wrapper',
    fixture: 'shadow-dom',
    truth: 'slotted-button',
    change: 'structural',
    operation: click,
  },
];

const calibration = new Set(['forms', 'dropdowns', 'ambiguous']);
const split = (scenario: Case) =>
  calibration.has(scenario.fixture) ? 'calibration' : 'held-out';
const seeds = ['threshold-a', 'threshold-b'];
const POLICIES = [
  { name: 'greedy_top1', score: 0, margin: 0 },
  { name: 'permissive', score: 0.55, margin: 0.03 },
  { name: 'score_065_margin_005', score: 0.65, margin: 0.05 },
  { name: 'score_070_margin_010', score: 0.7, margin: 0.1 },
  { name: 'waypoint', ...DEFAULT_THRESHOLDS },
  { name: 'score_075_margin_005', score: 0.75, margin: 0.05 },
  { name: 'score_080_margin_010', score: 0.8, margin: 0.1 },
  { name: 'conservative', score: 0.85, margin: 0.2 },
  { name: 'strict', score: 0.9, margin: 0.25 },
];

function without(feature: keyof FeatureScores): FeatureScores {
  const denom = 1 - DEFAULT_WEIGHTS[feature];
  return {
    semantic: feature === 'semantic' ? 0 : DEFAULT_WEIGHTS.semantic / denom,
    text: feature === 'text' ? 0 : DEFAULT_WEIGHTS.text / denom,
    attributes: feature === 'attributes' ? 0 : DEFAULT_WEIGHTS.attributes / denom,
    structural: feature === 'structural' ? 0 : DEFAULT_WEIGHTS.structural / denom,
    position: feature === 'position' ? 0 : DEFAULT_WEIGHTS.position / denom,
  };
}
const MODELS = [
  { name: 'waypoint', weights: DEFAULT_WEIGHTS },
  {
    name: 'equal',
    weights: {
      semantic: 0.2,
      text: 0.2,
      attributes: 0.2,
      structural: 0.2,
      position: 0.2,
    },
  },
  {
    name: 'semantic_heavy',
    weights: {
      semantic: 0.55,
      text: 0.15,
      attributes: 0.15,
      structural: 0.075,
      position: 0.075,
    },
  },
  {
    name: 'text_heavy',
    weights: {
      semantic: 0.2,
      text: 0.45,
      attributes: 0.15,
      structural: 0.1,
      position: 0.1,
    },
  },
  ...(['semantic', 'text', 'attributes', 'structural', 'position'] as const).map(
    (feature) => ({ name: 'without_' + feature, weights: without(feature) })
  ),
];
const EXTRA = new Set(['removed', 'reordered', 'icon-only', 'replacement']);
const truthSelector = (truth: string) => `[data-truth-id="${truth}"]`;

async function prepare(page: Page, base: string, scenario: Case, seed?: string) {
  const url = new URL(scenario.fixture + '.html', base);
  if (seed) {
    url.searchParams.set('seed', seed);
    if (!EXTRA.has(scenario.change)) url.searchParams.set('mutation', scenario.change);
  }
  const response = await page.goto(url.href, { waitUntil: 'load' });
  if (!response?.ok()) throw new Error(`Fixture response ${response?.status()}`);
  if (scenario.setup) await page.evaluate(scenario.setup);
  const scope = scenario.frame
    ? page.frame({ name: scenario.frame })
    : page.mainFrame();
  if (!scope) throw new Error('Scenario frame is unavailable');
  const target = scope.locator(truthSelector(scenario.truth));
  if ((await target.count()) !== 1)
    throw new Error(`Fixture target missing before transform: ${scenario.id}`);
  if (scenario.id === 'icon-only-action') {
    await target.evaluate((el) => {
      el.setAttribute('aria-label', 'Save shortcuts');
      el.textContent = '★';
    });
  }
  if (seed && EXTRA.has(scenario.change)) {
    await target.evaluate((el, change) => {
      if (change === 'removed') el.remove();
      if (change === 'reordered') {
        const row = el.closest('tr,.card') ?? el;
        row.parentElement!.append(row);
      }
      if (change === 'icon-only') {
        el.setAttribute(
          'aria-label',
          el.getAttribute('aria-label') ?? el.textContent!.trim()
        );
        el.textContent = '◇';
      }
      if (change === 'replacement') {
        // This fixture's action is an inline handler, which cloneNode retains.
        if (!el.hasAttribute('onclick'))
          throw new Error('Replacement requires an inline fixture action');
        el.replaceWith(el.cloneNode(true));
      }
    }, scenario.change);
  }
  return { target, url: url.href };
}

async function capture(browser: Browser, base: string, scenario: Case) {
  const context = await browser.newContext({ viewport: VIEWPORT });
  try {
    const page = await context.newPage();
    const { target } = await prepare(page, base, scenario);
    const { step } = await captureAction(
      page,
      target,
      scenario.id,
      scenario.operation,
      true,
      scenario.frame
    );
    return {
      ...step,
      timeoutMs: 700,
      primaryLocator: { kind: 'css', selector: '[data-waypoint-missing-locator]' },
      fallbackLocators: [],
    } as WorkflowStep;
  } finally {
    await context.close();
  }
}

async function measure(
  browser: Browser,
  base: string,
  scenario: Case,
  step: WorkflowStep,
  seed: string,
  policy: (typeof POLICIES)[number],
  model: (typeof MODELS)[number],
  screenshot?: string
) {
  const context = await browser.newContext({ viewport: VIEWPORT });
  const hits: TargetEvent[] = [];
  try {
    const page = await context.newPage();
    await auditFixtureActions(page, hits);
    const { url } = await prepare(page, base, scenario, seed);
    const started = performance.now();
    let result: HealingTelemetry & { resolvedTruthId?: string | undefined } = {
      healingAttempted: false,
    };
    let error: string | undefined;
    try {
      result = await executeElementAction(page, step, {
        healingEnabled: true,
        thresholds: policy,
        weights: model.weights,
      });
    } catch (failure) {
      if (failure instanceof HealingError) result = failure.telemetry;
      else if (failure instanceof Error && 'telemetry' in failure)
        result = failure.telemetry as HealingTelemetry;
      error = errorText(failure);
    }
    const durationMs = performance.now() - started;
    await page.evaluate(() => document.readyState);
    const actual = forAction(hits, step.type);
    const wrong = actual.some((hit) => hit.resolvedTruthId !== scenario.truth);
    const grade = wrong
      ? 'incorrect'
      : !error && actual.some((hit) => hit.resolvedTruthId === scenario.truth)
        ? 'correct'
        : result.healingOutcome === 'needs_manual_intervention'
          ? 'manual'
          : result.healingOutcome === 'unrecoverable_failure'
            ? 'unrecoverable'
            : 'action_error';
    if (screenshot) await page.screenshot({ path: screenshot });
    return {
      scenario: scenario.id,
      fixture: scenario.fixture,
      split: split(scenario),
      change: scenario.change,
      targetPresent: scenario.change !== 'removed',
      url,
      seed,
      expectedTruthId: scenario.truth,
      originalType: step.type,
      policy: policy.name,
      model: model.name,
      grade,
      durationMs,
      actual,
      ...result,
      error,
    };
  } finally {
    await context.close();
  }
}

function summarize(
  rows: Awaited<ReturnType<typeof measure>>[],
  mode: 'policy' | 'model'
) {
  return groupRows(rows, (r) => `${r.split}/${r[mode]}`).map((group) => {
    const n = group.length;
    const correct = group.filter((r) => r.grade === 'correct').length;
    const incorrect = group.filter((r) => r.grade === 'incorrect').length;
    const manual = group.filter((r) => r.grade === 'manual').length;
    const unrecoverable = group.filter((r) => r.grade === 'unrecoverable').length;
    const errors = group.filter((r) => r.grade === 'action_error').length;
    const accepted = group.filter(
      (r) => r.healingOutcome === 'autonomous_repair'
    ).length;
    const time = group.map((r) => r.durationMs).sort((a, b) => a - b);
    return {
      split: group[0]!.split,
      configuration: group[0]![mode],
      n,
      correct,
      incorrect,
      manual,
      unrecoverable,
      errors,
      accepted,
      correctRate: correct / n,
      incorrectRate: incorrect / n,
      coverage: accepted / n,
      acceptedAccuracy: accepted ? correct / accepted : null,
      manualRate: manual / n,
      unrecoverableRate: unrecoverable / n,
      medianMs: (time[Math.floor((n - 1) / 2)]! + time[Math.ceil((n - 1) / 2)]!) / 2,
      meanMs: time.reduce((sum, t) => sum + t, 0) / n,
    };
  });
}

export async function evaluateThresholds(
  browser: Browser,
  thresholdDir: string,
  weightsDir: string
) {
  const server = await startMutationServer();
  const screenshots = await makeScreenshotsDirectory(thresholdDir);
  const captured: Array<{ scenario: Case; step: WorkflowStep }> = [];
  const thresholds: Awaited<ReturnType<typeof measure>>[] = [];
  const weights: typeof thresholds = [];
  try {
    for (const scenario of CASES)
      captured.push({ scenario, step: await capture(browser, server.url, scenario) });
    for (const partition of ['calibration', 'held-out'] as const) {
      for (const { scenario, step } of captured.filter(
        (row) => split(row.scenario) === partition
      )) {
        for (const seed of seeds) {
          let baseline: Awaited<ReturnType<typeof measure>> | undefined;
          for (const policy of POLICIES) {
            const picture =
              seed === seeds[0] &&
              policy.name === 'waypoint' &&
              ['identical-beta', 'settings-replacement'].includes(scenario.id)
                ? join(screenshots, scenario.id + '.png')
                : undefined;
            const row = await measure(
              browser,
              server.url,
              scenario,
              step,
              seed,
              policy,
              MODELS[0]!,
              picture
            );
            thresholds.push(row);
            if (policy.name === 'waypoint') baseline = row;
          }
          for (const model of MODELS) {
            if (model.name === 'waypoint') {
              // The same baseline configuration serves both comparisons.
              weights.push(baseline!);
            } else {
              weights.push(
                await measure(
                  browser,
                  server.url,
                  scenario,
                  step,
                  seed,
                  POLICIES[4]!,
                  model
                )
              );
            }
          }
        }
        console.log(`Measured ${partition} threshold and weights: ${scenario.id}`);
      }
    }
    for (const [directory, rows, mode] of [
      [thresholdDir, thresholds, 'policy'],
      [weightsDir, weights, 'model'],
    ] as const) {
      const summary = summarize(rows, mode);
      const eligible = summary.filter(
        (row) => row.split === 'calibration' && row.incorrect === 0
      );
      const calibrationChoice =
        eligible.sort(
          (a, b) =>
            b.correct - a.correct ||
            a.errors - b.errors ||
            Number(b.configuration === 'waypoint') -
              Number(a.configuration === 'waypoint')
        )[0]?.configuration ?? null;
      await Promise.all([
        saveRows(directory, rows),
        saveCsv(directory, 'summary.csv', summary),
        writeJson(directory, 'summary.json', summary),
        writeJson(directory, 'configuration.json', {
          seeds,
          repetitions: seeds.length,
          policies: POLICIES,
          models: MODELS,
          mode,
          calibration: [...calibration],
          manualFloor: 0.5,
          forcedFailureLocator: '[data-waypoint-missing-locator]',
          calibrationChoice,
          calibrationRule:
            'Zero wrong actions, most correct actions, fewest action errors, then prefer Waypoint on a tie.',
          captured,
          excluded: [],
        }),
      ]);
    }
  } finally {
    await server.stop();
  }
}
