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

Requires bb 0.50.0 or later. The command above tracks the default branch.
To track tagged releases across version lines, append `@semver:*` to the
quoted source URL. Use a narrower range to stay on a specific release line.

```sh
bb plugin install 'git:https://github.com/KyleTryon/bb-sentry-traces-plugin.git@semver:*'
```

## Set up

Automatic export starts when you set a DSN and turn sending on:

```sh
bb plugin config sentry-traces set dsn 'https://<key>@o<org>.ingest.us.sentry.io/<project>'
bb plugin config sentry-traces set enabled true
```

The DSN is under **Project settings > Client Keys (DSN)** in Sentry. It is
stored as a secret setting and is never logged or printed. Then check the
connection:

```sh
bb sentry-traces test     # sends a synthetic request and a small linked trace
bb sentry-traces status
```

The test run shows in your Agents dashboards like any other, with a made-up
cost of well under a cent.

Self-hosted Sentry works when its version has the OTLP traces endpoint and
Agent Monitoring. A DSN on plain `http://` is accepted, but `status` warns
unless the host is `localhost`, since traces and the key would travel
unencrypted.

### Settings

![The plugin settings in bb, including the DSN and export controls. The table below also covers Sentry organization.](docs/images/settings.png)

| Setting | Default | Meaning |
| --- | --- | --- |
| `dsn` | none | The Sentry project to send to. Its decoded public key can contain only ASCII letters and digits. A DSN that cannot send is refused when it is saved. Until one is set the plugin reports needs-configuration; a new DSN takes effect at once, and `bb plugin reload sentry-traces` clears the notice. |
| `enabled` | `false` | Send traces. |
| `captureContent` | `false` | Also send prompts, replies, the model's thinking, tool arguments and outputs, error text, thread titles, branch names and free-text agent labels. See [What is sent](#what-is-sent). |
| `environment` | none | A name for Sentry's environment filter, such as `laptop`. Use up to 64 ASCII letters, digits, underscores, dots or hyphens, starting with a letter, digit or `_`. Sentry reserves `None`, and the plugin refuses known secret shapes. |
| `excludedProjects` | none | bb project ids (from `bb project list`), comma or space separated, whose turns are never sent. Related threads may be read with content capture off to place other turns. |
| `organization` | none | Your Sentry organization's slug (`acme`), hostname (`acme.sentry.io`), or the address of one of its pages. A self-hosted Sentry needs its `/organizations/<slug>/` address. Used for the **View in Sentry** thread menu action, `link`, and `status`. It is never sent. |
| `commandPrograms` | none | More program names to report on command spans, such as `deploy-tool, ship:deploy`. `:category` sets a category; otherwise it is `custom`. See [Command programs](docs/attributes.md#command-programs). |
| `modelIds` | none | Model names to send that bb's model catalog does not list and that do not read as a model id, such as `my-azure-deployment` or `myproxy/*`. `id=model-name` prices a custom, orchestrator or reseller model as a model Sentry knows (`my-orchestrator=gpt-5`). See [Model names](docs/privacy.md#model-names). |

Sending starts with the turns that finish after it is turned on. A thread's
earlier history is not sent, and neither is what happened while sending was
off, the DSN was unset, or a project was excluded.

## What you get in Sentry

| In bb | In Sentry |
| --- | --- |
| A thread | A conversation |
| A turn | An `invoke_agent <agent>` span, with the model it ran on |
| A command, tool call, file read or edit, search | An `execute_tool <tool>` span, with status and exit code |
| A subagent | Its own `invoke_agent <kind>` span, nested under the call that started it |
| A thread another one spawned or messaged | Its own conversation, its turns [nested under the call](docs/how-it-works.md#one-trace-per-request) that started them, in the same trace |
| Model time between calls | A `chat <model>` span, with the turn's token usage or cost on one of them |

![One turn in Sentry's Agent Activity timeline: the claude-code agent span with its chat and shell spans, and the prompt under Input](docs/images/trace-timeline.png)

Each request is [one trace](docs/how-it-works.md#one-trace-per-request): a
turn you start is its root, and the threads it spawns or messages, and the
turns bb starts later in the same thread, are child spans of it:

```
invoke_agent claude-code                a turn you started
├─ chat …
├─ execute_tool shell                   bb thread spawn
│  └─ invoke_agent codex                the spawned thread's first turn
│     └─ execute_tool …
└─ invoke_agent claude-code             bb woke the thread when the child finished
```

Export settings may leave gaps in a request's trace without changing its
ID. Turns more than 12 causal steps from its root start their own traces.

A [workflow run](docs/how-it-works.md#workflow-runs) and its workers join
the request trace under the call that launched the run, or under the
originating turn when the launch call is unclear. A
[trace provider](docs/how-it-works.md#trace-providers) can specify its own
placement.

Spans also carry turn totals (tool calls, errors, edits, time in model, tools
and waiting on you), rate limit status, how full the context window got, and
the program each command ran. [What each span carries](docs/attributes.md)
lists every attribute, with example queries.

## What is sent

With `captureContent` off (the default), spans carry names, times, statuses,
exit codes, the model, token counts and ids. They never carry prompts,
replies, the model's thinking, command lines, file paths, tool arguments or
outputs, free-text errors, thread titles or free-text agent labels. Without
the first prompt, Sentry lists each conversation as untitled.

With `captureContent` on, spans also carry the prompt and any steering
accepted during the turn, replies, each call's arguments and result, error
text, the thread title and free-text agent labels. The plugin scrubs common
secret shapes as a best effort, so only turn it on for a Sentry project you
would trust with the transcript.

[What is sent](docs/privacy.md) has the details.

## Commands

```
bb sentry-traces status [--json]
bb sentry-traces test [--json]
bb sentry-traces link [thread-id] [--json]
bb sentry-traces export [thread-id] [--turns N | --all] [--running] [--content] [--summary]
```

- `status` shows whether export is on, the Sentry host and project (never the
  key), what was sent, spans dropped, how many values were withheld as
  unsafe to cut, the last failure, and the trace providers that reported in
  the last 30 days. A plain HTTP DSN warning also appears at
  `dsn.warning` in JSON when applicable.
- `test` sends a synthetic request trace and a small linked trace. It works
  while `enabled` is off.
- `link` prints the address of a thread's conversation in Sentry, where
  every turn of it shows, whatever trace each went to. It needs the
  `organization` setting, asks Sentry nothing, and says so when the plugin
  has no record of sending the thread. Run in a thread, it links that one.
- `export` prints the OTLP JSON a thread would send, following the
  `captureContent` setting (`--content` adds content when it is off). It
  sends nothing and records nothing. Choose at most one of `--turns` and
  `--all`. Start with `--summary`.

## Known limits

- **Model calls are inferred.** bb's agents make their model calls out of
  sight, so `chat` spans come from the gaps between events. There is no
  request latency or time to first token.
- **Usage is per turn at best**, and some agents report none: bb records no
  tokens for most ACP agents yet, and Claude Code's subagents are left out.
- **Sentry prices the tokens** from the model id at list prices.
- **A trace can span a whole request.** It can run for hours. Sentry's totals
  cover the turns sent in that trace.
- **Spans take a few minutes** to show in Sentry.

[Known limits](docs/limits.md) has the full list.

## More

- [What each span carries](docs/attributes.md): every attribute, for
  dashboards and alerts
- [What is sent](docs/privacy.md): privacy and secret scrubbing
- [Known limits](docs/limits.md)
- [How it works](docs/how-it-works.md): export, retries, workflow runs and
  trace providers
- [Trace provider contract](docs/trace-provider-contract.md): for plugin
  authors

## Development

Use Node 22.12 or later on the Node 22 release line for local development.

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
