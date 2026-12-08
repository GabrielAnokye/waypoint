import { join } from 'node:path';
import type { Browser, BrowserContext, Page } from 'playwright';
import {
  captureAction,
  errorText,
  forStrategy,
  groupRows,
  makeScreenshotsDirectory,
  replaySequence,
  saveCsv,
  saveRows,
  sequence,
  STRATEGIES,
  writeJson,
  type Operation,
  type Strategy,
} from './common.js';
import {
  prepareTodoMutation,
  restrictLocal,
  startTodoSnapshot,
  TODO_CONDITIONS,
  TODO_FLOW,
  TODO_LIVE_URL,
  TODO_REVISION,
  todoState,
} from './todomvc.js';

type TodoFlow = keyof typeof TODO_FLOW;
interface Action {
  target: string;
  operation: Operation;
  expected: string;
}
interface Scenario {
  id: string;
  site: string;
  url: string;
  actions: Action[];
  destination?: string;
  todo?: TodoFlow;
}

function navigation(
  id: string,
  site: string,
  url: string,
  target: string,
  destination: string
): Scenario {
  return {
    id,
    site,
    url,
    destination,
    actions: [{ target, operation: { type: 'click' }, expected: destination }],
  };
}

function todoScenario(flow: TodoFlow, url: string): Scenario {
  const expected =
    flow === 'add'
      ? ['todo-entry', 'todo-entry']
      : [
          'todo-entry',
          'todo-entry',
          'todo-entry',
          'todo-entry',
          'todo:Review notes',
          '#/completed',
        ];
  return {
    id: `todo-${flow}`,
    site: 'TodoMVC',
    url,
    todo: flow,
    actions: TODO_FLOW[flow].map((action, index) => ({
      ...action,
      expected: expected[index]!,
    })),
  };
}

const wiki = 'https://en.wikipedia.org/wiki/Headless_browser';
const mdn = 'https://developer.mozilla.org/en-US/docs/Web/API/Document';
const github = 'https://github.com/microsoft/playwright';
const library = 'https://openlibrary.org/';
export const LIVE_SCENARIOS = [
  navigation(
    'wiki-section',
    'Wikipedia',
    wiki,
    '#vector-toc a[href="#Test_automation"]',
    '/wiki/Headless_browser#Test_automation'
  ),
  navigation(
    'wiki-article',
    'Wikipedia',
    wiki,
    'p a[href$="/wiki/Web_browser"]',
    '/wiki/Web_browser'
  ),
  navigation(
    'mdn-compatibility',
    'MDN',
    mdn,
    'main a[href="#browser_compatibility"]',
    '/en-US/docs/Web/API/Document#browser_compatibility'
  ),
  navigation(
    'mdn-inheritance',
    'MDN',
    mdn,
    'main a[href="/en-US/docs/Web/API/EventTarget"]',
    '/en-US/docs/Web/API/EventTarget'
  ),
  navigation(
    'github-issues',
    'GitHub',
    github,
    'a[href="/microsoft/playwright/issues"]',
    '/microsoft/playwright/issues'
  ),
  navigation(
    'github-pull-requests',
    'GitHub',
    github,
    'a[href="/microsoft/playwright/pulls"]',
    '/microsoft/playwright/pulls'
  ),
  navigation(
    'library-goals',
    'Open Library',
    library,
    'a[href="/help/faq/yearly-reading-goals"]',
    '/help/faq/yearly-reading-goals'
  ),
  navigation(
    'library-subjects',
    'Open Library',
    library,
    'a[href="/subjects"]',
    '/subjects'
  ),
  todoScenario('add', TODO_LIVE_URL),
  todoScenario('filter', TODO_LIVE_URL),
];

interface ObservedEvent {
  target: string;
  interaction: 'click' | 'type' | 'press';
  trusted: boolean;
}
const relativeUrl = (url: URL) => url.pathname + url.search + url.hash;

