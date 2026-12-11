# Working on this plugin

A bb plugin that turns bb thread events into OpenTelemetry traces and posts
them to Sentry's OTLP endpoint. Read [README.md](README.md) for an overview,
[docs/privacy.md](docs/privacy.md) for what it sends,
[docs/attributes.md](docs/attributes.md) for every attribute on its spans,
[docs/limits.md](docs/limits.md) for what it cannot do,
and [docs/trace-provider-contract.md](docs/trace-provider-contract.md) for the
contract other plugins use to report traces to it.

## Rules

- **Privacy first.** With `captureContent` off, nothing a user or model wrote
  may leave the machine: no prompts, replies, thinking, command lines, paths, arguments,
  outputs, titles or free-text errors. Names must be plain identifiers or a
  fixed fallback. Every new attribute needs a test in `tests/privacy.test.ts`
  that shows what it sends with content off, and a row in
  `docs/attributes.md`.
- **Content is scrubbed before the final cut.** Use the helpers in
  `src/core/scrub/`. Keep a guard around the retained text when scrubbing a
  bounded window. Check for secrets crossing its edge and make sure
  redaction or whitespace collapse cannot bring that edge into view. Use
  the wider bounded window or withhold text when the guard cannot establish
  a safe cut. Never split a surrogate pair.
- **No third-party integrations.** bb's bundled Workflows is this plugin's
  only outbound plugin integration. `tests/architecture.test.ts` checks that
  `callRpc` is used only by the Workflows client and targets Workflows. Other
  plugins integrate by calling this plugin's RPC methods. Keep attribution for
  adapted code in its source and credits.
- **Never break bb.** Plugin code runs in bb's server process. Event handlers
  return at once and never throw; the export reports its own failures. No
  Sentry SDK, no global instrumentation.
- **Send each turn once.** Checkpoint each accepted turn before sending the
  next one. Retries skip spans whose checkpoint was saved. Keep trace and
  span ids stable across retries, including after a crash before a save.
- **Every agent provider.** Claude Code, Codex, Pi and ACP agents record events
  differently. Detect shapes, not provider names, and add a fixture to
  `tests/providers-compat.test.ts` (with all user content replaced) for a new
  shape.

## Layout

| Path | What it holds |
| --- | --- |
| `src/core/` | Pure event-to-trace logic: folding events into turns (`trace/`), OTLP building, token usage, rate limits, scrubbing. Imports nothing outside `core/` but Node builtins. |
| `src/integrations/` | What other plugins report: trace providers (`providers/`, the RPC methods this plugin serves) and bb Workflows (`workflows/`). Never imports `export/`. |
| `src/export/` | The export loop: what to send and when, storage, retries, sweeps. |
| `src/server.ts`, `src/cli.ts` | Event wiring, background service, the `bb sentry-traces` CLI. |
| `src/settings.ts` | Plugin settings and validation. |
| `src/sentry.ts` | DSN parsing and OTLP delivery to Sentry. |
| `src/links.ts` | Sentry organization and conversation URLs. |
| `src/thread.ts` | Thread metadata read by the exporter. |
| `src/synthetic.ts` | Sample spans for `bb sentry-traces test`. |
| `src/app.ts` | bb's UI: the **View in Sentry** thread action. Reads settings only; sends nothing. |
| `src/core/queue.ts` | Runs work in order for each key. |
| `src/core/trace/` | `builder.ts` folds events into turns; `describe.ts` decides what each row keeps, with and without content; `shell.ts` reads command lines. |
| `tests/` | `plugin.test.ts`, `providers.test.ts` and `workflows.test.ts` drive the whole plugin through the fake bb host in `host.ts`; the other files cover one subject each. |

## Commands

```sh
npm install
npm run check     # typecheck, lint (warnings fail), knip, tests
bb plugin build   # compile dist/
bb plugin dev     # rebuild and reload on save
bb sentry-traces export <thread-id> --summary   # what a real thread would send
```

## Releasing

1. Bump `version` in `package.json` and `VERSION` in `src/version.ts` (a test
   keeps them equal), and move the `Unreleased` notes in `CHANGELOG.md` under
   the new version (a test checks it has notes).
2. `npm run check` and `bb plugin build` pass.
3. Commit, tag `vX.Y.Z`, push the commit and the tag. CI checks the tag
   matches `package.json`.

Raise `engines.bb` and the `@get-bb/plugin-sdk` pin together, on purpose:
the pin is the SDK of the oldest bb the plugin supports, and CI builds with
that bb.
