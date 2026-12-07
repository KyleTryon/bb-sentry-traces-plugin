# Sentry Traces for bb (unofficial)

A [bb](https://getbb.app) plugin that sends agent traces from bb threads to
[Sentry Agent Monitoring](https://docs.sentry.io/product/agents/): agent runs,
tool calls, model time, token usage and Conversations. It works with every bb
agent provider (Claude Code, Codex, Pi, ACP agents) and needs no other plugin.

This is a community plugin. It is not made or supported by Sentry.

![Sentry's Agents dashboard showing bb agent runs, cost, duration, LLM calls by model, tokens used, tool calls and a list of traces](docs/images/agents-dashboard.png)

## Install

```sh
bb plugin install git:https://github.com/KyleTryon/bb-sentry-traces-plugin-unofficial.git
```

To stay on a release line instead of the default branch, add a version range,
such as `…unofficial.git@^0.1.0`. Requires bb 0.50.0 or later.

## Set up

Nothing leaves your machine until you do both of these.

```sh
bb plugin config sentry-traces set dsn 'https://<key>@o<org>.ingest.us.sentry.io/<project>'
bb plugin config sentry-traces set enabled true
```

The DSN is under **Project settings > Client Keys (DSN)** in Sentry. It is
stored as a secret setting and is never logged or printed. Then check the
connection with one synthetic trace:

```sh
bb sentry-traces test
bb sentry-traces status
```

The synthetic trace is a small, made-up agent run. It shows in your Agents
dashboards like any other, with a made-up cost of well under a cent.

Self-hosted Sentry works when its version has the OTLP traces endpoint and
Agent Monitoring. A DSN on plain `http://` is accepted, but `status` warns
unless the host is `localhost`: traces and the key would travel unencrypted.

### Settings

![The plugin's settings in bb: Sentry DSN, Send traces to Sentry, Send conversation content, Environment, Projects not to send and Extra command programs, each with a line of help](docs/images/settings.png)

| Setting | Default | Meaning |
| --- | --- | --- |
| `dsn` | none | The Sentry project to send to. A DSN that cannot send is refused when it is saved. The plugin reports needs-configuration until one is set; export picks up a new DSN at once, and `bb plugin reload sentry-traces` clears the notice. |
| `enabled` | `false` | Send traces. |
| `captureContent` | `false` | Also send prompts, replies, the model's thinking where the agent shows it, tool arguments and outputs, error text, thread titles and branch names. See [What is sent](#what-is-sent). |
| `environment` | none | A name for Sentry's environment filter, such as `laptop`. Sentry's rules apply: no spaces or slashes, not `None`, at most 64 characters. |
| `excludedProjects` | none | bb project ids, comma or space separated, whose threads are never sent: nothing of them is read for export or leaves the machine. `bb project list` shows the ids. |
| `commandPrograms` | none | More program names to report on command spans, comma or space separated, such as `deploy-tool, ship:deploy`. A name is a plain identifier without a path or spaces; `:category` sets its category, otherwise it is `custom`. See [Command programs](#command-programs). |

Turning `enabled` on sends turns that finish from then on. It does not send a
thread's earlier history, and the same goes for turning it back on after a
pause, setting a DSN again, or taking a project off `excludedProjects`: what
happened in between is not sent.

## What you get in Sentry

| In bb | In Sentry |
| --- | --- |
| A thread | A conversation (`gen_ai.conversation.id` is the thread id) |
| A turn | An `invoke_agent <agent>` span, with the model it was requested with |
| A command, tool call, file read or edit, search | An `execute_tool <tool>` span, with status and exit code |
| A subagent | An `execute_tool <tool>` span for the call that started it (`Agent`, or the tool itself, such as `Skill`), recording the handoff in `gen_ai.transfer.target.name` and `gen_ai.transfer.mode`, with the subagent's `invoke_agent <kind>` span and its tool calls nested under it |
| Model time between calls | A `chat <model>` span, marked `bb.inferred` |
| The turn's token usage, or the agent's own cost | On one `chat` span of the turn, so cost is counted once |

A thread on its own produces one trace per turn. The workers of a
[workflow run](#workflow-runs) share one trace, and a thread that another
plugin claims as a [trace provider](#trace-providers) joins that plugin's
trace.

Every span of a turn, the `chat` span with its cost included, carries what
kind of turn it was, so a dashboard widget can split cost, tokens or tool
calls by any of these without joining spans:

| Attribute | Meaning |
| --- | --- |
| `bb.turn.status` | How the turn ended: `completed`, `failed`, `interrupted`, or `running` for a turn sent before it ended. |
| `bb.turn.initiator`, `bb.turn.source` | Who started the turn (`user`, `agent`, `system`) and how the prompt arrived (such as `spawn`). |
| `bb.permission_mode` | The permission mode the turn ran with. |
| `bb.service_tier` | The service tier the turn was requested with. |
| `bb.thread.origin`, `bb.thread.hidden` | How the thread came to be, and whether it is hidden. |
| `bb.environment.provider`, `bb.environment.workspace_kind` | The environment provider's id (a local checkout, a container, a cloud or custom provider; `custom` when the id is not a plain identifier), and the workspace kind: `managed-worktree`, `unmanaged-worktree` or `other`. |

`gen_ai.request.reasoning.level`, the level the turn was requested with, is
on the turn's `invoke_agent` span and its `chat` spans, where the cost is,
but not on tool calls or a subagent's run, which may reason at a level of its
own.

These are sent only when bb records them as a plain word; anything else is
left out, except an environment provider id, which is sent as `custom`.

Each turn's `invoke_agent` span also says where and how it ran:

| Attribute | Meaning |
| --- | --- |
| `bb.agent.role` | `turn` on the turn's own span, `subagent` on a subagent's run. Every `invoke_agent` span has one, so a widget can count turns with `bb.agent.role:turn`. |
| `bb.environment.id`, `bb.environment.worktree`, `bb.host.id` | The environment and machine. `bb.environment.branch` needs `captureContent`, because bb names branches after the thread's title. |
| `bb.thread.parent_id`, `bb.thread.owner_id` | The parent thread, and the thread this one's life is tied to. |
| `bb.thread.origin_plugin` | The plugin that started the thread. |
| `bb.turn.sender` | The thread that sent the prompt, when another thread did. |
| `bb.thread.source_id` | The thread a fork came from. |
| `gen_ai.response.model`, `bb.model_fallback.reason` | The model that answered: the requested one, or the one the provider fell back to mid-turn. |
| `bb.rate_limit.status` | The provider's rate limit status during the turn. |
| `bb.rate_limit.kind`, `bb.rate_limit.overage_status` | What the limit is (`subscription-window`, `credits`, `spend-control`), and whether the provider lets usage run over it. |
| `bb.rate_limit.window`, `bb.rate_limit.window_status`, `bb.rate_limit.resets_in_ms` | The tightest limit window that is not `allowed` (blocked before warning, then the soonest reset): the provider's key for it, such as `five_hour`, its status, and the milliseconds from the provider's report until it resets. Unset while every window is allowed. bb reports no share of a window used, so none is sent. |
| `bb.context.used`, `gen_ai.context.window_size`, `gen_ai.context.utilization` | How full the context window got by the turn's end: the tokens in it, the model's window in tokens, and the fraction used (1 is full). Also on the turn's last `chat` span. A reading of more tokens than the window holds, as Grok sends (the input it billed for the turn, every model call added up), says nothing about how full the context is: only the window is sent. |
| `bb.usage.reported` | What the thread's agent reports of its usage: `tokens`, `cost` (a running cost and no tokens, as OpenCode), or `none` (as Antigravity and Grok over ACP). A turn with `none` has no cost in Sentry because it was never reported, not because it cost nothing. |

The turn's own span also sums the turn up, so a widget over root spans
(`bb.agent.role:turn`) counts each turn once. They are plain counts and
milliseconds, and none uses a `gen_ai.usage.*` or `gen_ai.cost.*` name, which
Sentry adds up across a trace:

| Attribute | Meaning |
| --- | --- |
| `bb.turn.tool_calls` | Every `execute_tool` span of the turn except subagent handoffs: the turn's agent's calls, the calls its subagents made, and work left running in the background. |
| `bb.turn.tool_errors` | Those calls that failed. An interrupted call is not an error. A command that exited with a code above 0 failed, even when its agent called it completed, except exit code 1 when the line's last command is a program that answers with it (`grep`, `diff`, `test`). An agent that marks such a command failed itself is taken at its word, so agents can differ there. |
| `bb.turn.edits`, `bb.turn.commands` | Those calls that edited a file, or ran a command. |
| `bb.turn.subagents`, `bb.turn.compactions` | Subagent runs started, and context compactions. |
| `bb.turn.model_ms` | The model's own time: the sum of the turn's `chat` spans. A turn with no model time of its own still gets one `chat` span, spanning the turn, to carry its usage; it counts as none. |
| `bb.turn.tool_ms` | Wall-clock time the turn's agent spent in tool calls. Calls that run in parallel count once. |
| `bb.turn.wait_ms` | Wall-clock time the turn waited on the user, such as for a permission or a question. |

The three times never overlap and never add up to more than the turn: where
two things happen at once, waiting counts before tools, and tools before the
model. Background work and a subagent's own calls run alongside the agent, so
they count in `bb.turn.tool_calls` but not in `bb.turn.tool_ms`; the time the
agent spends waiting on a subagent is in none of the three, including a
question or permission prompt the subagent itself waits on.

### Rate limits and context window

The rate limit and context window attributes are on every turn span, so
Sentry can chart them and alert on them like any other span attribute. Some
queries over `bb.agent.role:turn` spans:

| To see | Query |
| --- | --- |
| Turns that ran into a limit | `bb.rate_limit.window_status:[warning,blocked]`, grouped by `bb.rate_limit.window` |
| Turns a limit stopped | `bb.rate_limit.window_status:blocked` |
| How long until a window resets | min of `bb.rate_limit.resets_in_ms` |
| How full the context gets | p95 of `gen_ai.context.utilization`, grouped by `gen_ai.response.model` |
| Turns whose cost Sentry never learned | `bb.usage.reported:none`, grouped by `bb.provider.id` |

Each value is the latest the provider reported during the turn. A provider
that reports no rate limits to bb, as most ACP agents do, sends none.

Every request also names the bb it came from: `service.version` is bb's
version and `bb.install_kind` how it was installed (`desktop`, `npm` or
`source`). Both are left out when bb does not say.

### Command programs

Every command span is `execute_tool shell`. To tell which programs are slow
or failing, command spans also carry `bb.command.program` and
`bb.command.category`:

| Category | Programs, for example |
| --- | --- |
| `vcs` | `git`, `gh`, `glab`, `jj`, `hg`, `svn` |
| `package` | `npm`, `pnpm`, `yarn`, `bun`, `npx`, `pip`, `uv`, `poetry`, `cargo`, `go`, `gem`, `brew`, `apt-get`, `mvn`, `gradle`, `dotnet` |
| `runtime` | `node`, `python3`, `ruby`, `php`, `perl`, `java`, `deno`, `tsx` |
| `build` | `make`, `cmake`, `bazel`, `tsc`, `vite`, `webpack`, `esbuild`, `turbo`, `xcodebuild`, `gcc`, `clang`, `rustc` |
| `test` | `jest`, `vitest`, `pytest`, `mocha`, `playwright`, `cypress`, `rspec`, `phpunit` |
| `lint` | `eslint`, `prettier`, `biome`, `ruff`, `black`, `mypy`, `pyright`, `shellcheck`, `knip` |
| `search` | `rg`, `grep`, `find`, `fd`, `ag`, `fzf` |
| `file` | `ls`, `cat`, `head`, `sed`, `awk`, `cp`, `mv`, `rm`, `mkdir`, `diff`, `tar`, `jq` |
| `network` | `curl`, `wget`, `ssh`, `rsync`, `dig`, `psql` |
| `cloud` | `docker`, `podman`, `kubectl`, `helm`, `terraform`, `aws`, `gcloud`, `az`, `vercel`, `wrangler` |
| `system` | `ps`, `kill`, `env`, `which`, `echo`, `sleep`, `open`, `osascript`, `launchctl`, `sudo` |
| `shell` | `bash`, `sh`, `zsh`, `fish` |
| `agent` | `bb`, `sentry`, `claude`, `codex` |

The full list is in
[src/core/trace/programs.ts](src/core/trace/programs.ts). The program is
the first command that matters on the line, past `cd dir &&`, `VAR=value`,
a printed label and the shell a provider wrapped it in. A wrapper such as
`npx`, `pnpm exec`, `uv run`, `python -m`, `sudo`, `env` or `timeout` is
looked through to the program it runs when that one is on the list. Paths
and Windows extensions are dropped, and a versioned name such as
`python3.12` reports as `python`.

With `captureContent` off, only a name on the list (or in the
`commandPrograms` setting) is sent; any other program, a script path such as
`./deploy.sh`, and a shell loop are `other`. Nothing else of the command line
is kept. With `captureContent` on, a program not on the list is sent by its
file name when that is a plain identifier, with category `other`.

A subagent is named by its kind (`Explore`, `general-purpose`,
`code-review`) when bb records one, and `subagent` when it does not.
A subagent's `invoke_agent` span carries `bb.subagent.usage.total`, the
tokens it used, when its agent reports them.

No attribute this plugin names has `token`, `auth` or another word that
Sentry's default data scrubbing looks for in its key: Sentry would drop it.
Sentry's own `gen_ai.usage.*` token counts are exempt.

Claude Code reports a turn's context window just after the turn ends, so an
export waits up to 3 seconds for it when the turn has none yet.

![One turn in Sentry's Agent Activity timeline: the claude-code agent span with its chat and shell spans, and the prompt under Input](docs/images/trace-timeline.png)

One turn in a trace, with `captureContent` on. Without it, the same spans
are sent, but with no command lines, prompt or replies.

## What is sent

With `captureContent` off (the default), a span carries only:

- the tool's own name (`shell`, `Read`, `mcp__docs__search`), never the command
  line, file name, query or arguments. A tool or subagent name that is not a
  plain identifier is sent as `tool` or `subagent`.
- for a command, the program it ran when that program is on the list of
  [command programs](#command-programs), and `other` when it is not
- start and end times, status, exit code, and a fixed error type
- error messages only when they are a short code (`overloaded_error`,
  `ENOENT`). Free-text error messages are content.
- the model, reasoning level, token counts or cost, and the thread, turn and
  project ids
- how full the context window was, and the provider's rate limit statuses,
  kind, window key and time to reset when each reads as an id. A window's
  label is never sent.

It does not carry prompts, replies, the model's thinking, command lines, tool
arguments, tool outputs, file paths, error text, the thread title, or the task a subagent was
given. Without the first prompt, Sentry lists each conversation as untitled.

With `captureContent` on, spans also carry the prompt and replies
(`gen_ai.input.messages`, `gen_ai.output.messages`), each call's arguments and
result, error text, and the thread title. The prompt goes on the turn's first
`chat` span and each reply on the `chat` span of the model time that wrote
it, so Sentry's transcript reads in order; the turn's `invoke_agent` span
carries the prompt and the last reply, the answer. Where an agent records
its model's thinking, as the text of a reasoning item or as its summary
(Claude Code, Codex and some ACP agents do), each stretch of it goes on its
`chat` span as a `reasoning` part, which Sentry shows as a collapsed row; a
turn with no `chat` span keeps its replies and thinking on its
`invoke_agent` span. A message too long for one attribute loses thinking
first, then its oldest replies, so it always stays valid JSON. That text first passes a scrubber
that replaces common secret shapes, then caps each field, so a cut cannot
split a secret into a piece that no longer looks like one. It covers, among
others:

- API keys and tokens: Anthropic, OpenAI, GitHub, GitLab, Slack (and webhook
  URLs), Stripe, npm, Google, AWS, Sentry, JWTs
- PEM and PGP private keys
- credentials in URLs and connection strings, `Authorization`, `Cookie` and
  `X-API-Key` headers, `curl -u`, Azure account keys
- dotenv and YAML lines, and quoted fields, whose name says they hold a
  secret (`API_KEY=`, `DB_PASS:`, `"api-key": …`)

Where it cannot tell whether text is a secret it redacts: a command that only
names a credential in quotes, such as `grep 'API_KEY=' src && echo done`,
loses the rest of that line. The scrubber is a best effort, not a guarantee:
only turn this on for a Sentry project you would trust with the transcript.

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
- `export` prints the OTLP JSON a thread would send. It sends nothing and
  records nothing.

## Workflow runs

A [Workflows](https://getbb.app) script runs outside any thread, so the only
trace of it is the worker threads it spawns. The plugin ties them back
together into one trace per workflow run:

```
invoke_workflow <name>                    sent when the run ends
├─ workflow.phase <n>
│   ├─ workflow.call <n>                  model, status, retries, cached
│   │   └─ invoke_agent <agent>           the worker thread's turns
│   └─ workflow.call <n>
└─ workflow.call <n>                      a call outside any phase
```

Every span carries `bb.workflow.run_id`, `bb.workflow.name` and
`bb.workflow.origin_thread_id` (the thread that started the workflow), and
`gen_ai.pipeline.name` is the workflow's name. Each worker is still its own
conversation.

Phase titles, call labels and error text are written by whoever wrote the
script, often a model, so they are sent only with `captureContent`; without it
phases and calls are numbered. A workflow name is sent only when it is a plain
identifier.

This reads two things from bb's bundled Workflows plugin: each worker thread's
Workflows metadata, and the `workflowRunView` RPC. That RPC is internal to
Workflows and may change. If it does, or Workflows is disabled or removed,
workers export on their own, one trace per turn, without waiting. If
Workflows fails for a moment, a worker's turns wait for it to answer again,
for up to 30 minutes, and then go out on their own.

## Trace providers

Another plugin can group threads into one trace of its own and describe that
trace's structure. An orchestration plugin, for example, can put a run's
coordinator and workers in one trace under the run, its steps and its
decisions:

```
<provider's root span>                    sent when the trace ends
├─ <provider's spans>                     steps, decisions, checks, … (final ones sent early)
│   └─ invoke_workflow <script>           a workflow run a span names
│       └─ workflow.call <n>
│           └─ invoke_agent <agent>       worker thread turns
└─ invoke_agent <agent>                   turns of a thread in the trace
```

This plugin knows nothing about what a provider's trace means, and asks no
plugin for it. A provider is any bb plugin that calls two RPC methods of this
one, `report_threads` and `report_trace`, described in
[docs/trace-provider-contract.md](docs/trace-provider-contract.md). Only
another plugin can call them; the app, the CLI and agents cannot. `bb
sentry-traces status` lists the providers that reported in the last 30 days.

- **Agents get the provider's names.** A provider can name the agent a thread
  runs as (`Senior Dev`); that becomes `gen_ai.agent.name`, with the agent's id
  in `bb.agent.id`. A thread no provider names is named by its bb provider
  (`claude-code`).
- **A thread belongs to one provider.** The first to claim it keeps it until
  it lets go, or until it has not reported for 30 days, as when it was
  removed. Each thread keeps its own conversation, and every span carries
  `bb.trace.provider`, `bb.trace.key` and the provider's own attributes.
- **A provider's spans are sent as they settle.** A provider reports its
  trace as a whole snapshot whenever it changes. A span it marks `final`, such
  as a model call it made, is sent within a minute or so, even while the trace
  is open. The rest, and the root, are sent once a snapshot says the trace has
  ended; until then the trace has no root. A trace still open after 30 days is
  sent as it stands, its root marked `bb.trace.state: "open"`. A turn that
  starts in a thread after its trace ended gets its own trace.
- **Workflow workers need no claim.** A worker takes its trace from the thread
  that started its workflow, and hangs under its workflow call.
- **Provider input is checked.** Attributes must be plain scalars, are capped
  in number and size, and cannot replace this plugin's own or Sentry's, carry
  content, or change token counts and cost. Text a provider marks as content
  is kept and sent only with `captureContent`, scrubbed. Reports are kept in
  plugin storage until sent; claims are kept while export is off too, so a
  thread claimed then is placed right once it is on.

A thread no provider claimed exports as one trace per turn, at once.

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
- **Agents that report no tokens.** ACP agents report no token usage to bb.
  OpenCode reports its own running cost in USD, which is sent as
  `gen_ai.cost.total_tokens`, and Sentry keeps it as the cost. Grok and
  Antigravity report only how full the context window is, which is not what
  was used, so their threads show no tokens and no cost.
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

Plugin server code runs inside bb's server process, shared with bb and every
other plugin. So there is no Sentry SDK here, no global `Sentry.init()` and no
monkeypatching: the plugin builds OTLP/JSON and posts it with `fetch` to the
endpoint derived from the DSN
(`https://<ingest host>/api/<project>/integration/otlp/v1/traces`). It does not
follow redirects, so the key never goes anywhere but the DSN's host.

- On `thread.idle` and `thread.failed`, it reads the thread's events from
  where the last export stopped, folds them into turns, and sends the turns
  that finished since. Nothing is cached between exports.
- A turn that never ended, because bb or the agent stopped mid-turn, is sent
  as interrupted when the thread's next turn starts, or after six hours with
  no event.
- What was sent is kept in plugin storage, so a restart does not send a turn
  twice. Trace and span ids are hashes of stable keys, so a restart cannot
  fork a trace either. What is kept about a thread unused for 90 days is
  dropped; if it is used again, it starts at its newest turn.
- A failed send is logged and retried with backoff (1 minute up to 1 hour, 8
  attempts). Failures never affect a thread or a run. Turning export off or
  changing the DSN takes effect before the next turn of an export in
  progress.

## Development

```sh
git clone https://github.com/KyleTryon/bb-sentry-traces-plugin-unofficial.git
cd bb-sentry-traces-plugin-unofficial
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