async function readOnlyAccess(
  context: BrowserContext,
  scenario: Scenario
): Promise<void> {
  const entry = new URL(scenario.url);
  const paths = new Set([
    entry.pathname,
    new URL(scenario.destination ?? scenario.url, entry).pathname,
  ]);
  await context.route('**/*', (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (!['GET', 'HEAD'].includes(request.method())) return route.abort();
    if (
      /google-analytics|googletagmanager|doubleclick|analytics\.github/.test(
        url.hostname
      )
    )
      return route.abort();
    if (
      request.resourceType() === 'document' &&
      (url.origin !== entry.origin || !paths.has(url.pathname))
    )
      return route.abort();
    return route.continue();
  });
}

async function observeActions(page: Page, events: ObservedEvent[], todo: boolean) {
  await page.exposeBinding(
    'waypointObserveResearchEvent',
    (source, hit: ObservedEvent) => {
      if (source.frame === page.mainFrame()) events.push(hit);
    }
  );
  await page.addInitScript((todo) => {
    const report = (event: Event, interaction: ObservedEvent['interaction']) => {
      if (!(event.target instanceof Element)) return;
      if (interaction === 'press' && (event as KeyboardEvent).key !== 'Enter') return;
      const el = event.target;
      const link = el.closest<HTMLAnchorElement>('a[href]');
      const row = el.closest('.todo-list li');
      const rawHref = link?.getAttribute('href');
      const href = rawHref ? new URL(rawHref, location.href) : undefined;
      const target =
        todo && el.matches('header input')
          ? 'todo-entry'
          : todo && row && el.matches('input[type=checkbox]')
            ? 'todo:' + row.querySelector('label')?.textContent?.trim()
            : href
              ? todo
                ? href.hash
                : href.origin === location.origin
                  ? href.pathname + href.search + href.hash
                  : href.href
              : el.tagName.toLowerCase();
      void (
        window as unknown as {
          waypointObserveResearchEvent: (hit: ObservedEvent) => Promise<void>;
        }
      ).waypointObserveResearchEvent({ target, interaction, trusted: event.isTrusted });
    };
    document.addEventListener('click', (event) => report(event, 'click'), true);
    document.addEventListener(
      'input',
      (event) => {
        if (
          event.target instanceof Element &&
          event.target.matches('input:not([type=checkbox])')
        )
          report(event, 'type');
      },
      true
    );
    document.addEventListener('keydown', (event) => report(event, 'press'), true);
  }, todo);
}

async function finalState(page: Page, scenario: Scenario) {
  if (scenario.todo) {
    await page
      .waitForFunction(
        () => document.querySelectorAll('.todo-list li').length === 1,
        undefined,
        { timeout: 1100 }
      )
      .catch(() => {});
    return { ...(await todoState(page, scenario.todo)), url: page.url() };
  }
  await page
    .waitForURL(
      (url) =>
        url.origin === new URL(scenario.url).origin &&
        relativeUrl(url) === scenario.destination,
      { waitUntil: 'domcontentloaded', timeout: 5500 }
    )
    .catch(() => {});
  const url = new URL(page.url());
  return {
    url: url.href,
    title: await page.title(),
    matched:
      url.origin === new URL(scenario.url).origin &&
      relativeUrl(url) === scenario.destination,
  };
}

async function captureScenario(browser: Browser, scenario: Scenario, local: boolean) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: 'block',
  });
  try {
    if (local) await restrictLocal(context, new URL(scenario.url).origin);
    else await readOnlyAccess(context, scenario);
    const page = await context.newPage();
    const response = await page.goto(scenario.url, {
      waitUntil: 'domcontentloaded',
      timeout: 15_000,
    });
    if (!response?.ok())
      throw new Error(`capture navigation HTTP ${response?.status()}`);
    const recording = [];
    for (const [index, action] of scenario.actions.entries()) {
      // The spec identifies the intended control at capture time. This oracle
      // selector is never used by the resolver or healer during replay.
      // Same-destination duplicate links are equivalent for this experiment.
      const target = page.locator(action.target).filter({ visible: true }).first();
      const captured = await captureAction(
        page,
        target,
        `action-${index + 1}`,
        action.operation
      );
      recording.push(captured);
      if (!scenario.todo) continue;
      if (action.operation.type === 'type') await target.fill(action.operation.value);
      else if (action.operation.type === 'press')
        await target.press(action.operation.key);
      else await target.click();
    }
    if (scenario.todo && !(await finalState(page, scenario)).matched)
      throw new Error(
        'The reference TodoMVC sequence did not reach its expected state'
      );
    return recording;
  } finally {
    await context.close();
  }
}

