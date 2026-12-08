# Waypoint

A local-first browser workflow automation engine, built as the experimental
platform for a senior seminar study on **locator robustness**.

## Research Question

> How robust are different browser locator strategies to realistic webpage
> changes, and can self-healing techniques improve the reliability of browser
> automation?

Browser automation is fragile. A recorded click that identifies a button by CSS
selector or screen coordinates often breaks after a site changes its markup,
class names, or layout — even when the button is visually unchanged and still
present. This project measures *how* fragile each strategy is, and whether a
failed step can be repaired automatically instead of re-recorded by hand.

## Locator Strategy Taxonomy

Every recorded step carries one primary locator plus an ordered fallback chain.
The benchmark evaluates four locator families independently.

| Family | Strategies | Binds to |
| --- | --- | --- |
| Coordinate | `coordinates` | Absolute viewport position |
| Structural | `css`, `xpath` | DOM shape, class names, attributes |
| Intent-based | `role`, `label`, `text`, `placeholder` | Accessibility semantics and visible meaning |
| Test contract | `testId` | Explicit hooks such as `data-testid` |

The hypothesis is that intent-based locators survive structural and cosmetic
change substantially better than structural or coordinate locators, because they
bind to what the element *means* to a user rather than where it sits in the tree.

## System Surfaces

| Surface | Role |
| --- | --- |
| `apps/extension` | Chrome MV3 extension — records actions, captures locator candidates, manages workflows |
| `apps/runner` | Node + Fastify + Playwright service — executes workflows, resolves locators, records diagnostics |
| `apps/bridge-host` | Native messaging host bridging extension and runner |
| `packages/shared-types` | Zod schemas for workflows, steps, locators, and run events |
| `packages/compiler` | Turns raw recorded traces into durable workflow steps |
| `packages/db` | SQLite persistence with migrations |

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for runtime boundaries and
[docs/RESEARCH-PLAN.md](docs/RESEARCH-PLAN.md) for the experimental design.

Running workflows: [docs/BROWSER-MODES.md](docs/BROWSER-MODES.md) covers the
three execution modes and how to watch a run instead of it flashing past.
Before collecting any experiment data, work through
[docs/EXPERIMENT-INTEGRITY.md](docs/EXPERIMENT-INTEGRITY.md) — it registers the
demo-only settings and known defects that would otherwise produce results that
look fine and are wrong.

## Getting Started

Requires Node >= 22 and pnpm >= 9.

```bash
pnpm install
pnpm typecheck     # tsc -b across all project references
pnpm test          # Vitest unit + integration suites
pnpm test:e2e      # Playwright end-to-end (builds first)
```

## Research benchmark (Weeks 10–12)

The six-class mutation engine, 16-state / 120-action benchmark, and weighted
self-healing engine are implemented. Run the complete N=5 matrix:

```bash
pnpm benchmark:run
```

This executes 16,800 baseline evaluations, 16,800 evaluations with healing,
and 840 additional ambiguous-Delete threshold trials. Progress and complete
result tables print in the terminal. JSON, CSV, frozen workflows, raw observations,
and a SHA-256 manifest go to a new timestamped directory under
`data/benchmark-runs/`. The published November results are available in
[`docs/benchmark-results/`](docs/benchmark-results/BENCHMARK-REPORT.md).

For a short rehearsal without replacing the committed empirical results:

```bash
pnpm benchmark:run --repetitions 1 --output-dir /tmp/waypoint-benchmark-demo
```

The fixture server supports `?variant=unlabeled` and
`?mutation=cosmetic|attribute|structural|layout|content|semantic` (comma-separated
mutations can be combined). Ordinary replay keeps healing disabled; enable it
with `healingEnabled: true` in the run request. See
[benchmark methodology](docs/BENCHMARK-METHODOLOGY.md) for scoring, experimental
controls, denominators, and limitations.

## Final evaluation suites

Build the runner, then choose a suite and a new output directory.

```sh
pnpm build
node apps/runner/dist/core/research/cli.js sequential /tmp/waypoint-sequential
```

The other suites are `external-live`, `real-world-mutations`, `thresholds`,
and `consistency`. Each writes raw observations, summaries, and a manifest with
its runtime and source provenance. `external-live` uses public read-only
interactions and browser-local TodoMVC state. `real-world-mutations` downloads a
pinned TodoMVC distribution and serves it on loopback. `thresholds` writes
separate confidence-policy and feature-weight results.
