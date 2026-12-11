Send your bb agents' traces to Sentry Agent Monitoring: every turn as an agent
run, with its tool calls, model time and token usage, grouped into one
conversation per thread. It works with every bb agent provider and needs no
other plugin. This is a community plugin, not made by Sentry.

## What you get

- **Agent runs.** Each turn is an `invoke_agent` span with the model it ran on.
- **Tool calls.** Commands, tool calls, file reads and edits, and searches are
  `execute_tool` spans with status and exit code. A subagent shows as a
  handoff: the tool call that started it, with the subagent's own run nested
  under it.
- **Tokens and cost.** A turn's token usage is sent once, in the form Sentry
  uses to work out cost. Agents that report a cost but no tokens send their
  own cost.
- **Conversations.** Turns of one thread group into one Sentry conversation.
- **Workflow runs as one trace.** The worker threads of a Workflows run are
  tied back together under the run, its phases and its calls.
- **Orchestrated runs as one trace.** Another plugin, such as an orchestration
  plugin, can group its threads into one trace and name its agents by
  reporting them to this one, through a small open contract.
- **Where it ran.** Each agent run carries its environment, machine, thread
  origin, permission mode and any model fallback.
- **Limits and context.** Each agent run says how full the context window
  got, and where the provider stood on its rate limits: which window ran
  short, whether it warned or blocked, and when it resets.

## Off until you turn it on

Automatic export starts after you set a Sentry DSN and turn on `enabled`.
By default the plugin sends only names, timing, status and token counts.
Prompts, replies, command lines, tool arguments, outputs and error text are
sent only if you also turn on `captureContent`, and then pass through a secret
scrubber.

## How it works

The plugin reads a thread's events when it goes idle and posts OTLP traces
straight to your Sentry project. It uses no Sentry SDK and does not instrument
bb. Model calls happen inside the provider CLIs, so model spans are inferred
from the gaps between events and token usage is per turn.

## For agents

`bb sentry-traces status` shows whether export is on and how the last exports
went. `bb sentry-traces test` sends a synthetic request trace and a small
linked trace, even while automatic export is off. `bb sentry-traces export
<thread-id>` prints what a thread would send without sending it.
