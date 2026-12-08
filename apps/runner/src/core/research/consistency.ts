import { readFile } from 'node:fs/promises';
import type { Browser } from 'playwright';
import type { Locator, LocatorFamily } from '@waypoint/shared-types';
import type { Observation } from '../benchmark/runner.js';
import {
  preparePage,
  type BenchmarkWorkflow,
  type Condition,
} from '../benchmark/workflows.js';
import { startMutationServer } from '../mutation/server.js';
import { executeElementAction } from '../element-action.js';
import type { StepExecutionResult } from '../executor.js';
import { HealingError } from '../healer.js';
import { auditFixtureActions, forAction, type TargetEvent } from './action-audit.js';
import { errorText, groupRows, saveCsv, saveRows, writeJson } from './common.js';

const ROOT = 'docs/benchmark-results';
const VIEWPORT = { width: 1280, height: 1000 };
const MINIMUM = 0.65;
const MODES = ['original', 'failure-triggered', 'consistency'] as const;
type Mode = (typeof MODES)[number];

async function measure(
  browser: Browser,
  base: string,
  source: Observation,
  definition: BenchmarkWorkflow,
  mode: Mode
) {
  const recorded = definition.steps.find((entry) => entry.step.id === source.stepId)!;
  const url = new URL(definition.page, base);
  url.searchParams.set('variant', definition.variant);
  const seed = `waypoint-repetition-${source.repetition}`;
  url.searchParams.set('seed', seed);
  if (source.condition !== 'none') url.searchParams.set('mutation', source.condition);
  const family: LocatorFamily = source.family;
  const step = {
    ...recorded.step,
    timeoutMs: 750,
    primaryLocator: recorded.families[family],
    fallbackLocators: [],
  };
  const context = await browser.newContext({ viewport: VIEWPORT });
  const hits: TargetEvent[] = [];
  try {
    const page = await context.newPage();
    await auditFixtureActions(page, hits);
    await preparePage(page, url.href, recorded.spec);
    await page.evaluate(({ x, y }) => window.scrollTo(x, y), recorded.scroll);
    const started = performance.now();
    let result: StepExecutionResult = {};
    let error: string | undefined;
    try {
      result = await executeElementAction(page, step, {
        allowedFamily: family,
        healingEnabled: mode !== 'original',
        ...(mode === 'consistency' ? { consistencyMinScore: MINIMUM } : {}),
      });
    } catch (failure) {
      if (failure instanceof HealingError) result = failure.telemetry;
      else if (failure instanceof Error && 'telemetry' in failure)
        result = failure.telemetry as StepExecutionResult;
      if (failure instanceof Error && 'targetConsistency' in failure) {
        result.targetConsistency = failure.targetConsistency as NonNullable<
          StepExecutionResult['targetConsistency']
        >;
      }
      error = errorText(failure);
    }
    const durationMs = performance.now() - started;
    await page.evaluate(() => document.readyState);
    const actual = forAction(hits, step.type);
    const grade = actual.some((hit) => hit.resolvedTruthId !== source.expectedTruthId)
      ? 'wrong'
      : !error && actual.some((hit) => hit.resolvedTruthId === source.expectedTruthId)
        ? 'correct'
        : 'refused_or_error';
    return {
      caseId: `${source.stepId}|${source.family}|${source.condition}|${seed}`,
      mode,
      originalGrade: source.classification,
      historicalResolvedTruthId: source.resolvedTruthId,
      fixture: source.fixture,
      variant: source.variant,
      condition: source.condition,
      seed,
      expectedTruthId: source.expectedTruthId,
      action: step.type,
      family,
      actual,
      grade,
      durationMs,
      originalLocator: step.primaryLocator,
      error,
      ...result,
    };
  } finally {
    await context.close();
  }
}

