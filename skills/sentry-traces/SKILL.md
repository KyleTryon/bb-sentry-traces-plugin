---
name: sentry-traces
description: Check, test, or troubleshoot the export of bb agent traces to Sentry Agent Monitoring with the `bb sentry-traces` CLI. Use when the user asks why traces, token usage or conversations are missing in Sentry, wants to set up or verify the Sentry DSN, or wants to see what a thread would send.
---

# Sentry Traces

The Sentry Traces plugin sends finished turns of bb threads to Sentry as
OpenTelemetry traces: one `invoke_agent` span per turn, with `execute_tool`
spans for its calls and inferred `chat` spans for model time. A subagent is an
`execute_tool` span carrying `gen_ai.transfer.*`, with the subagent's own
`invoke_agent` span under it. A trace is one request: a turn a person
started, with the turns of the threads it spawned or messaged, and the later
turns bb started in the same thread, as child spans.

Automatic export starts when a DSN is set and `enabled` is on.

## Commands

| Command | Effect |
| --- | --- |
| `bb sentry-traces status` | Shows whether export is on, the Sentry host and project, counts (including spans dropped, values withheld as unsafe to cut, `stats.textWithheld`, and turns whose model was withheld, `stats.modelsWithheld`), whether bb's model catalog could be read (`modelCatalog`), the last failure, and the trace providers that reported in the last 30 days. Add `--json` for code. A plain HTTP DSN warning appears at `dsn.warning` when applicable. |
| `bb sentry-traces test` | Sends a synthetic request trace and a small linked trace with fixed text. Prints the request's trace id. Works while `enabled` is off. |
| `bb sentry-traces link [thread-id]` | Prints the Sentry conversation URL and says when the plugin has no record of sending the thread. Defaults to the current thread. Requires `organization`. Add `--json` for code. |
| `bb sentry-traces export [thread-id]` | Prints the OTLP JSON the thread would send. Sends nothing. Defaults to the current thread and its newest finished turn. If the preview includes every turn, its last turn carries the thread's usage total when available. |

Choose at most one of `--turns N` (1-50) and `--all` for `export`. Other
options are `--running` (include the turn in progress), `--summary` (one
line per span instead of JSON), and `--content` (include message content).

## Settings

Change settings with `bb plugin config sentry-traces set <key> <value>`.

| Key | Default | Meaning |
| --- | --- | --- |
| `dsn` | none | Sentry DSN. Secret. Its decoded public key can contain only ASCII letters and digits. A DSN that cannot send is refused. |
| `enabled` | `false` | Send traces. |
| `captureContent` | `false` | Also send prompts, replies, the model's thinking, tool arguments and outputs, error text, thread titles, branch names and free-text agent labels. |
| `environment` | none | Sentry environment identifier of up to 64 ASCII letters, digits, underscores, dots or hyphens, starting with a letter, digit or `_`. Sentry reserves `None`, and the plugin refuses known secret shapes. |
| `excludedProjects` | none | bb project ids (from `bb project list`) whose turns are never sent. Related threads may be read with content capture off to place other turns. |
| `organization` | none | Sentry organization slug (`acme`), hostname (`acme.sentry.io`), or the URL of one of its pages. Used by `link`, `status` and **View in Sentry**. The setting stays local. |
| `commandPrograms` | none | More program names to report on command spans. |
| `modelIds` | none | Model names to send that bb does not list: exact ids, `prefix/*`, or `id=model-name` to price a custom model as one Sentry knows. |

## Rules

- Do not turn on `enabled` or `captureContent`, and do not set or change the
  DSN, unless the user asked for that. Both settings send the user's data to
  an outside service.
- Never print the DSN. `status` shows only its host and project id.
- `test` sends a request to Sentry. Run it when the user wants the connection
  checked, not as a routine step.
- `export` is safe to run: it reads the thread and prints, nothing more. Its
  output can be large; start with `--summary`.

## Troubleshooting

1. Run `bb sentry-traces status`. `Sending: no` names what is missing. It
   also warns when the DSN uses plain `http://` to a host other than
   localhost.
2. If sending is on but nothing arrives, run `bb sentry-traces test`. A 401 or
   403 means the DSN is wrong or belongs to another project.
