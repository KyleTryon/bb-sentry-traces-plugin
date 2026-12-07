# Sentry Traces for bb (unofficial)

A [bb](https://getbb.app) plugin that sends agent traces from bb threads to
[Sentry Agent Monitoring](https://docs.sentry.io/product/agents/): agent runs,
tool calls, model time, token usage and conversations. It works with every bb
agent provider (Claude Code, Codex, Pi, ACP agents) and needs no other plugin.

This is a community plugin. It is not made or supported by Sentry.

![Sentry's Agents dashboard showing bb agent runs, cost, duration, LLM calls by model, tokens used, tool calls and a list of traces](docs/images/agents-dashboard.png)

## Install

```sh
bb plugin install git:https://github.com/KyleTryon/bb-sentry-traces-plugin.git
```

Requires bb 0.50.0 or later. To stay on a release line instead of the default
branch, add a version range to the URL, such as `….git@^0.2.0`.

## Set up

Nothing leaves your machine until you set a DSN and turn sending on:

```sh
bb plugin config sentry-traces set dsn 'https://<key>@o<org>.ingest.us.sentry.io/<project>'
bb plugin config sentry-traces set enabled true
```

The DSN is under **Project settings > Client Keys (DSN)** in Sentry. It is
stored as a secret setting and is never logged or printed. Then check the
connection:

```sh
bb sentry-traces test     # sends one small, made-up agent run
bb sentry-traces status
```

The test run shows in your Agents dashboards like any other, with a made-up
cost of well under a cent.

Self-hosted Sentry works when its version has the OTLP traces endpoint and
Agent Monitoring. A DSN on plain `http://` is accepted, but `status` warns
unless the host is `localhost`, since traces and the key would travel
unencrypted.

### Settings

![The plugin's settings in bb: Sentry DSN, Send traces to Sentry, Send conversation content, Environment, Projects not to send and Extra command programs, each with a line of help](docs/images/settings.png)

| Setting | Default | Meaning |
| --- | --- | --- |
| `dsn` | none | The Sentry project to send to. A DSN that cannot send is refused when it is saved. Until one is set the plugin reports needs-configuration; a new DSN takes effect at once, and `bb plugin reload sentry-traces` clears the notice. |
| `enabled` | `false` | Send traces. |
| `captureContent` | `false` | Also send prompts, replies, the model's thinking, tool arguments and outputs, error text, thread titles and branch names. See [What is sent](#what-is-sent). |
| `environment` | none | A name for Sentry's environment filter, such as `laptop`: no spaces or slashes, not `None`, at most 64 characters. |
| `excludedProjects` | none | bb project ids (from `bb project list`), comma or space separated, whose threads are never read for export or sent. |
| `commandPrograms` | none | More program names to report on command spans, such as `deploy-tool, ship:deploy`. `:category` sets a category; otherwise it is `custom`. See [Command programs](docs/attributes.md#command-programs). |

Sending starts with the turns that finish after it is turned on. A thread's
earlier history is not sent, and neither is what happened while sending was
off, the DSN was unset, or a project was excluded.

## What you get in Sentry

| In bb | In Sentry |
| --- | --- |
| A thread | A conversation (`gen_ai.conversation.id` is the thread id) |
| A turn | An `invoke_agent <agent>` span, with the model it ran on |
| A command, tool call, file read or edit, search | An `execute_tool <tool>` span, with status and exit code |
| A subagent | The call that started it, with the subagent's own `invoke_agent <kind>` span and its tool calls nested under it |
| Model time between calls | A `chat <model>` span, inferred from the gaps between events |
| The turn's token usage, or the agent's own cost | On one `chat` span of the turn, so Sentry counts it once |

![One turn in Sentry's Agent Activity timeline: the claude-code agent span with its chat and shell spans, and the prompt under Input](docs/images/trace-timeline.png)

One turn with `captureContent` on. Without it, the same spans are sent, but
with no command lines, prompt or replies.

Each thread sends one trace per turn. The workers of a
[workflow run](#workflow-runs) share one trace, and a thread another plugin
claims as a [trace provider](#trace-providers) joins that plugin's trace.

Spans also carry what you need for dashboards and alerts:

- **What kind of turn it was**, on every span of the turn: status, who
  started it, permission mode, environment and workspace kind.
- **Where it ran**: the environment, machine, parent thread and the plugin
  that started it.
- **Turn totals**: tool calls, tool errors, edits, commands, subagents,
  compactions, and the turn's time split into model, tools and waiting on
  you.
- **Rate limits and context**: the provider's rate limit status, which
  window ran short and when it resets, and how full the context window got.
- **Command programs**: the program a command ran (`git`, `npm`, `pytest`)
  and its category, so you can see which tools are slow or failing.

[docs/attributes.md](docs/attributes.md) lists every attribute, with example
queries.

## What is sent

With `captureContent` off (the default), a span carries only:

- the tool's own name (`shell`, `Read`, `mcp__docs__search`), never the
  command line, file name, query or arguments. A tool or subagent name that
  is not a plain identifier is sent as `tool` or `subagent`.
- for a command, the program it ran when that program is on the list of
  [command programs](docs/attributes.md#command-programs), and `other` when
  it is not
- start and end times, status, exit code, and a fixed error type
- error messages only when they are a short code (`overloaded_error`,
  `ENOENT`). Free-text error messages are content.
- the model, reasoning level, token counts or cost, and the thread, turn and
  project ids
- how full the context window was, and the provider's rate limit statuses,
  kind, window key and time to reset when each reads as an id

It does not carry prompts, replies, the model's thinking, command lines, tool
arguments, tool outputs, file paths, error text, the thread title, or the
task a subagent was given. Without the first prompt, Sentry lists each
conversation as untitled.

With `captureContent` on, spans also carry the prompt and replies
(`gen_ai.input.messages`, `gen_ai.output.messages`), each call's arguments
and result, error text, and the thread title.

- **The transcript reads in order.** The prompt goes on the turn's first
  `chat` span and each reply on the `chat` span of the model time that wrote
  it. The turn's `invoke_agent` span carries the prompt and the final answer.
- **Thinking is included where the agent shows it.** Claude Code, Codex and
  some ACP agents record their model's thinking or its summary; each stretch
  goes on its `chat` span as a `reasoning` part, which Sentry shows as a
  collapsed row.
- **Long messages are cut safely.** A message too long for one attribute
  loses thinking first, then its oldest replies, so it always stays valid
  JSON.

All content first passes a scrubber that replaces common secret shapes, and
is cut only after that, so a cut cannot split a secret into a piece that no
longer looks like one. It covers, among others:

- API keys and tokens: Anthropic, OpenAI, GitHub, GitLab, Slack (and webhook
  URLs), Stripe, npm, Google, AWS, Sentry, JWTs
- PEM and PGP private keys
- credentials in URLs and connection strings, `Authorization`, `Cookie` and
  `X-API-Key` headers, `curl -u`, Azure account keys
- dotenv and YAML lines, and quoted fields, whose name says they hold a
  secret (`API_KEY=`, `DB_PASS:`, `"api-key": …`)

Where it cannot tell whether text is a secret, it redacts: a command that only
names a credential in quotes, such as `grep 'API_KEY=' src && echo done`,
loses the rest of that line. The scrubber is a best effort, not a guarantee,
so only turn content on for a Sentry project you would trust with the
transcript.

## Commands

```
bb sentry-traces status [--json]
bb sentry-traces test [--json]
bb sentry-traces export [thread-id] [--turns N | --all] [--running] [--content] [--summary]
```

- `status` shows whether export is on, the Sentry host and project (never the
  key), what was sent, the last failure, and the trace providers that
  reported in the last 30 days.
- `test` sends one synthetic trace with fixed text. It works while `enabled`
  is off.
- `export` prints the OTLP JSON a thread would send, following the
  `captureContent` setting (`--content` adds content when the setting is
  off). It sends nothing and records nothing. Start with `--summary`.

## Workflow runs

A bb Workflows script runs outside any thread, so the only trace of it is the
worker threads it spawns. The plugin ties them back together into one trace
per workflow run:

```
invoke_workflow <name>                    sent when the run ends
├─ workflow.phase <n>
│   ├─ workflow.call <n>                  model, status, retries, cached
│   │   └─ invoke_agent <agent>           the worker thread's turns
│   └─ workflow.call <n>
└─ workflow.call <n>                      a call outside any phase
```

Each worker is still its own conversation. Phase titles, call labels and
error text are written by whoever wrote the script, often a model, so they
are sent only with `captureContent`; without it, phases and calls are
numbered.

This reads each worker thread's Workflows metadata and the `workflowRunView`
RPC of bb's bundled Workflows plugin. That RPC is internal to Workflows and
may change. If it does, or Workflows is disabled or removed, workers export
on their own, one trace per turn. If Workflows fails for a moment, a worker's
turns wait for it for up to 30 minutes, then go out on their own.

## Trace providers

Another plugin can group threads into one trace of its own and describe its
structure. An orchestration plugin, for example, can put a run's coordinator
and workers in one trace under the run, its steps and its decisions:

```
<provider's root span>                    sent when the trace ends
├─ <provider's spans>                     steps, decisions, checks (final ones sent early)
│   └─ invoke_workflow <script>           a workflow run a span names
│       └─ workflow.call <n>
│           └─ invoke_agent <agent>       worker thread turns
└─ invoke_agent <agent>                   turns of a thread in the trace
```

A provider is any bb plugin that calls this plugin's two RPC methods,
`report_threads` and `report_trace`. Only other plugins can call them; the
app, the CLI and agents cannot. The
[trace provider contract](docs/trace-provider-contract.md) describes them in
full.

- **Agents get the provider's names.** A provider can name the agent a thread
  runs as (`Senior Dev`); that becomes `gen_ai.agent.name`. A thread no
  provider names is named by its bb provider (`claude-code`).
- **A thread belongs to one provider**, the first to claim it, until it lets
  go or has not reported for 30 days, as when it was removed. Each thread
  keeps its own conversation. Claims are kept while export is off too, so a
  thread claimed then is placed right once it is on.
- **A provider's spans are sent as they settle.** Spans it marks `final` go
  within a minute or so; the rest, and the root, once the trace ends. A trace
  still open after 30 days is sent as it stands, its root marked
  `bb.trace.state: "open"`. A turn that starts after its trace ended gets a
  trace of its own.
- **Workflow workers need no claim.** A worker takes its trace from the
  thread that started its workflow.
- **Provider input is checked.** Names and ids are sent only when they read
  as ids, attributes are capped and cannot replace this plugin's own or carry
  content or change token counts and cost, and text a provider marks as
  content is kept and sent only with `captureContent`, scrubbed. Reports are
  kept in plugin storage until sent.

## Known limits

- **No per-request model spans.** Model calls happen inside the provider CLIs
  bb launches, which no plugin can observe. `chat` spans are inferred from the
  gaps between events, so there is no real request latency or time to first
  token. Sentry's Conversations view counts each inferred `chat` span as a
  turn or message, so one bb turn can show as several.
- **Token usage and cost are per turn at best.** bb keeps one running total
  per thread; a turn's usage is the difference since the last export. If
  several turns finish before one export, the last of them carries the usage
  for all (`bb.usage.turns`), including turns skipped after a long gap. A
  thread first seen after it already has history gets no usage on its first
  exported turn, and neither does the first turn after export is turned back
  on, unless that turn started after it was. A turn that is stopped before it
  ends may get none: Claude Code, for one, reports usage only when a turn
  finishes. bb keeps Claude Code's total in memory, so it starts again at 0
  when bb or the agent's session restarts; the turn after a restart is
  charged with what was counted since, and what was used between the last
  export and the restart is lost.
- **No share of a rate limit used, and no metrics.** bb reports where a
  provider stands on its limits (allowed, warning, blocked) and when each
  window resets, not how much of it is used, so no percentage is sent. The
  readings are span attributes, not Sentry metrics: Sentry does not take
  metrics over OTLP, and a reading is only made when a turn ends.
- **Claude Code subagents are not in the usage.** bb's total for a Claude Code
  thread counts the main agent's model calls only. The tokens of subagents it
  starts (Task or Agent) are left out, and for a background agent bb records
  only one token count with no input, output or cache split
  (`bb.subagent.tokens`), which no cost can be worked out from. A thread that
  delegates a lot shows less usage and cost in Sentry than it ran up.
- **Agents that report no tokens.** bb records no token usage for ACP agents
  yet, though most send it ([get-bb/bb#6968](https://github.com/get-bb/bb/issues/6968)).
  OpenCode reports its own running cost in USD, which is sent as
  `gen_ai.cost.total_tokens`, and Sentry keeps it as the cost. Grok and
  Antigravity report only how full the context window is, which is not what
  was used, so their threads show no tokens and no cost; their turns say so
  with `bb.usage.reported:none`. Once bb records an ACP agent's tokens, the
  plugin sends them like any other provider's, with no update needed, and
  Sentry prices them in place of OpenCode's own cost.
- **Sentry prices the tokens.** With token counts, Sentry looks the model id
  (`gen_ai.request.model`, sent without a suffix such as `[1m]`) up on
  [models.dev](https://models.dev) and OpenRouter at its list prices, with no
  long-context tiers. The plugin sends a provider's own cost only where there
  are no tokens, so every agent's cost is worked out the same way. A turn bb
  starts without a prompt, such as Claude Code woken by its background agent
  finishing, takes the model Claude Code reports for it, or else the model the
  thread last ran.
- **Handoffs follow OpenTelemetry's "agent as a tool" form.** There is no
  separate handoff span. Sentry stores `gen_ai.transfer.*` but, as of this
  writing, has no convention for them and may not show them anywhere yet.
  Some agents (Antigravity) run subagents out of bb's sight; their
  `invoke_agent` span covers only the call that started them.
- **Tool call ids are bb's.** `gen_ai.tool.call.id` is bb's id for the call;
  the provider's own id does not reach bb's events.
- **A workflow script's own code is not traced.** Its calls and the threads
  they spawn are; what the script does between calls is not.
- **A workflow run links to the thread that started it by attribute only**
  (`bb.workflow.origin_thread_id`). That thread's `bb_workflow_run` tool call
  stays in its own trace.
- **Tasks are not linked.** bb's Tasks offer no way to find a task from a
  thread. A task key appears only when a trace provider supplies one.
- **Background work that outlives its turn** is closed at the turn's end and
  marked `bb.span.running`. A turn with a background subagent still at work
  waits for it, up to two hours after the turn ends, so it usually goes out
  with the subagent's real end. Later turns are sent as usual meanwhile,
  without token usage: the usage waits until no turn of the thread is waiting,
  then goes on the last turn sent, with the number of turns it covers in
  `bb.usage.turns`.
- Sentry's direct OTLP endpoint drops span events; this plugin sends none.
- Spans take a few minutes to show in Sentry after they are sent.

## How it works

Plugin code runs inside bb's server process, shared with bb and every other
plugin. So there is no Sentry SDK here, no global `Sentry.init()` and no
monkeypatching: the plugin builds OTLP/JSON and posts it with `fetch` to the
endpoint derived from the DSN
(`https://<ingest host>/api/<project>/integration/otlp/v1/traces`). It does
not follow redirects, so the key never goes anywhere but the DSN's host.

- On `thread.idle` and `thread.failed`, it reads the thread's events from
  where the last export stopped, folds them into turns, and sends the turns
  that finished since.
- A turn that never ended, because bb or the agent stopped mid-turn, is sent
  as interrupted when the thread's next turn starts, or after six hours with
  no event.
- What was sent is kept in plugin storage, and trace and span ids are hashes
  of stable keys, so a restart never sends a turn twice or forks a trace.
  Nothing is cached between exports. What is kept about a thread unused for
  90 days is dropped; if it is used again, it starts at its newest turn.
- A failed send is logged and retried with backoff (1 minute up to 1 hour,
  8 attempts). Failures never affect a thread or a run. Turning export off or
  changing the DSN takes effect before the next turn of an export in
  progress.

## Development

```sh
git clone https://github.com/KyleTryon/bb-sentry-traces-plugin.git
cd bb-sentry-traces-plugin
npm install
npm run check          # typecheck, lint, unused-code check, tests
bb plugin install .    # install from this checkout
bb plugin dev          # rebuild and reload on save
```

CI runs the same checks on Linux, macOS and Windows, and builds the plugin
with the oldest supported bb, the latest release and the nightly. See
[AGENTS.md](AGENTS.md) for how the code is laid out, and
[CHANGELOG.md](CHANGELOG.md) for releases.

## Credits

The event-to-trace folding (`src/core/trace/`, `src/core/breakdown.ts`,
`src/core/text.ts`) is adapted from
[Agent Traces](https://github.com/charpeni/bb-plugins/tree/main/plugins/agent-traces)
by Nicolas Charpentier, MIT License. See
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## License

MIT

Sentry and the Sentry logo are trademarks of Functional Software, Inc. This
plugin uses the logo to show where the data goes; it is not an official Sentry
product.
