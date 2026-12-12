# BooneTools Website Agent Notes

## Scope

- This repo owns the primary boone.tools frontend, production backend, database migrations, deployment scripts, and operations files.
- It does not own the legacy `../RUNE-Tools` app, the desktop app in `../rune-tools-desktop`, or the separate `../../chain-analysis-app`.
- THORChain protocol behavior belongs in `../../ThorNode`; Rujira contract truth belongs in `../../Rujira`.

## Project Guidance

- Read `DESIGN.md` before UI work. Runtime tokens live in `src/lib/styles/variables.css`, shared styles in `src/lib/styles/base.css`, and longer rationale in `docs/style.md`.
- Keep backend migrations, handlers, services/timers, frontend consumers, and deployment docs synchronized for production features.
- **Sitewide Live Data Policy**: Wherever possible, serve live THORChain dashboards from a shared backend Postgres read model (`api_read_models`) refreshed once per finalized block (`boonetools_chain_head` / WebSocket `NewBlock`) in a background worker (`boonetools-vote-live-worker` or dedicated collector) and pushed to browsers via SSE `model_ready` (`subscribeLiveStream`) instead of per-viewer client-side polling of THORNode/Midgard. Gate per-block refreshes of volatile queue/state endpoints on active viewer presence (`boonetools_work_wake` throttled watch heartbeats) so idle tabs incur zero upstream load while any number of concurrent viewers share a single upstream fetch per block. Public API handlers (`backend/src/server.js`) must never fan out direct upstream provider calls per visitor.
- Run Git commands from this repo root. The top-level workspace tracks only this repo's gitlink, not its internal files.
- Keep independent tasks in separate worktrees and preserve unrelated edits.
- See [development-workflow.md](docs/development-workflow.md) for setup,
  focused checks, linked-worktree guidance, and release verification.

## Tests

- Test behavior through the module that owns it: models, chart builders,
  handlers and jobs. Do not add tests that regex-match `.svelte` markup, CSS,
  user-facing copy, deploy scripts or migration SQL; verify UI changes in the
  browser instead.
- Routes and navigation are covered by the registry table in
  `tests/navigation-search.test.js`; systemd units and job wiring by the rules in
  `backend/tests/production-units.test.js`. Update those tables or rules instead
  of adding per-feature assertions.
- Put a bug-reproducing test in the existing test file for that module, not in
  a new `*-regression.test.js` file.

## Shared Context

- Resolve the primary checkout with `git worktree list --porcelain`, then locate
  its ancestor workspace containing `workspace.yaml`. Read the relevant sections
  of its `AGENTS.md`, `knowledge/projects/boonetools.md`, and
  `knowledge/workstreams/analytics-and-tooling.md`; use the current worktree for code.
- Keep detailed local notes in `knowledge/`; update the shared wiki for durable cross-project conclusions.
