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
- Each accepted turn is checkpointed in plugin storage before the next send.
  If a save fails, the exporter keeps the checkpoint in memory and retries
  the save before sending again. Reload waits up to 15 seconds for in-flight
  work to finish and save. Trace and span ids are hashes of stable keys.
  After 90 days of inactivity, the thread's record is dropped. Its next
  export starts at its newest turn.
- A failed send is logged and retried with backoff (1 minute up to 1 hour,
  8 attempts). Failures never affect a thread or a run. Turning export off or
  changing the DSN takes effect before the next turn of an export in
  progress.

## One trace per request

A turn a person starts is the root of a trace. Everything that request
causes joins the same trace as child spans: the threads it spawns, the turns
its messages start in other threads, and the later turns bb starts in the
same thread. Sentry shows the whole request as one waterfall:

```
invoke_agent <agent>                    a turn a person started (the trace's root)
├─ chat …
├─ execute_tool shell                   bb thread spawn
│  └─ invoke_agent <agent>              the spawned thread's first turn
│     ├─ chat …
│     └─ execute_tool …
├─ execute_tool shell                   bb thread tell
│  └─ invoke_agent <agent>              the turn that message started in the other thread
└─ invoke_agent <agent>                 a later turn of the same thread that bb started
   └─ execute_tool shell                bb thread spawn
      └─ invoke_agent <agent>
```

Which trace a turn joins is decided by what started it, and said on every
span of the turn in `bb.turn.cause`:

1. **`spawn`, `message`**: a turn whose prompt another thread's call sent,
   with `bb thread spawn` or `bb thread tell`, goes in the trace of the turn
   that sent it. Its `invoke_agent` span hangs under the `execute_tool` span
   of that call, or under the sending turn's `invoke_agent` span when no call
   was running then.
2. **`system`**: a turn bb itself started (`bb.turn.initiator: system`), as
   when a child finishes and bb wakes its parent, goes in the trace of the
   thread's latest earlier turn that bb did not start, under that turn's
   `invoke_agent` span. So a wake-up turn, and whatever it spawns, stays in
   the request that led to it. When that earlier turn started more than 24
   hours before, or there is none, the turn is a trace of its own. A turn bb
   started with no prompt, as when a background agent finishes, counts too.
3. **`user`**: any other turn is the root of a new trace.

`bb.trace.root_thread_id` on every span of a turn names the thread whose
turn is the trace's root, so one query finds everything a thread's requests
caused.

- **Each thread stays its own conversation.** `gen_ai.conversation.id` is
  still the thread's id, so a spawned thread shows in Sentry's Conversations
  view on its own, while its turns sit in the trace of the request that
  started them.
- **Spans are sent as their turns end.** A child's `invoke_agent` span can
  start after the call span it hangs under has ended, and end long after it.
  A trace lasts as long as the whole request, not one turn.
- **Ids do not depend on the order of sending.** Each side works the other's
  ids out from the other thread's events, so a child lands under the same
  span whichever thread is sent first. A turn whose sender cannot be read
  just now waits, up to 15 minutes, so it is not sent outside its trace.
- **Links join what is in different traces.** A span link is used only where
  the two sides cannot share a trace, as when one of them is in a workflow
  run or a trace provider's trace. A turn that spawned a thread waits up to
  15 minutes for it to start, so its call can link to that thread's first
  turn. Inside one trace the parent and child relation replaces the link.
- **A sender that is not sent is not joined.** When the sending turn is in
  a project that is not sent, or ended before sending was turned on, the
  turn it started is a trace of its own.
- **Workflow runs and trace providers come first.** A thread in a workflow
  run or a trace provider's trace keeps its place there, and carries neither
  `bb.turn.cause` nor `bb.trace.root_thread_id`.

Every span of a child's turn also carries `bb.thread.parent_id`. See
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
on their own, as any other thread. If Workflows fails for a moment, a worker's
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
  thread that started its workflow once its run and call identify it.
- **Provider input is checked.** Attributes use the provider's own keys
  and can report usage on the provider's own model-call spans. With
  `captureContent` off, attribute strings must read as identifiers or model
  ids. Agent labels can use spaces and are scrubbed before cutting. Provider
  content fields are scrubbed and kept only with `captureContent`. See the
  [trace provider contract](trace-provider-contract.md#attributes).
