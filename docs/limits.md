# Known limits

What the plugin cannot see or send, and where Sentry's numbers can differ
from what an agent ran up.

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
- **Threads are linked by time.** bb records no link from the call that
  spawned or messaged a thread to that thread, so the call is the one
  running when the thread was created or the message sent. Two calls running
  then, neither of them a `bb thread` command, can be told apart only by
  which is shorter. A child a person creates by hand while the parent's turn
  runs is linked as spawned by whatever call the parent was running. A
  message to a thread
  that is neither a child nor the parent is linked only from the thread that
  got it. A thread spawned into a provider's trace is linked by where its
  turn was placed when the link was made.
- **A spawned thread that starts late is linked one way only.** A turn that
  spawned a thread waits up to 15 minutes for that thread to start before
  it is sent. A thread that starts later, as one scheduled with `--send-at`
  or held by a long queue, links back to the call that spawned it, but the
  call has no link to it.
- **Links carry only their type.** Sentry keeps `sentry.link.type` on a span
  link and drops every other link attribute, so a link names no thread; the
  span it opens does, in `bb.thread.id`. Sentry does not search, filter or
  group by links.
- **Spawned turns say `bb.turn.initiator: user`.** bb records a spawn with
  no sender, even when an agent ran it; the plugin sends what bb records.
  The turn's `spawn_origin` link opens the call that ran it.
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