export async function evaluateConsistency(browser: Browser, directory: string) {
  const published = JSON.parse(
    await readFile(`${ROOT}/baseline-raw.json`, 'utf8')
  ) as Array<Observation & { resolvedLocator?: Locator }>;
  const definitions = JSON.parse(
    await readFile(`${ROOT}/canonical-workflows.json`, 'utf8')
  ) as BenchmarkWorkflow[];
  const allWrong = published.filter((row) => row.classification === 'false_positive');
  const selected = [];
  // One recorded repetition per distinct historical incorrect action/family/condition.
  const caseKey = (row: Observation) => `${row.stepId}|${row.family}|${row.condition}`;
  selected.push(...groupRows(allWrong, caseKey).map((group) => group[0]!));
  const controls = published.filter(
    (row) => row.classification === 'true_positive' && row.repetition === 1
  );
  // Six previously correct cases in each high-risk family/condition cell.
  for (const [family, condition] of [
    ['coordinate', 'layout'],
    ['coordinate', 'structural'],
    ['structural', 'structural'],
  ] as Array<[LocatorFamily, Condition]>) {
    const cell = controls.filter(
      (row) =>
        row.family === family &&
        row.condition === condition &&
        row.variant === 'labeled'
    );
    const fixtureGroups = groupRows(cell, (row) => row.fixture);
    selected.push(...fixtureGroups.map((group) => group[0]!).slice(0, 6));
  }
  // Known-correct clean actions check false refusals on an unchanged page.
  selected.push(
    ...groupRows(
      controls.filter(
        (r) =>
          r.condition === 'none' && r.family === 'intent' && r.variant === 'labeled'
      ),
      (r) => r.fixture
    ).map((r) => r[0]!)
  );
  await saveCsv(
    directory,
    'historical-wrong-actions.csv',
    allWrong.map((row) => ({
      ...row,
      resolvedLocator: JSON.stringify(row.resolvedLocator),
    }))
  );
  const counts = groupRows(
    allWrong,
    (row) => `${row.family}|${row.condition}|${row.fixture}`
  ).map((group) => ({
    family: group[0]!.family,
    condition: group[0]!.condition,
    fixture: group[0]!.fixture,
    count: group.length,
  }));
  await saveCsv(directory, 'historical-wrong-breakdown.csv', counts);

  const server = await startMutationServer();
  const rows: Awaited<ReturnType<typeof measure>>[] = [];
  try {
    for (const entry of selected) {
      const definition = definitions.find((item) => item.id === entry.workflow)!;
      for (const mode of MODES)
        rows.push(await measure(browser, server.url, entry, definition, mode));
    }
  } finally {
    await server.stop();
  }
  const summary = groupRows(rows, (row) => `${row.mode}|${row.originalGrade}`).map(
    (group) => ({
      mode: group[0]!.mode,
      historicGroup: group[0]!.originalGrade,
      n: group.length,
      correct: group.filter((row) => row.grade === 'correct').length,
      wrong: group.filter((row) => row.grade === 'wrong').length,
      refusedOrError: group.filter((row) => row.grade === 'refused_or_error').length,
      rejected: group.filter((row) => row.targetConsistency?.rejected).length,
      meanMs: group.reduce((sum, row) => sum + row.durationMs, 0) / group.length,
    })
  );
  await Promise.all([
    saveRows(directory, rows),
    saveCsv(directory, 'summary.csv', summary),
    writeJson(directory, 'summary.json', summary),
    writeJson(directory, 'configuration.json', {
      minimum: MINIMUM,
      viewport: VIEWPORT,
      modes: MODES,
      repetitions: 1,
      seeds: [...new Set(rows.map((row) => row.seed))],
      excluded: [],
      selected: selected.map((row) => ({
        step: row.stepId,
        original: row.classification,
        family: row.family,
        condition: row.condition,
        repetition: row.repetition,
      })),
      methodology:
        'Enriched diagnostic sample. Lock a candidate by element handle, score its snapshot with default weights and route a score below 0.65 to the existing healer. Checked coordinates act on the held hit element. Grade actual action events.',
    }),
  ]);
  console.log(
    `Measured ${rows.length} consistency trials on ${selected.length} cases. Recounted ${allWrong.length} historical wrong actions.`
  );
}