3. Read `bb plugin logs sentry-traces` for send failures. Sends that could
   not reach Sentry, or that got a 408, 425, 429 or 5xx, retry with backoff
   for up to 8 attempts. A longer `Retry-After` extends the wait. A refused
   key (401, 403) is not retried. The next turn tries again, and a turn
   waiting on a background subagent is still looked at again. A DSN that
   answers with a redirect is refused, not followed. A
   turn Sentry refuses as it is (400, 413, 422) is skipped and logged, so
   the turns after it still go. A partial-success response counts its
   accepted spans and logs the rejection, then export moves to the next turn.
   A retryable response still delays later turns when the current turn's
   checkpoint fills and its remaining spans are dropped. A rejected batch
   in an open provider trace only counts the unaccepted spans in that send
   as dropped. Later snapshots can still send new spans and the root.
   Each accepted turn is checkpointed before the next sends. If storage
   fails, the exporter retries the checkpoint before sending again.
4. A turn is sent when its thread goes idle or fails, not while it runs.
5. Token usage is missing on a thread's first exported turn when the thread
   already had history, on the first turn after export was turned back on,
   and for providers that report no usage to bb. Newer bb records the tokens
   ACP agents send (OpenCode's recent threads have them), and Sentry prices
   them like any other model's. On older threads, or for an agent that sends
   none (Antigravity, Grok), there are no tokens: where the agent reports its
   own cost in USD (OpenCode), that is sent as the cost instead, and
   otherwise the turn has no usage. OpenCode reports $0 for subscription
   plans such as `zai-coding-plan`, which is not sent. Each turn's
   `bb.usage.reported` (`tokens`, `cost` or `none`) says which; `none` means
   the agent sent bb nothing to report.
6. A model shows as `chat unknown` with `bb.model.withheld: true` when
   nothing vouched for its name: bb's model catalog did not list it, the
   `modelIds` setting does not name it, and it does not read as a model id.
   `status` counts such turns and says whether bb's catalog could be read;
   `bb sentry-traces export <thread> --summary` names the model (that output
   stays local). Suggest adding it to the agent's `customModels` or to
   `modelIds`; do not add it without the user's say. Sentry prices
   `gen_ai.response.model`, the bare model name: a model Sentry does not
   list has no cost unless `modelIds` maps it (`id=model-name`).
7. Conversations show as untitled while `captureContent` is off, since the
   title comes from the first prompt, which is content. Do not turn it on to
   fix that unless the user asks.
8. Error messages without content capture are sent only when they are a
   short code such as `overloaded_error`; other error text needs
   `captureContent`.
9. A workflow run's workers share one trace. Workflows metadata names the
   run and call, and its `workflowRunView` RPC must identify the worker as
   that call's child. Workers export without workflow placement if the run
   lookup is refused or invalid, the metadata does not match, or Workflows
   is disabled or removed. A temporary failure delays export up to 30 minutes.
   A workflow launched by a request joins its trace under a single
   recognizable launch call active at creation, or under the originating
   turn if the call is unclear. It waits up to 15 minutes for origin
   placement before using a standalone trace. Provider placement comes
   first. The run's own spans are sent when the run ends.
10. Rate limit attributes (`bb.rate_limit.*`) are on a turn only when its
   provider reported rate limits to bb during the turn. The window ones
   (`bb.rate_limit.window`, `.window_status`, `.resets_in_ms`) are set only
   while a window is in warning or blocked. bb reports no share of a limit
   used, so there is none to send.
11. Threads join another plugin's trace only when that plugin claims them by
    calling this plugin's `report_threads` RPC, before the thread's turn ends.
    `status` lists each provider that reported in the last 30 days, with the
    threads it claims and its open traces. A provider's own spans are sent
    from what it reports with `report_trace`: final spans within a minute or
    so, the rest once it reports the trace ended. Otherwise a thread's turns
    go in the trace of the request that caused them. The contract is in the
    plugin's `docs/trace-provider-contract.md`.
12. A spawned or messaged thread's turn is a child span in the trace of the
    turn that sent its prompt, under the `bb thread spawn` or `bb thread
    tell` call; a turn bb started is under the thread's latest turn that bb
    did not start, when that one began in the last 24 hours. `bb.turn.cause`
    (`user`, `spawn`, `message`, `system`, or `workflow` for a Workflows
    worker's turn) says which, and
    `bb.trace.root_thread_id` names the thread at the trace's root. A root or
    other span can be missing because its project was excluded or export
    skipped the turn. A turn more than 12 causal steps from the original
    root starts a trace of its own. Turns sent before an upgrade keep the
    trace IDs sent at the time.
