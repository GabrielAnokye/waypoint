import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  chromium,
  expect,
  test,
  type APIRequestContext,
  type BrowserContext,
  type Page,
  type TestInfo,
} from '@playwright/test';
import type { RunGraph, Workflow } from '@waypoint/shared-types';
import { startMutationServer } from '../../apps/runner/src/core/mutation/server.js';
import { openNativePanel } from './native-panel.js';

async function panelFixture(info: TestInfo, url: string) {
  const profile = await mkdtemp(join(tmpdir(), 'waypoint-demo-profile-'));
  const extension = resolve(process.env.WAYPOINT_TEST_RUNTIME!, 'extension');
  let context: BrowserContext | undefined;
  try {
    context = await chromium.launchPersistentContext(profile, {
      channel: 'chromium',
      headless: info.project.use.headless !== false,
      viewport: { width: 1280, height: 900 },
      recordVideo: { dir: info.outputPath('video') },
      args: [
        `--disable-extensions-except=${extension}`,
        `--load-extension=${extension}`,
        '--remote-debugging-port=9223',
      ],
    });
    const worker =
      context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
    const control = await context.newPage();
    await control.goto(
      `chrome-extension://${new URL(worker.url()).host}/sidepanel.html`
    );
    const page = await context.newPage();
    await page.goto(url);
    await page.bringToFront();
    const active = context;
    return {
      context: active,
      control,
      page,
      async close() {
        const video = page.video();
        await active.close();
        if (video)
          await info.attach('visible-page-video', {
            path: await video.path(),
            contentType: 'video/webm',
          });
        await rm(profile, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await context?.close();
    await rm(profile, { recursive: true, force: true });
    throw error;
  }
}

async function readRun(
  request: APIRequestContext,
  workflowId: string,
  ...previousRuns: string[]
) {
  let graph: RunGraph;
  await expect
    .poll(
      async () => {
        const { runs } = await (
          await request.get(`/runs?workflowId=${workflowId}`)
        ).json();
        const recent = runs.find(
          (item: { id: string }) => !previousRuns.includes(item.id)
        );
        if (!recent) return 'pending';
        graph = await (await request.get(`/runs/${recent.id}`)).json();
        return 'finished';
      },
      { timeout: 17_000 }
    )
    .toBe('finished');
  return graph!;
}

async function runArtifact(info: TestInfo, name: string, graph: unknown) {
  await info.attach(name + '.json', {
    body: JSON.stringify(graph, null, 2),
    contentType: 'application/json',
  });
}

async function pageArtifact(info: TestInfo, name: string, page: Page) {
  await info.attach(name, { body: await page.screenshot(), contentType: 'image/png' });
}

async function recordHits(page: Page) {
  await page.evaluate(() => {
    const windowWithHits = window as unknown as { waypointHits: unknown[] };
    windowWithHits.waypointHits = [];
    document.addEventListener('click', (event) => {
      const element = (event.target as Element).closest(
        'button,[role=button],[onclick]'
      );
      const truth = element?.getAttribute('data-truth-id');
      if (truth) windowWithHits.waypointHits.push({ truth, trusted: event.isTrusted });
    });
  });
}
const hits = (page: Page) =>
  page.evaluate(() => (window as unknown as { waypointHits: unknown[] }).waypointHits);
const statusOption = (text: string) =>
  `Array.from(document.querySelectorAll('section[aria-label="Replay options"] label')).find(el => el.textContent.trim() === ${JSON.stringify(text)})?.querySelector('input')`;
const runLink = (scope: string, run: RunGraph['run']) =>
  `Array.from((${scope})?.querySelectorAll('p.wp-message') ?? []).find(el => el.textContent.trim() === ${JSON.stringify(run.status)} + ' - ' + new Date(${JSON.stringify(run.startedAt)}).toLocaleString())`;

test('native panel records, saves a manual rebind revision, and clicks the new target', async ({
  request,
}, info) => {
  test.skip(
    info.project.use.headless !== false,
    'Native panel evidence requires a visible browser.'
  );
  const fixtures = await startMutationServer();
  let setup: Awaited<ReturnType<typeof panelFixture>> | undefined;
  try {
    setup = await panelFixture(info, fixtures.url + '/ambiguous.html');
    const { context, control, page } = setup;
    const panel = await openNativePanel(context, control);
    try {
      await panel.click(panel.button('New recording'));
      let recordingId = '';
      await expect
        .poll(async () => {
          const session = await control.evaluate(async () => {
            const response = await chrome.runtime.sendMessage({
              type: 'waypoint.recording.status',
            });
            return response.payload;
          });
          recordingId = session?.recordingId ?? '';
          return session?.active === true && recordingId.length > 0;
        })
        .toBe(true);
      await expect
        .poll(() =>
          control.evaluate(async () => {
            const [tab] = await chrome.tabs.query({
              active: true,
              currentWindow: true,
            });
            const [result] = await chrome.scripting.executeScript({
              target: { tabId: tab!.id! },
              func: () =>
                Boolean(
                  (window as unknown as { __waypointRecorder__?: unknown })
                    .__waypointRecorder__
                ),
            });
            return result?.result;
          })
        )
        .toBe(true);
      await page
        .locator('.card')
        .filter({ hasText: 'Item Alpha' })
        .getByRole('button', { name: 'Delete' })
        .click();
      await info.attach('demo-a-recording-panel', {
        body: await panel.screenshot(),
        contentType: 'image/png',
      });
      await panel.click(panel.button('Stop recording'));
      let workflow: Workflow;
      await expect
        .poll(async () => {
          const definition = await request.get(`/workflows/${recordingId}/definition`);
          if (!definition.ok()) return false;
          workflow = (await definition.json()).workflow;
          return true;
        })
        .toBe(true);
      const before = workflow!;
      const alpha = before.steps.find((step) => step.type === 'click')!;
      expect(alpha).toMatchObject({ dataTruthId: 'delete-alpha' });
      await recordHits(page);
      await panel.click(panel.button('Run in open browser', panel.card(before.name)));
      const initial = await readRun(request, before.workflowId);
      expect(initial.run.status).toBe('succeeded');
      expect(await hits(page)).toEqual([{ truth: 'delete-alpha', trusted: true }]);
      await runArtifact(info, 'demo-a-recording-replay', {
        workflow: before,
        run: initial,
        hits: await hits(page),
      });
      await pageArtifact(info, 'demo-a-replayed-alpha', page);

      await panel.click(panel.button('Edit', panel.card(before.name)));
      await panel.click(
        `Array.from(document.querySelectorAll('div.wp-card > div')).find(el => el.textContent.includes('Click '))`
      );
      await panel.click(panel.button('Rebind element'));
      await expect(
        page.getByRole('status').filter({ hasText: 'Click the replacement' })
      ).toBeVisible();
      await pageArtifact(info, 'demo-g-pick-banner', page);
      await page.keyboard.press('Escape');
      await expect
        .poll(() =>
          panel.evaluate(
            `document.body.innerText.includes('Element selection canceled')`
          )
        )
        .toBe(true);
      await panel.click(panel.button('Rebind element'));
      await expect(
        page.getByRole('status').filter({ hasText: 'Click the replacement' })
      ).toBeVisible();
      await page
        .locator('.card')
        .filter({ hasText: 'Item Beta' })
        .getByRole('button', { name: 'Delete' })
        .click();
      expect(await hits(page)).toEqual([{ truth: 'delete-alpha', trusted: true }]);
      await expect
        .poll(() =>
          panel.evaluate(
            `document.body.innerText.includes('Save to create a new revision')`
          )
        )
        .toBe(true);
      await panel.click(panel.button('Save *'));
      let revised: Workflow;
      await expect
        .poll(async () => {
          revised = (
            await (
              await request.get(`/workflows/${before.workflowId}/definition`)
            ).json()
          ).workflow;
          return revised!.workflowVersion;
        })
        .toBe(before.workflowVersion + 1);
      const beta = revised!.steps.find((step) => step.id === alpha.id)!;
      expect(beta).toMatchObject({
        dataTruthId: 'delete-beta',
        snapshot: { expectedTruthId: 'delete-beta' },
      });
      const changed = revised!.steps.filter(
        (step, index) => JSON.stringify(step) !== JSON.stringify(before.steps[index])
      );
      expect(changed.map((step) => step.type)).toEqual(['waitFor', 'click']);
      const versions = await (
        await request.get(`/workflows/${before.workflowId}/versions`)
      ).json();
      expect(versions.versions).toHaveLength(2);
      await info.attach('demo-g-saved-revision', {
        body: await panel.screenshot(),
        contentType: 'image/png',
      });
      await panel.click(panel.button('Workflows'));
      await page.bringToFront();
      await panel.click(panel.button('Run in open browser', panel.card(before.name)));
      const after = await readRun(request, before.workflowId, initial.run.id).catch(
        async (error) => {
          console.log(await panel.evaluate('document.body.innerText.slice(0,3500)'));
          throw error;
        }
      );
      expect(after.run.status).toBe('succeeded');
      expect(after.steps.find((step) => step.stepType === 'click')).toMatchObject({
        expectedTruthId: 'delete-beta',
        resolvedTruthId: 'delete-beta',
        truthClassification: 'true_positive',
      });
      expect(await hits(page)).toEqual([
        { truth: 'delete-alpha', trusted: true },
        { truth: 'delete-beta', trusted: true },
      ]);
      await expect(page.locator('#status')).toHaveText('Deleted Beta');
      await runArtifact(info, 'demo-g-rebind-replay', {
        before,
        revised,
        versions,
        run: after,
        hits: await hits(page),
      });
      await pageArtifact(info, 'demo-g-replayed-beta', page);
    } finally {
      await panel.detach();
    }
  } finally {
    await setup?.close();
    await fixtures.stop();
  }
});

test('native panel shows mutation failure, autonomous form recovery, and ambiguous refusal', async ({
  request,
}, info) => {
  test.skip(
    info.project.use.headless !== false,
    'Native panel evidence requires a visible browser.'
  );
  const fixtures = await startMutationServer();
  let setup: Awaited<ReturnType<typeof panelFixture>> | undefined;
  try {
    const url = fixtures.url + '/forms.html';
    const mutatedUrl = url + '?mutation=attribute&seed=final-demo';
    setup = await panelFixture(info, url);
    const { context, control, page } = setup;
    const canonical = JSON.parse(
      await readFile('docs/benchmark-results/canonical-workflows.json', 'utf8')
    );
    async function seed(
      name: string,
      start: string,
      file: string,
      actions: string[],
      family: 'testContract' | 'intent'
    ) {
      const base = canonical.find(
        (item: { page: string; variant: string }) =>
          item.page === file && item.variant === 'labeled'
      );
      const response = await request.post('/recordings', {
        data: {
          recordingId: 'rec_' + randomUUID(),
          name,
          startedAt: new Date().toISOString(),
          events: [
            { eventId: 'navigate', type: 'navigate', atMs: 0, tabId: 't1', url: start },
            ...actions.map((truth, index) => {
              const match = base.steps.find(
                (item: { spec: { truth: string } }) => item.spec.truth === truth
              );
              const target = {
                primaryLocator: match.families[family],
                fallbackLocators: [],
                snapshot: match.snapshot,
                dataTruthId: truth,
              };
              return match.step.type === 'type'
                ? {
                    eventId: `input-${index}`,
                    type: 'input',
                    atMs: 400 * (index + 1),
                    tabId: 't1',
                    target,
                    value: match.step.value,
                  }
                : {
                    eventId: `click-${index}`,
                    type: 'click',
                    atMs: 400 * (index + 1),
                    tabId: 't1',
                    target,
                    button: 'left',
                  };
            }),
          ],
        },
      });
      expect(response.ok()).toBe(true);
      return (await response.json()).workflowId as string;
    }
    const name = 'Final demo · Complete login form';
    const workflowId = await seed(
      name,
      url,
      'forms.html',
      ['login-email', 'login-password', 'login-submit'],
      'testContract'
    );
    const manualName = 'Final demo · Uncertain Delete';
    const ambiguous = fixtures.url + '/ambiguous.html';
    const manualId = await seed(
      manualName,
      ambiguous,
      'ambiguous.html',
      ['delete-beta'],
      'intent'
    );
    const panel = await openNativePanel(context, control);
    try {
      await recordHits(page);
      await panel.click(panel.button('Run in open browser', panel.card(name)));
      const clean = await readRun(request, workflowId);
      expect(clean.run.status).toBe('succeeded');
      await expect(page.locator('[data-truth-id="login-result"]')).toHaveText(
        'Logged in as research@example.com'
      );
      expect(await hits(page)).toEqual([{ truth: 'login-submit', trusted: true }]);
      await runArtifact(info, 'demo-b-clean-control', {
        run: clean,
        hits: await hits(page),
      });
      await pageArtifact(info, 'demo-b-unchanged-form', page);

      await page.goto(mutatedUrl);
      await panel.click(statusOption('Use selected page for the starting URL'));
      await recordHits(page);
      await panel.click(panel.button('Run in open browser', panel.card(name)));
      const off = await readRun(request, workflowId, clean.run.id);
      expect(off.run.status).toBe('failed');
      expect(off.run.errorCode).toBe('locator_not_found');
      expect(await hits(page)).toEqual([]);
      await runArtifact(info, 'demo-b-failure', { run: off, hits: await hits(page) });
      await panel.click(runLink(panel.card(name), off.run));
      await expect
        .poll(() =>
          panel.evaluate(
            `document.querySelector('.wp-status')?.textContent.trim() === 'failed'`
          )
        )
        .toBe(true)
        .catch(async (error) => {
          console.log(await panel.evaluate('document.body.innerText.slice(0,4000)'));
          throw error;
        });
      await info.attach('demo-b-locator-failure', {
        body: await panel.screenshot(),
        contentType: 'image/png',
      });
      await panel.click(panel.button('Workflows'));
      // Going back to Workflows remounts replay options, which are off by default.
      await panel.click(statusOption('Use selected page for the starting URL'));
      await panel.click(statusOption('Enable self-healing'));
      await panel.click(panel.button('Run in open browser', panel.card(name)));
      const healed = await readRun(request, workflowId, clean.run.id, off.run.id);
      expect(healed.run.status).toBe('succeeded');
      expect(
        healed.steps
          .filter((step) => ['type', 'click'].includes(step.stepType))
          .every(
            (step) =>
              step.truthClassification === 'true_positive' &&
              step.healingOutcome === 'autonomous_repair'
          )
      ).toBe(true);
      await expect(page.locator('[data-truth-id="login-result"]')).toHaveText(
        'Logged in as research@example.com'
      );
      expect(await hits(page)).toEqual([{ truth: 'login-submit', trusted: true }]);
      await runArtifact(info, 'demo-c-and-f-recovery', {
        run: healed,
        hits: await hits(page),
        final: await page.locator('[data-truth-id="login-result"]').textContent(),
      });
      await pageArtifact(info, 'demo-f-completed-form', page);
      await panel.click(runLink(panel.card(name), healed.run));
      await expect
        .poll(() =>
          panel.evaluate(
            `document.querySelector('.wp-status')?.textContent.trim() === 'succeeded' && document.body.innerText.includes(${JSON.stringify(healed.run.id.slice(0, 20))}.toUpperCase())`
          )
        )
        .toBe(true);
      await panel.click(
        `Array.from(document.querySelectorAll('span')).find(el => /^\\d+\\. click$/.test(el.textContent.trim()))`
      );
      await expect
        .poll(() =>
          panel.evaluate(
            `document.body.innerText.includes('Automatic repair selected')`
          )
        )
        .toBe(true);
      await panel.evaluate(
        `Array.from(document.querySelectorAll('p')).find(el => el.textContent.includes('Best score'))?.scrollIntoView({block:'center'})`
      );
      await info.attach('demo-c-healed-run', {
        body: await panel.screenshot(),
        contentType: 'image/png',
      });
      await panel.click(panel.button('Workflows'));
      await page.goto(ambiguous + '?mutation=structural&seed=final-demo');
      await recordHits(page);
      await panel.click(statusOption('Use selected page for the starting URL'));
      await panel.click(statusOption('Enable self-healing'));
      await panel.click(panel.button('Run in open browser', panel.card(manualName)));
      const refusal = await readRun(request, manualId);
      expect(refusal.run.errorCode).toBe('needs_manual_intervention');
      expect(await hits(page)).toEqual([]);
      const failedStep = refusal.steps.find(
        (step) => step.healingOutcome === 'needs_manual_intervention'
      );
      expect(failedStep!.ambiguityMargin).toBeLessThan(0.15);
      await runArtifact(info, 'demo-d-safe-refusal', {
        run: refusal,
        hits: await hits(page),
      });
      await pageArtifact(info, 'demo-d-unchanged-status', page);
      await panel.click(runLink(panel.card(manualName), refusal.run));
      await panel.click(
        `Array.from(document.querySelectorAll('span')).find(el => /^\\d+\\. waitFor$/.test(el.textContent.trim()))`
      );
      await expect
        .poll(() => panel.evaluate(`document.body.innerText.includes('Best score')`))
        .toBe(true);
      await panel.evaluate(
        `Array.from(document.querySelectorAll('p')).find(el => el.textContent.includes('Best score'))?.scrollIntoView({block:'center'})`
      );
      await info.attach('demo-d-manual-review', {
        body: await panel.screenshot(),
        contentType: 'image/png',
      });
    } finally {
      await panel.detach();
    }
  } finally {
    await setup?.close();
    await fixtures.stop();
  }
});

test('native panel replays a sequence against the pinned TodoMVC application', async ({
  request,
}, info) => {
  test.skip(
    info.project.use.headless !== false,
    'Native panel evidence requires a visible browser.'
  );
  const { startTodoSnapshot, TODO_FLOW, todoState } =
    await import('../../apps/runner/src/core/research/todomvc.js');
  const { captureAction, sequence } =
    await import('../../apps/runner/src/core/research/common.js');
  const assets = await mkdtemp(join(tmpdir(), 'waypoint-upstream-todo-'));
  const snapshot = await startTodoSnapshot(join(assets, 'app'));
  let setup: Awaited<ReturnType<typeof panelFixture>> | undefined;
  try {
    setup = await panelFixture(info, snapshot.url);
    const { context, control, page } = setup;
    await page.route('**/*', (route) =>
      new URL(route.request().url()).origin === new URL(snapshot.url).origin
        ? route.continue()
        : route.abort()
    );
    const steps = [];
    for (const [{ target, operation }, index] of TODO_FLOW.filter.map(
      (action, index) => [action, index] as const
    )) {
      const locator = page.locator(target);
      steps.push(
        (await captureAction(page, locator, `todo-${index + 1}`, operation)).step
      );
      if (operation.type === 'type') await locator.fill(operation.value);
      else if (operation.type === 'press') await locator.press(operation.key);
      else await locator.click();
    }
    expect((await todoState(page, 'filter')).matched).toBe(true);
    await page.evaluate(() => localStorage.clear());
    await page.goto(snapshot.url);
    const intent = 'Final demo · TodoMVC completed filter';
    const create = await request.post('/recordings', {
      data: {
        recordingId: 'rec_' + randomUUID(),
        name: intent,
        startedAt: new Date().toISOString(),
        events: [
          {
            eventId: 'navigation',
            atMs: 0,
            type: 'navigate',
            tabId: 't1',
            url: snapshot.url,
          },
        ],
      },
    });
    expect(create.ok()).toBe(true);
    const { workflowId } = await create.json();
    const definition = sequence(workflowId, snapshot.url, steps);
    expect(
      (
        await request.put(`/workflows/${workflowId}/definition`, {
          data: { steps: definition.steps },
        })
      ).ok()
    ).toBe(true);
    const panel = await openNativePanel(context, control);
    try {
      await panel.click(panel.button('Run in open browser', panel.card(intent)));
      const run = await readRun(request, workflowId);
      expect(run.run.status).toBe('succeeded');
      const state = await todoState(page, 'filter');
      expect(state).toMatchObject({
        matched: true,
        items: [{ title: 'Review notes', completed: true }],
        hash: '#/completed',
      });
      await runArtifact(info, 'demo-e-todomvc', {
        definition,
        run,
        state,
        upstream: snapshot.manifest,
      });
      await pageArtifact(info, 'demo-e-todomvc-completed', page);
      await info.attach('demo-e-native-panel', {
        body: await panel.screenshot(),
        contentType: 'image/png',
      });
    } finally {
      await panel.detach();
    }
  } finally {
    await setup?.close();
    await snapshot.stop();
    await rm(assets, { recursive: true, force: true });
  }
});