async function trial(
  browser: Browser,
  scenario: Scenario,
  recording: Awaited<ReturnType<typeof captureScenario>>,
  strategy: Strategy,
  condition: (typeof TODO_CONDITIONS)[number],
  healing: boolean,
  repetition: number,
  screenshots: string,
  local: boolean
) {
  const hits: ObservedEvent[] = [];
  const httpErrors: Array<{ url: string; status: number }> = [];
  const networkErrors: Array<{ url: string; reason: string }> = [];
  let actionStart = 0;
  const stepHits: ObservedEvent[][] = [];
  const run = await replaySequence(
    browser,
    sequence(
      scenario.id,
      scenario.url,
      recording.map((step) => forStrategy(step, strategy))
    ),
    {
      strategy,
      healing,
      prepare: async (page) => {
        page.on('response', (response) => {
          if (
            response.request().resourceType() === 'document' &&
            response.frame() === page.mainFrame() &&
            response.status() >= 400
          )
            httpErrors.push({ url: response.url(), status: response.status() });
        });
        page.on('requestfailed', (request) => {
          if (
            request.resourceType() === 'document' &&
            request.frame() === page.mainFrame()
          )
            networkErrors.push({
              url: request.url(),
              reason: request.failure()?.errorText ?? 'unknown',
            });
        });
        if (local) {
          await restrictLocal(page.context(), new URL(scenario.url).origin);
          await prepareTodoMutation(page, condition);
        } else await readOnlyAccess(page.context(), scenario);
        await observeActions(page, hits, Boolean(scenario.todo));
      },
      afterStep: async (page, step) => {
        if (step.type === 'goto' && scenario.todo)
          await page
            .locator('header input[type=text]')
            .waitFor({ state: 'visible', timeout: 2300 });
        if (step.type === 'goto') return;
        // Round trip flushes the pre-navigation listener's binding events.
        await page.evaluate(() => document.readyState);
        stepHits.push(hits.slice(actionStart));
        actionStart = hits.length;
      },
      observe: async (page) => {
        const observed = await finalState(page, scenario);
        if (
          strategy === 'ranked' &&
          repetition === 1 &&
          (!local || scenario.todo === 'filter')
        )
          await page
            .screenshot({
              path: join(
                screenshots,
                `${scenario.id}-${condition}-${healing ? 'on' : 'off'}.png`
              ),
              timeout: 5000,
            })
            .catch(() => {});
        return observed;
      },
    }
  );
  const finished = run.events.find((event) => event.kind === 'run.finished');
  const actions = scenario.actions.map(({ expected, operation }, index) => {
    const stepId = `action-${index + 1}`;
    const outcome = run.events.find(
      (e) =>
        (e.kind === 'step.succeeded' || e.kind === 'step.failed') && e.stepId === stepId
    );
    const actual = (
      stepHits[index] ??
      (outcome?.kind === 'step.failed' ? hits.slice(actionStart) : [])
    ).filter((hit) => hit.interaction === operation.type);
    const wrong = actual.some((hit) => hit.trusted && hit.target !== expected);
    const correct =
      !wrong && actual.some((hit) => hit.trusted && hit.target === expected);
    return {
      stepId,
      operation,
      expected,
      actual,
      originalLocators:
        strategy === 'ranked'
          ? recording[index]!.step
          : recording[index]!.families[strategy],
      grade: wrong
        ? 'wrong_target'
        : correct
          ? 'correct_target'
          : outcome
            ? 'no_action'
            : 'not_reached',
      result: outcome,
    };
  });
  const invalid =
    httpErrors.length > 0 ||
    (networkErrors.length > 0 &&
      !actions.some((action) => action.grade === 'wrong_target'));
  const wrongActions = actions.filter(
    (action) => action.grade === 'wrong_target'
  ).length;
  const correctActions = actions.filter(
    (action) => action.grade === 'correct_target'
  ).length;
  const completed =
    !invalid &&
    finished?.status === 'succeeded' &&
    correctActions === actions.length &&
    Boolean(run.observation?.matched);
  return {
    site: scenario.site,
    workflow: scenario.id,
    url: scenario.url,
    condition,
    strategy,
    healing,
    repetition,
    correctActions,
    wrongActions,
    completed,
    invalid,
    httpErrors,
    networkErrors,
    actions,
    ...run,
  };
}

