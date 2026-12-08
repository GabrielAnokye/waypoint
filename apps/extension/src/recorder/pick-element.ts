import type { Target } from '@waypoint/shared-types';
import { buildTarget } from './content-recorder.js';

type PickResult =
  { ok: true; payload: { target: Target } } | { ok: false; message: string };

export function pickElement(): Promise<PickResult> {
  return new Promise((resolve) => {
    const notice = document.createElement('div');
    notice.role = 'status';
    notice.textContent =
      'Waypoint · Click the replacement element, or press Esc to cancel';
    notice.style.cssText =
      'position:fixed;top:12px;left:12px;z-index:2147483647;padding:10px;background:#123;color:white;border-radius:6px;pointer-events:none;font:14px system-ui';
    document.documentElement.append(notice);

    const finish = (result: PickResult) => {
      clearTimeout(timer);
      window.removeEventListener('click', click, true);
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('pagehide', cancel);
      notice.remove();
      resolve(result);
    };
    const cancel = () => finish({ ok: false, message: 'Element selection canceled.' });
    const key = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      cancel();
    };
    const click = (event: MouseEvent) => {
      if (!event.isTrusted || event.button !== 0) return;
      const path = event
        .composedPath()
        .filter((node): node is Element => node instanceof Element);
      const control = path.find((el) =>
        el.matches('button,input,textarea,select,a[href],[role],[tabindex],[onclick]')
      );
      const selected = control ?? path[0];
      if (!selected) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      try {
        finish({ ok: true, payload: { target: buildTarget(selected) } });
      } catch {
        finish({ ok: false, message: 'The selected element could not be captured.' });
      }
    };
    const timer = window.setTimeout(
      () => finish({ ok: false, message: 'Element selection timed out.' }),
      20_000
    );
    window.addEventListener('click', click, true);
    window.addEventListener('keydown', key, true);
    window.addEventListener('pagehide', cancel, { once: true });
  });
}
