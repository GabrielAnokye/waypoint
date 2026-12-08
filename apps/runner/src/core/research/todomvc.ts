import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { BrowserContext, Page } from 'playwright';
import type { Operation } from './common.js';

export const TODO_LIVE_URL = 'https://todomvc.com/examples/react/dist/';
export const TODO_REVISION = '07f3c4bcbd38e2a10c996493e9a541755f042f1b';
const source = `https://raw.githubusercontent.com/tastejs/todomvc/${TODO_REVISION}/examples/react/dist/`;
const license =
  'https://raw.githubusercontent.com/tastejs/todomvc/ff43b02e59dfa604386bb382034b2cd07c2bcd8a/license.md';
export const TODO_CONDITIONS = [
  'none',
  'attribute',
  'structural',
  'layout',
  'semantic',
] as const;
export type TodoCondition = (typeof TODO_CONDITIONS)[number];

const newTodo = 'header input[type=text]';
export const TODO_FLOW = {
  add: [
    { target: newTodo, operation: { type: 'type', value: 'Review notes' } },
    { target: newTodo, operation: { type: 'press', key: 'Enter' } },
  ],
  filter: [
    { target: newTodo, operation: { type: 'type', value: 'Review notes' } },
    { target: newTodo, operation: { type: 'press', key: 'Enter' } },
    { target: newTodo, operation: { type: 'type', value: 'Draft slides' } },
    { target: newTodo, operation: { type: 'press', key: 'Enter' } },
    {
      target: '.todo-list li:has-text("Review notes") input[type=checkbox]',
      operation: { type: 'click' },
    },
    { target: '.filters a[href="#/completed"]', operation: { type: 'click' } },
  ],
} satisfies Record<string, Array<{ target: string; operation: Operation }>>;

export async function todoState(page: Page, flow: keyof typeof TODO_FLOW) {
  const items = await page.locator('.todo-list li').evaluateAll((rows) =>
    rows.map((row) => ({
      title: row.querySelector('label')?.textContent?.trim(),
      completed: row.querySelector<HTMLInputElement>('input[type=checkbox]')?.checked,
    }))
  );
  const hash = new URL(page.url()).hash;
  const matched =
    items.length === 1 &&
    items[0]?.title === 'Review notes' &&
    (flow === 'add'
      ? items[0]?.completed === false
      : items[0]?.completed === true && hash === '#/completed');
  return { matched, items, hash };
}

export async function startTodoSnapshot(destination: string) {
  await mkdir(destination);
  const files = new Map<string, Buffer>();
  const assets = [
    'index.html',
    'app.bundle.js',
    'app.css',
    'base.js',
    'app.bundle.js.LICENSE.txt',
  ];
  const sourceFiles = [
    ...assets.map((name) => ({ name, url: source + name })),
    { name: 'LICENSE.md', url: license },
  ];
  const manifest = await Promise.all(
    sourceFiles.map(async ({ name, url }) => {
      const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
      if (!response.ok)
        throw new Error(`TodoMVC download failed: ${name} HTTP ${response.status}`);
      const body = Buffer.from(await response.arrayBuffer());
      files.set(name, body);
      await writeFile(join(destination, name), body);
      return { name, url, sha256: createHash('sha256').update(body).digest('hex') };
    })
  );
  const server = createServer((request, response) => {
    const pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
    const name = pathname === '/' ? 'index.html' : pathname.slice(1);
    const file = files.get(name);
    if (!file) {
      response.writeHead(404).end();
      return;
    }
    const type = name.endsWith('.html')
      ? 'text/html'
      : name.endsWith('.js')
        ? 'text/javascript'
        : name.endsWith('.css')
          ? 'text/css'
          : 'text/plain';
    response.writeHead(200, { 'Content-Type': `${type}; charset=utf-8` }).end(file);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Missing local TodoMVC port');
  const url = `http://127.0.0.1:${address.port}/`;
  return {
    url,
    manifest,
    stop: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}

export async function restrictLocal(
  context: BrowserContext,
  origin: string
): Promise<void> {
  await context.route('**/*', (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort()
  );
}

/** Change the rendered local application. React and upstream assets stay intact. */
export async function prepareTodoMutation(
  page: Page,
  condition: TodoCondition
): Promise<void> {
  if (condition === 'none') return;
  await page.addInitScript((condition) => {
    if (condition === 'layout') {
      document.addEventListener('DOMContentLoaded', () => {
        const style = document.createElement('style');
        style.textContent = '.todoapp { transform: translate(96px,125px); }';
        document.head.append(style);
      });
      return;
    }
    const apply = () => {
      const input = document.querySelector('.todoapp header input.new-todo');
      if (condition === 'attribute') {
        for (const element of document.querySelectorAll('.todoapp [data-testid]')) {
          const id = element.getAttribute('data-testid')!;
          if (!id.startsWith('changed-'))
            element.setAttribute('data-testid', `changed-${id}`);
        }
      } else if (
        condition === 'structural' &&
        input &&
        !input.parentElement?.querySelector('[data-layout-probe]')
      ) {
        const sibling = document.createElement('input');
        sibling.type = 'hidden';
        sibling.setAttribute('data-layout-probe', '');
        input.before(sibling);
      } else if (condition === 'semantic' && input?.hasAttribute('aria-label')) {
        input.removeAttribute('aria-label');
      }
    };
    new MutationObserver(apply).observe(document, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['aria-label', 'data-testid'],
    });
  }, condition);
}