export async function evaluateExternal(
  browser: Browser,
  directory: string,
  local: boolean
) {
  const screenshots = await makeScreenshotsDirectory(directory);
  const snapshot = local
    ? await startTodoSnapshot(join(directory, 'upstream'))
    : undefined;
  try {
    const scenarios = snapshot
      ? [todoScenario('add', snapshot.url), todoScenario('filter', snapshot.url)]
      : LIVE_SCENARIOS;
    const conditions = local ? TODO_CONDITIONS : (['none'] as const);
    // Small, serial live sample. Replay on public pages uses read-only actions
    // and no repeated search/API requests. Richer replication is local.
    const repetitions = local ? 2 : 1;
    const rows: Awaited<ReturnType<typeof trial>>[] = [];
    const recordings = [];
    const excluded: Array<{ workflow: string; reason: string }> = [];
    for (const scenario of scenarios) {
      let recording: Awaited<ReturnType<typeof captureScenario>>;
      try {
        recording = await captureScenario(browser, scenario, local);
      } catch (error) {
        if (local) throw error;
        excluded.push({ workflow: scenario.id, reason: errorText(error) });
        console.log(`Excluded live capture ${scenario.id}: ${errorText(error)}`);
        continue;
      }
      recordings.push({ scenario, recording });
      for (const condition of conditions) {
        for (const strategy of STRATEGIES) {
          for (let repetition = 1; repetition <= repetitions; repetition++) {
            for (const healing of local ? [false, true] : [false]) {
              if (!local) await new Promise((resolve) => setTimeout(resolve, 1400));
              const row = await trial(
                browser,
                scenario,
                recording,
                strategy,
                condition,
                healing,
                repetition,
                screenshots,
                local
              );
              rows.push(row);
            }
          }
        }
      }
      console.log(
        `Measured ${scenario.site} ${scenario.id} (${rows.length} cumulative trials)`
      );
    }
    const groups = groupRows(
      rows,
      (row) => `${row.site}|${row.condition}|${row.strategy}|${row.healing}`
    );
    const summary = groups.map((group) => {
      const { site, condition, strategy, healing } = group[0]!;
      const graded = group.filter((row) => !row.invalid);
      return {
        site,
        condition,
        strategy,
        healing,
        n: group.length,
        invalid: group.length - graded.length,
        completed: graded.filter((row) => row.completed).length,
        correctActions: graded.reduce((sum, row) => sum + row.correctActions, 0),
        wrongActions: graded.reduce((sum, row) => sum + row.wrongActions, 0),
        noAction: graded
          .flatMap((row) => row.actions)
          .filter((action) => action.grade === 'no_action').length,
        healingAttempts: graded
          .flatMap((row) => row.events)
          .filter(
            (event) =>
              (event.kind === 'step.succeeded' || event.kind === 'step.failed') &&
              event.healingAttempted
          ).length,
      };
    });
    await Promise.all([
      saveRows(directory, rows),
      saveCsv(directory, 'summary.csv', summary),
      writeJson(directory, 'recordings.json', recordings),
      writeJson(directory, 'configuration.json', {
        mode: local ? 'locally hosted pinned TodoMVC' : 'live unchanged',
        repetitions,
        seeds: [],
        conditions,
        strategies: STRATEGIES,
        scenarios,
        excluded,
        ...(snapshot
          ? { sourceRevision: TODO_REVISION, upstream: snapshot.manifest }
          : {}),
      }),
      writeJson(directory, 'summary.json', summary),
    ]);
  } finally {
    await snapshot?.stop();
  }
}
