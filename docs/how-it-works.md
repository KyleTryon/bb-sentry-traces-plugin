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
  work to finish and save. Trace and span IDs are hashes of stable keys.
  The plugin also saves placement roots chosen at a timeout. After 90 days
  of inactivity, the thread's record is dropped. Its next export starts at
  its newest turn.
- Network failures and HTTP 408, 425, 429 and 5xx responses are retried
  up to 8 times. Backoff starts at 1 minute and grows to 1 hour. A longer
  `Retry-After` extends the wait. Retries of turns, provider traces and workflow
  runs skip spans from batches Sentry already accepted. When a retryable
  response fills a turn's checkpoint, the remaining spans of that turn are
  dropped and later turns wait for backoff. A rejected payload drops the
  unaccepted spans due in that send. This includes OTLP partial success,
  which reports how many spans Sentry accepted. An open provider trace
  skips the attempted span keys and continues on its next snapshot.
  Status counts drops from rejected payloads, full checkpoints and exhausted
  run retries. See [known limits](limits.md) for when an open trace can retry
  again.
  Turning export off or changing the DSN takes effect before the next
  turn of an export in progress.

## One trace per request

A turn a person starts is the root of a trace. Everything that request
causes joins the same trace as child spans: the threads it spawns, the turns
its messages start, workflows it launches, and the later turns bb starts in
the same thread. Sentry shows the whole request as one waterfall:

```
invoke_agent <agent>                    a turn a person started (the trace's root)
├─ chat …
├─ execute_tool shell                   bb thread spawn
│  └─ invoke_agent <agent>              the spawned thread's first turn
│     ├─ chat …
│     └─ execute_tool …
├─ execute_tool shell                   bb workflows run
│  └─ invoke_workflow <name>            phases, calls, and worker turns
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
   was running then. The first accepted prompt determines placement, even
   when bb accepts it before the turn starts. Steering leaves it in place.
2. **`system`**: a turn bb itself started (`bb.turn.initiator: system`), as
   when a child finishes and bb wakes its parent, goes in the trace of the
   thread's latest earlier turn that bb did not start, under that turn's
   `invoke_agent` span. So a wake-up turn, and whatever it spawns, stays in
   the request that led to it. The 24-hour window uses bb's recorded turn
   starts, excluding time spent queued. When that earlier turn started more than 24
   hours before, or there is none, the turn is a trace of its own. A turn bb
   started with no prompt, as when a background agent finishes, counts too.
3. **`workflow`**: a turn of a worker thread that started while its bb
   Workflows call ran hangs under that call's span, in the workflow run's
   trace or in the trace of the request that launched the run. A turn typed
   into the worker thread after the call finished hangs there too, with no
   cause.
4. **`user`**: any other turn is the root of a new trace.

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
- **Ancestry is measured from the request's root.** A turn more than 12
  causal steps from the original root starts its own trace in either export
  order. The sender's calls are read at the time its prompt went out.
- **A temporary read failure can delay placement.** A turn whose ancestry
  cannot be read waits up to 15 minutes from its end. If the read still
  fails, it becomes the root of its own trace and that choice is kept for
  future exports.
- **Links join what is in different traces.** A span link is used only where
  the two sides cannot share a trace, as when one of them is in a workflow
  run or a trace provider's trace. A spawning turn waits up to 15 minutes
  for a child to start if the parent is in one of those traces or the child
  has no recorded request yet. Inside one trace the parent and child
  relation replaces the link.
- **Export settings can leave gaps in a trace.** The exporter alone decides
  which turns to send. Placement can read related turns with content capture
  off even when they are in an excluded project. A request retains its trace
  ID while export is off or a project is excluded. Its root or other spans
  may be missing in Sentry.
- **Workflow runs and trace providers come first.** A thread in a workflow
  run or a trace provider's trace keeps its place there. Workflow worker
  turns run by their call carry `bb.turn.cause: workflow`, and all of them
  carry `bb.trace.root_thread_id` when the run joins a request. Provider turns use bb's recorded start, even when the
  prompt was queued before the trace ended.

Every span of a child's turn also carries `bb.thread.parent_id`. See
[threads that start or message other threads](attributes.md#threads-that-start-or-message-other-threads).

## Workflow runs

A bb Workflows run brings its phases, calls, and worker turns into one trace.
For a run started during a thread's request, `invoke_workflow` hangs under
the `execute_tool` span when exactly one recognizable launch, such as
`bb workflows run` or bb's `bb_workflow_run` tool (bare, or with an agent's
`mcp__<server>__` prefix), was active at creation. Otherwise it hangs under the
originating turn's `invoke_agent` span.

Provider placement takes precedence when a trace provider claims the
workflow's origin or worker. A run uses a standalone trace if the exporter
finds no active origin turn, the request is older than 24 hours, or
the origin still cannot be read after a 15-minute wait. The exporter saves
the placement before sending any worker turns or workflow spans, so
retries and restarts keep it. Once the run is sent, a receipt of where it
went is kept for 30 days, so a worker turn that comes days later joins the
same trace and the run is never sent twice. A worker of a run with no
receipt left, as one started more than 30 days ago or one whose receipt
made way for newer ones (see [Limits](limits.md)), is exported as a thread
of its own. Runs already recorded on upgrade retain their existing trace.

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
RPC of bb's bundled Workflows plugin. The run must contain the worker's
call, and the call must name the worker thread as its child. Workers with
unmatched metadata, or a refused or invalid run lookup, export without
workflow placement. The same applies if Workflows is disabled or removed.
A temporary failure holds a worker's turns for up to 30 minutes.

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
  runs as (`senior-dev`), which becomes `gen_ai.agent.name`. Display names
  such as `Senior Dev` need content capture. When the name cannot be sent,
  the turn uses the agent's id or falls back to its bb provider name.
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
  ids. With `captureContent` on, agent labels can use spaces and are scrubbed
  before cutting. Provider content fields are scrubbed and kept only with
  `captureContent`. See the
  [trace provider contract](trace-provider-contract.md#attributes).
