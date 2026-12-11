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
  export and the restart is lost. A cache split that appears after the
  baseline is available from the next comparable pair of totals. An
  individual counter that is corrected contributes zero for that interval
  when there is no other evidence of a restart.
- **No share of a rate limit used, and no metrics.** bb reports where a
  provider stands on its limits (allowed, warning, blocked) and when each
  window resets, not how much of it is used, so no percentage is sent. The
  readings are span attributes, not Sentry metrics: Sentry does not take
  metrics over OTLP, and a reading is only made when a turn ends.
- **Claude Code subagents are not in the usage.** bb's total for a Claude Code
  thread counts the main agent's model calls only. The tokens of subagents it
  starts (Task or Agent) are left out, and for a background agent bb records
  only one token count with no input, output or cache split
  (`bb.subagent.usage.total`), which no cost can be worked out from. A thread
  that delegates a lot shows less usage and cost in Sentry than it ran up.
- **Agents that report no tokens.** Newer bb records the tokens ACP agents
  send (OpenCode's recent threads have them; see
  [get-bb/bb#6968](https://github.com/get-bb/bb/issues/6968)), and the plugin
  sends them like any other provider's, for Sentry to price. On older
  threads there are none: OpenCode's own running cost in USD is sent as
  `gen_ai.cost.total_tokens` instead, and Sentry keeps it as the cost. Grok
  and Antigravity report only how full the context window is, which is not
  what was used, so their threads show no tokens and no cost; their turns
  say so with `bb.usage.reported:none`.
- **Sentry prices the tokens.** With token counts, Sentry looks the model's
  bare name (`gen_ai.response.model`, without a gateway prefix or a suffix
  such as `[1m]`) up on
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
- **Workflow launch calls are matched by time.** A run uses its creation
  time to find the originating turn, within the 24-hour trace age limit.
  It hangs under that turn when there is no single recognizable launch
  call. A standalone run identifies its origin through
  `bb.workflow.origin_thread_id`. Trace providers can name a parent span
  for runs in their traces.
- **Workflow runs are kept in bounded stores.** At most 200 runs are kept
  until they are sent; past that, sent runs make way first, keeping a
  receipt of where they went. A run still open when 200 newer runs push it
  out is never sent, and its later workers start afresh. At most 1,000
  receipts are kept, for 30 days each. When the cap drops one early, every
  run created before the receipt it dropped was sent has its later worker
  turns exported as threads of their own, so a sent run is never sent
  again, though such a worker leaves its run's trace.
- **Threads are joined by time.** bb records no link from the call that
  spawned or messaged a thread to that thread, so the call a turn hangs
  under is the one running when the thread was created or the message sent.
  Among equally ranked calls running then, the most recently started wins.
  A child a person creates by hand while the
  parent's turn runs lands in the parent's trace, under whatever call the
  parent was running. A thread spawned into a provider's trace is joined by
  where its turn was placed at the time.
- **A trace is a whole request, and can run for hours.** Its duration is
  from the start of the turn a person started to the end of the last turn
  that request caused, in any thread, with the idle time between them. It is
  not how long an agent worked: for that, use the durations of
  `bb.agent.role:turn` spans. Spans join a trace as their turns end, so a
  trace seen early is not yet whole.
- **A child's turn outlives the call it hangs under.** A `bb thread spawn`
  or `bb thread tell` call returns at once, and the turn it started runs on,
  so the child's `invoke_agent` span starts at or after the call span and
  ends long after it, sometimes after the parent's turn too. Sentry's
  waterfall draws the child past its parent's end.
- **Sentry's totals for a trace cover every thread in it.** Tokens and cost
  summed over a trace cover turns that were sent in it. For one thread's own, filter on
  `bb.thread.id`; for one turn's, on `bb.turn.id`.
- **A turn bb starts more than 24 hours into its request is its own
  trace.** A wake-up turn joins the thread's latest earlier turn that bb did
  not start only when that turn started in the last 24 hours. After that, or
  when the thread has no such turn, it is the root of a new trace, still
  with `bb.turn.cause: system`.
- **Deep chains split after 12 causal steps.** Each turn beyond that depth
  becomes the root of its own trace, measured from the original request.
- **A trace can be missing its root or other turns.** The exporter can skip
  turns because of an excluded project, a gap in export, or export limits.
  The turns that go out keep the same request trace ID. The same limits can
  leave a span link pointing at a span that Sentry never received.
- **Turns sent before the upgrade stay where they were.** A turn sent by a
  version before one trace per request keeps its old trace, one per turn.
  Turns sent after it join their request's trace, so a request under way
  during the upgrade is split between the two. Requests spanning the
  placement fixes after 0.4.0 can also have spans in their previous trace.
- **A thread whose prompt is recorded after the turn that spawned it ended
  is a trace of its own.** bb records a spawned thread's prompt when the
  thread is created, so a thread that only starts late still joins its
  request's trace. One whose prompt is recorded later, after the spawning
  turn has ended, has no running call to hang under and starts a trace of
  its own. If the parent turn is in a workflow or provider trace, or the
  child has no recorded request, the parent can wait up to 15 minutes to
  attach a link to the child's first turn.
- **A turn waits when its ancestry cannot be read.** A transient read or
  placement failure holds the turn for up to 15 minutes after its end. If
  the failure persists, the turn goes out as a root and that choice is kept
  for later lookups while the thread's export state is retained.
- **Links join only different traces, and carry only their type.** Span
  links are used where the two sides cannot share a trace, as when one is in
  a workflow run or a trace provider's trace. A message to a thread that is
  neither a child nor the parent is linked only from the thread that got it.
  Sentry keeps `sentry.link.type` on a span link and drops every other link
  attribute, so a link names no thread; the span it opens does, in
  `bb.thread.id`. Sentry does not search, filter or group by links.
- **Spawned turns say `bb.turn.initiator: user`.** bb records a spawn with
  no sender, even when an agent ran it; the plugin sends what bb records.
  The turn's `bb.turn.cause: spawn` says it was spawned, and its parent span
  is the call that ran it.
- **Tasks are not linked.** bb's Tasks offer no way to find a task from a
  thread. A task key appears only when a trace provider supplies one.
- **Background work that outlives its turn** is closed at the turn's end and
  marked `bb.span.running`. A turn with a background subagent still at work
  waits for it, up to two hours after the turn ends, so it usually goes out
  with the subagent's real end. Later turns are sent as usual meanwhile,
  without token usage: the usage waits until no turn of the thread is waiting,
  then goes on the last turn sent, with the number of turns it covers in
  `bb.usage.turns`.
- **A send and its checkpoint are separate operations.** A thread turn has
  a 10-second send deadline across all its requests. A retry uses the
  accepted span IDs that were saved. If bb exits before it can save the
  checkpoint, the next instance may retry the send with the same IDs.
- **Retry checkpoints have a size limit.** If a partial send needs more
  than 4,000 IDs in its checkpoint, the exporter abandons the remaining
  spans from that turn, provider trace, or workflow run. Status counts
  those spans as dropped, and the exporter records the reason in the log.
  After a retryable response, later turns wait for backoff even when the
  current turn's remaining spans were dropped.
- **Provider traces and workflow runs have a retry limit.** After eight
  failed attempts on an open provider trace, it keeps the accepted keys
  and waits for a new snapshot or the open trace's expiry. An ended or
  expired provider trace or an ended workflow run that reaches the limit
  drops its remaining spans. Status counts them as dropped and does not
  count the run as sent. When a payload is rejected, including on OTLP
  partial success, status counts the unaccepted spans due in that send as
  dropped. An ended or expired trace or workflow run is retired. An open
  trace skips the attempted keys and can still send later spans and its
  root.
- **Provider trace receipts stay in local storage.** The plugin keeps one
  small receipt per retired trace so that a late turn or report cannot resend
  its spans. A receipt is dropped 68 days after its trace was sent, in the
  daily prune, at most 5,000 receipts per prune; if more traces than that
  retire every day, receipts grow. The 68 days are counted on a clock that
  moves forward at most two days per prune and never back, so a system
  clock set wrong cannot expire receipts early; with bb closed for weeks,
  receipts live longer. To make expiry safe, a provider span that starts
  more than 60 days before its trace was first seen, or more than a day
  after it would be sent, is never sent and is counted as dropped. The
  rest of the trace and its root still go. A report whose spans all
  started that long ago, of a trace nothing was sent of, is retired
  unsent but for a root marked `bb.trace.state: "too_old"`, for the turns
  already sent into it. A trace whose provider reuses its key after the receipt is gone
  can have its root sent again with new times: when it was reported
  deleted, with no spans or only spans too old to send, or when the reused
  key brings spans of its own.
  A system clock that runs a day or more behind drops a provider's spans
  as too far ahead.
- **Some model names cannot be told from other text.** <a id="model-names"></a>
  A model is sent when bb's model catalog lists it, the `modelIds` setting
  names it, or it reads as a model id (see
  [privacy](privacy.md#model-names)). What still gets through when placed in
  a model field: a single bare word such as `acquire-acme-corp`, which reads
  like a deployment or model name; a listed provider followed by a word
  (`openai/bob-salary-2027`), including providers whose names are English
  words, because the registries name them as providers (`meta/review-notes`,
  `concentrate/q3-layoffs`, `inference/...`), and anything under `hf.co/<org>/` or Fireworks'
  `accounts/<account>/models/`; and anything a user lists in `customModels`,
  an agent's own model configuration or `modelIds`, which is a declaration
  that it is a model. Put only model identifiers in model fields.
- **Models bb does not list fall back to the name check.** bb's catalog is
  read with its stored list, at most every ten minutes per provider and
  environment (or host), with one fresh read when a model is missing. A
  model added since, a trace provider's span, or a bb whose catalog cannot be
  read is checked by name only, which withholds a model under a namespace no
  public registry lists (a user's own proxy), or a vendor named by a single
  word that the registries give only at the start of model ids and that
  has not been reviewed as a vendor. Add it to `customModels` or the
  `modelIds` setting. `bb sentry-traces status` shows whether the
  catalog could be read. A workflow call's model is looked up in the
  catalog of the thread that launched it. A turn or workflow run sent part
  way keeps what the catalog said of its models, vouched for or not, so its
  retry names or withholds them the same way whatever bb says by then.
- **Sentry may price an unknown model by the end of its name.** Sentry
  prices `gen_ai.response.model` by an exact match in its table (from
  OpenRouter and models.dev), then by the first entry the name ends with.
  A model it does not list can then be priced as another: a made-up
  `example-coder-fast` as a model named `fast`. The plugin sends the bare
  name and cannot stop that match. Map such a model with `modelIds`
  (`example-coder-fast=gpt-5`) if the price matters. Names that carry a meaning, such as `-thinking`,
  `-fast`, `-mini`, `:free` or `@eu`, are never rewritten: those are priced
  as models of their own, and a wrong cost is worse than none.
- **Coding plans report no cost.** OpenCode reports a cost of $0 for
  subscription plans such as `zai-coding-plan`, and bb has recorded tokens
  for OpenCode turns only recently. A turn with neither carries no usage,
  so Sentry shows no cost. The plugin does not send the $0, which Sentry
  would show as free, and with tokens it would override Sentry's price.
  When bb records the tokens, Sentry prices them like any other model's.
- **Custom error codes are checked word by word.** With content capture
  off, a code passes when bb or a known agent provider declares it, or
  when it has at most four lowercase parts, each from the plugin's list of
  error words, the last one a word for how it failed (`verify_failed`,
  `context_length_exceeded`). A code with any other word, such as
  `cancer_found` or `kyle_login_failed`, is sent as the fixed fallback, so
  a provider's own code made of words not on the list is lost too. The
  list holds only words about failures, requests and tools, but two of
  them can still say something together (`model_not_found`). Trace
  providers should send a fixed code and put any free-text explanation in
  content.
- **OTLP response bodies are limited to 64 KiB.** A larger HTTP 2xx body
  is treated as a rejected batch and is never retried.
- Sentry's direct OTLP endpoint drops span events; this plugin sends none.
- Spans take a few minutes to show in Sentry after they are sent.
