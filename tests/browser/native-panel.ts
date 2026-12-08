import { expect, type BrowserContext, type Page } from '@playwright/test';

export async function openNativePanel(context: BrowserContext, control: Page) {
  const browserSession = await context.browser()!.newBrowserCDPSession();
  const tabSession = await context.newCDPSession(control);
  const { targetInfo } = await tabSession.send('Target.getTargetInfo');
  await tabSession.detach();
  await control.evaluate(async () => {
    const window = await chrome.windows.getCurrent();
    await chrome.sidePanel.open({ windowId: window.id! });
  });

  let targetId = '';
  await expect
    .poll(async () => {
      const { targetInfos } = await browserSession.send('Target.getTargets', {
        filter: [{ exclude: false }],
      });
      targetId =
        targetInfos.find(
          (item) =>
            item.targetId !== targetInfo.targetId &&
            item.url.endsWith('/sidepanel.html')
        )?.targetId ?? '';
      return targetId;
    })
    .not.toBe('');
  const { sessionId } = await browserSession.send('Target.attachToTarget', {
    targetId,
    flatten: false,
  });
  let commandId = 0;
  const pending = new Map<
    number,
    { resolve(value: Record<string, unknown>): void; reject(error: Error): void }
  >();
  browserSession.on('Target.receivedMessageFromTarget', (event) => {
    if (event.sessionId !== sessionId) return;
    const message = JSON.parse(event.message);
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.error) waiter.reject(new Error(message.error.message));
    else waiter.resolve(message.result);
  });
  async function command(method: string, params: Record<string, unknown> = {}) {
    const id = ++commandId;
    const answer = new Promise<Record<string, unknown>>((resolve, reject) =>
      pending.set(id, { resolve, reject })
    );
    await browserSession.send('Target.sendMessageToTarget', {
      sessionId,
      message: JSON.stringify({ id, method, params }),
    });
    return answer;
  }
  async function evaluate<T>(expression: string): Promise<T> {
    const response = await command('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (response.exceptionDetails)
      throw new Error(JSON.stringify(response.exceptionDetails));
    return (response.result as { value?: T }).value as T;
  }
  const button = (text: string, scope = 'document') =>
    `Array.from((${scope})?.querySelectorAll('button') ?? []).find(el => el.textContent.trim() === ${JSON.stringify(text)})`;
  const card = (name: string) =>
    `Array.from(document.querySelectorAll('p.wp-label')).find(el => el.textContent.trim() === ${JSON.stringify(name)})?.closest('section.wp-card')`;
  async function click(expression: string) {
    type Point = { x: number; y: number };
    let rect: Point | null = null;
    await expect
      .poll(
        async () => {
          rect = await evaluate<Point | null>(`(async () => {
      const before = (${expression});
      if (!before) return null;
      before.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const target = (${expression});
      if (target !== before || target.disabled) return null;
      const box = target.getBoundingClientRect();
      const left = Math.max(0, box.left);
      const top = Math.max(0, box.top);
      const right = Math.min(document.documentElement.clientWidth, box.right);
      const bottom = Math.min(document.documentElement.clientHeight, box.bottom);
      if (left >= right || top >= bottom) return null;
      const x = (left + right) / 2;
      const y = (top + bottom) / 2;
      return target.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
    })()`);
          return rect !== null;
        },
        {
          message: `Waiting for the native panel to expose a clickable target: ${expression}`,
        }
      )
      .toBe(true);
    if (!rect) throw new Error('Native panel click point is unavailable');
    await command('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      ...(rect as Point),
      button: 'left',
      clickCount: 1,
    });
    await command('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      ...(rect as Point),
      button: 'left',
      clickCount: 1,
    });
  }
  return {
    evaluate,
    button,
    card,
    click,
    async screenshot() {
      const result = await command('Page.captureScreenshot');
      return Buffer.from(result.data as string, 'base64');
    },
    detach: () => browserSession.detach(),
  };
}
