import type { Page } from 'playwright';

export interface TargetEvent {
  type: 'click' | 'input' | 'change' | 'enter';
  resolvedTruthId: string | null;
  trusted: boolean;
}

/** Observe actual delivery. The listener only reports events to Node for grading. */
export async function auditFixtureActions(
  page: Page,
  hits: TargetEvent[]
): Promise<void> {
  await page.exposeBinding(
    'waypointResearchTargetEvent',
    (_source, hit: TargetEvent) => {
      hits.push(hit);
    }
  );
  await page.addInitScript(() => {
    const observe = (event: Event) => {
      if (event.type === 'keydown' && (event as KeyboardEvent).key !== 'Enter') return;
      const target = event
        .composedPath()
        .find((item): item is Element => item instanceof Element);
      if (!target) return;
      const interactive = target.closest(
        'button,input,select,textarea,a[href],[role],[tabindex],[onclick]'
      );
      void (
        window as unknown as {
          waypointResearchTargetEvent: (hit: TargetEvent) => Promise<void>;
        }
      ).waypointResearchTargetEvent({
        type: (event.type === 'keydown' ? 'enter' : event.type) as TargetEvent['type'],
        resolvedTruthId: (interactive ?? target).getAttribute('data-truth-id'),
        trusted: event.isTrusted,
      });
    };
    for (const name of ['click', 'input', 'change', 'keydown'])
      document.addEventListener(name, observe, true);
  });
}

export function forAction(hits: TargetEvent[], type: string): TargetEvent[] {
  if (type === 'click')
    return hits.filter((hit) => hit.type === 'click' && hit.trusted);
  if (type === 'type') return hits.filter((hit) => hit.type === 'input' && hit.trusted);
  if (type === 'press')
    return hits.filter((hit) => hit.type === 'enter' && hit.trusted);
  // selectOption emits a DOM change event through Playwright. Read where it
  // happened, and use the page's application state to verify the chosen value.
  return type === 'select' ? hits.filter((hit) => hit.type === 'change') : [];
}
