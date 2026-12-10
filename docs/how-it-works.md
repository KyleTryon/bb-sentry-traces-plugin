# How it works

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

## Threads that spawn or message threads

A thread that `bb thread spawn` started, or that `bb thread tell` sent a
message to, keeps its own conversation and its own traces. Its turns link to
the call in the other thread that started them, and that call links back, so
Sentry's trace view goes from one to the other:

```
parent turn trace                         child turn trace
invoke_agent claude-code                  invoke_agent codex
└─ execute_tool shell  ── spawned_thread ──▶  (first turn)
   (bb thread spawn)   ◀── spawn_origin ──
```

Each side works the other's span ids out from the other thread's events, as
it is sent, so the links are the same whichever thread is sent first. A
turn that spawned a thread waits up to 15 minutes for it to start, so the
call can link to its first turn. Every
span of a child's turn carries `bb.thread.parent_id`, so a parent's cost
with its children's is one query. See
[threads that start or message other threads](attributes.md#threads-that-start-or-message-other-threads).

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
[trace provider contract](trace-provider-contract.md) describes them in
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
