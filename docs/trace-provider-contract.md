# Trace provider contract

Version 2.

The Sentry Traces plugin exports bb threads on its own: one trace per
request, which is a turn a person started and whatever that turn caused. A
**trace provider** is any other bb plugin that knows some threads
belong together, such as an orchestration plugin that runs a coordinator and
several workers for one task. A provider tells the plugin two things:

- which trace a thread belongs to, where the thread's turns hang in it, and
  which agent the thread runs as;
- the trace's own structure, as a list of spans.

The provider pushes both by calling two RPC methods of this plugin through
`bb.sdk.plugins.callRpc`. The plugin calls no provider and knows none by
name. It does not read a provider's database or thread metadata, and it knows
nothing about what a provider's trace means.

A provider needs no Sentry code and no dependency on this plugin. What it
sends is plain data that follows OpenTelemetry's naming. When Sentry Traces is
not installed or is disabled, the call fails; catch that and carry on.

Version 1, in which this plugin asked providers listed in a `providers`
setting, is no longer supported.

## Rules for every call

- Every call carries `"contract": 2`, and every answer carries it back. A call
  with another version is refused with an `invalid` error that names the
  version this plugin speaks, whatever else the call holds, so a call written
  for another version gets that answer rather than a list of fields.
- Only another bb plugin may call. Calls from the app, the `bb` CLI or an
  agent are refused with `forbidden`. bb tells this plugin which plugin
  called, and that plugin id is your provider id: it is sent as
  `bb.trace.provider` and goes into every trace and span id.
- A call on version 2 that does not match this page is refused with
  `invalid_input`, and nothing of it is kept. The plugin ignores fields it
  does not know.
- Times are milliseconds since the epoch.
- Every answer says whether export is on (`sending`). You may skip building
  snapshots while it is `false`, but keep claiming threads: a claim made
  while export is off is used once it is on.

### Errors

A refused call fails with one of these codes and nothing of it is kept. The
plugin checks the version and wire size before parsing the report's fields.

| Code | When |
| --- | --- |
| `invalid_input` | A call that names version 2, or no version, and does not match this page: a missing or mistyped field, more than 200 threads or 2,000 spans, the thread id `__proto__`, a key over 200 characters, a name, op, pipeline, model or other short text over 1,000 characters, a time out of range, or a `report_trace` call with both or neither of `trace` and `deleted`. The error lists the fields. |
| `forbidden` | The caller is not another bb plugin: the app, the `bb` CLI, an agent, or this plugin itself. |
| `invalid` | The call names a contract version other than 2, whatever else it holds. The message names version 2. |
| `invalid` | A `report_threads` call over 16 MB as sent, or a `report_trace` snapshot over 4 MB as sent. Also applies to a span over 128 KB once checked (excluding its content and error message), or a trace whose pipeline and attributes take over 192 KB once checked. The message says which. |

Any other code, such as `handler_error`, means the plugin could not store the
report. Try again later.

## Example

```ts
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

const SENTRY_TRACES = "sentry-traces";
const answer = z.object({ contract: z.number(), sending: z.boolean() }).loose();

async function reportToSentryTraces(bb: BbPluginApi, method: string, input: object) {
  try {
    return await bb.sdk.plugins.callRpc({
      pluginId: SENTRY_TRACES,
      method,
      input: { contract: 2, ...input },
      outputSchema: answer,
    });
  } catch {
    return null; // Not installed, disabled, or an older version: nothing to do.
  }
}

// When a run starts a thread, before the thread's first turn ends:
await reportToSentryTraces(bb, "report_threads", {
  threads: [
    {
      threadId: coordinatorThreadId,
      context: {
        trace: { key: run.id, pipeline: "feature-dev" },
        agent: { id: "coordinator", name: "Lead" },
      },
    },
  ],
});

// Whenever the run changes, and once after it ends:
await reportToSentryTraces(bb, "report_trace", { trace: snapshotOf(run) });
```

## `report_threads`

Claims threads for a trace of yours, or lets them go.

Claim a thread before its first turn ends. The plugin places a turn when it
exports it, as the thread goes idle, and a turn sent on its own stays there.
Report again whenever a thread's context changes, such as when its trace
ends.

Send at most 200 threads and 16 MB of UTF-8 JSON per call. Split larger
batches across calls.

```json
{
  "contract": 2,
  "threads": [
    {
      "threadId": "thr_coordinator",
      "context": {
        "trace": {
          "key": "run_42",
          "endedAt": null,
          "pipeline": "feature-dev",
          "attributes": { "example.run_id": "run_42" }
        },
        "parent": null,
        "agent": { "id": "coordinator", "name": "Lead" },
        "attributes": { "example.role": "coordinator" }
      }
    },
    { "threadId": "thr_done", "context": null }
  ]
}
```

| Field | Required | Meaning |
| --- | --- | --- |
| `trace.key` | yes | Your id for the trace. Threads with the same key share one trace. Sent as `bb.trace.key` only when it meets the [identifier rules](#attributes). |
| `trace.endedAt` | optional | When the trace ended. `null` while it can still grow. See [After a trace ends](#after-a-trace-ends). |
| `trace.pipeline` | optional | The workflow or pipeline the trace belongs to. Sent as `gen_ai.pipeline.name` only when it is a plain name, as for `trace.key`. |
| `trace.attributes` | optional | Attributes for every span of the trace, including spans the plugin builds itself. |
| `parent` | optional | The `key` of the span this thread's turns hang under. A missing key, `null`, or a key absent from the latest snapshot at export time means the root. |
| `agent.id`, `agent.name` | optional | The agent the thread runs as. Sentry groups runs by `gen_ai.agent.name`, which uses the first usable value from `name`, `id`, the bb provider id and `bb-agent`. `id` also becomes `bb.agent.id`, and `name` becomes `bb.agent.name` on the thread's workflow call. With capture off, `name` follows the same identifier rules as `trace.key`. `id` starts with a letter or digit and allows only letters, digits, `_` and `-`, up to 80 characters. Values shaped like secrets are dropped. With capture on, both are scrubbed and cut to one line of at most 80 characters. |
| `model` | optional | The model to report when bb recorded none for a turn. Sent only when bb's catalog lists it, the `modelIds` setting names it, or it reads as a model id; see [Attributes](#attributes). |
| `attributes` | optional | Attributes for this thread's spans only. |

A `null` context clears your claim of the thread.

Output: one result per thread.

```json
{ "contract": 2, "sending": true, "results": { "thr_coordinator": "ok", "thr_done": "ok" } }
```

| Result | Meaning |
| --- | --- |
| `ok` | Stored, or cleared. |
| `conflict` | Another provider claimed the thread first. It stays theirs until they clear it; you cannot clear it either. |
| `invalid` | The claim is larger than 64 KB once checked. Send fewer or shorter attributes. |
| `limit` | You already claim 5,000 threads. Clear the claims of threads you are done with. Claiming a thread you already claim again is always taken. |

A thread no provider claimed exports on its own. A claim is dropped when its
thread is deleted, and after 90 days in which neither the claim nor the
thread's export changed. All of a provider's claims are dropped once it has
not called either method for 30 days, so a provider that was removed does
not hold threads from the others for good.

### Workflow workers

You do not have to claim a bb Workflows worker. A worker no provider claimed
joins the trace of the thread that started its workflow, when that thread is
claimed. Its turns hang under its workflow call, and the workflow run hangs
under a span of yours (see [Workflow runs](#workflow-runs)). A worker placed
this way gets the trace's attributes but no agent.

Claim a worker when you can name its agent. Its place in the trace still
comes from its workflow call.

### After a trace ends

Keep your claim after the trace has ended. A thread's last turn often
finishes after the trace does, and the plugin exports a turn only when its
thread goes idle.

Set `trace.endedAt` once the trace has ended, by claiming the thread again. A
turn that starts after that time gets a trace of its own, outside yours.
Without `endedAt`, every later turn in the thread joins the finished trace.

## `report_trace`

Reports a trace's own structure.

Each call is a whole snapshot of the trace, and replaces the one before. Report
whenever the trace changes, and once more after it ends. The plugin sends
nothing while it handles the call: what a snapshot makes due goes out at the
plugin's next pass, within a minute or so.

Input:

```json
{
  "contract": 2,
  "trace": {
    "key": "run_42",
    "ended": true,
    "pipeline": "feature-dev",
    "attributes": { "example.run_id": "run_42" },
    "spans": [
      {
        "key": "root",
        "parentKey": null,
        "name": "example.run",
        "op": "example.run",
        "start": 1800000000000,
        "end": 1800000400000,
        "attributes": { "example.state": "completed" }
      },
      {
        "key": "step-develop-1",
        "parentKey": "root",
        "name": "example.step",
        "op": "example.step",
        "start": 1800000100000,
        "end": 1800000300000,
        "workflowName": "example-run-42-develop-1"
      },
      {
        "key": "decision-1",
        "parentKey": "root",
        "name": "example.decide",
        "op": "gen_ai.decide",
        "kind": "client",
        "final": true,
        "start": 1800000050000,
        "end": 1800000050420,
        "attributes": {
          "gen_ai.operation.name": "decide",
          "gen_ai.request.model": "example/decider-1",
          "gen_ai.usage.input_tokens": 400,
          "gen_ai.usage.output_tokens": 20
        }
      },
      {
        "key": "verify-1",
        "parentKey": "step-develop-1",
        "name": "example.verify",
        "op": "example.verify",
        "start": 1800000310000,
        "end": 1800000310000,
        "status": "error",
        "errorType": "verify_failed"
      }
    ]
  }
}
```

Or, for a trace that no longer exists:

```json
{ "contract": 2, "deleted": { "key": "run_42" } }
```

Output:

```json
{ "contract": 2, "sending": true }
```

| Field | Required | Meaning |
| --- | --- | --- |
| `ended` | yes | Whether the trace has ended. The plugin sends the spans not sent yet, and the root, once, after a snapshot says `true`. |
| `pipeline`, `attributes` | optional | As in the thread context; they apply to every span. |
| `spans[].key` | yes | Your id for the span, unique in the trace. Thread contexts and other spans refer to it. |
| `spans[].parentKey` | optional | The parent span's key. Missing or unknown means the root. |
| `spans[].name` | yes | The span's name, such as `example.step`. Use one [identifier](#attributes) and put ids in attributes. Other names use the span's `op`. |
| `spans[].op` | optional | The span's operation, such as `example.step` or `gen_ai.decide`. A plain name; anything else, or none, is sent as `<your plugin id>.span`. |
| `spans[].start`, `.end` | yes | The span's times. |
| `spans[].status` | optional | `ok` or `error`. |
| `spans[].errorType` | optional | A short, fixed reason for an error, such as `verify_failed` or `ENOENT`. A custom code has two to four groups of ASCII lowercase letters separated by `_` or `-`, with at most 64 characters including separators. Every group must be a word from the plugin's list of error words (`errorCode` in `src/core/text.ts`), and the last one must say how it failed, such as `error`, `failed`, `exceeded`, `timeout`, `denied` or `invalid`: `verify_failed`, `parse_error`. Codes that bb or a known agent provider declares also pass. Other values use `error`. |
| `spans[].errorMessage` | optional | Free text about the error. Kept and sent only as [content](#content), cut to 300 characters. |
| `spans[].kind` | optional | `client` for a call to a model, else `internal`. |
| `spans[].attributes` | optional | The span's attributes. |
| `spans[].content` | optional | Attributes that hold user or model text. See [Content](#content). |
| `spans[].workflowName`, `.workflowRunId` | optional | The bb Workflows run this span started, by the name its script declares or by its run id. See [Workflow runs](#workflow-runs). The run id is sent as `bb.workflow.run_id` only when it contains letters, digits, underscores and hyphens. |
| `spans[].final` | optional | `true` when the span will not change again, so it can be sent before the trace ends. See [When the trace is sent](#when-the-trace-is-sent). |

### Limits

- At most 2,000 spans, refused with `invalid_input` past that.
- Times are milliseconds since the epoch, from 0 to 10,000,000,000,000; a
  time outside that range is refused with `invalid_input`.
- Keys are at most 200 characters; names, ops, the pipeline, `errorType`,
  `workflowName` and `workflowRunId` at most 1,000. Past that, the call is
  refused with `invalid_input`.
- At most 4 MB for the whole trace as sent, 128 KB for one span once checked
  (not counting its content and error message), and 192 KB for the trace's
  pipeline and attributes once checked; past any of them, the call is refused
  with `invalid`. The checks are the same whether content is captured or not.
- The plugin keeps at most 200 of your snapshots that no exported turn is in
  yet, and drops the oldest reported past that.
- While export is off (`sending: false`), the plugin keeps no snapshot. Report
  again after it is turned on; a provider that reports on every change does.
  A `deleted` report is always kept.

### The root

Exactly one span has the key `root` and no parent. Threads with
no parent in the current snapshot hang under it, including before the first
snapshot arrives. If a trace has no `root` span, the plugin
makes one that covers the other spans. For a trace with no spans at all, the
root it makes covers the time the plugin knew of the trace.

### When the trace is sent

The plugin looks at a trace once it has exported a turn of a thread in it,
then at each of its passes, about once a minute, and only when a newer
snapshot came in.

- Until the first snapshot comes, the trace's own spans wait.
- While the trace is open, it sends each span marked `"final": true` that it
  has not sent yet, once. Mark a span final only when nothing about it will
  change: Sentry keeps the first copy it gets. The root is never sent early,
  even when marked final, since it covers the whole trace.
- Once a snapshot says `ended`, it sends every span not sent yet, and the
  root, and is done with the trace. Later snapshots of it are ignored.
- A trace still open 30 days after it was first seen is sent as its last
  snapshot stands, with its root marked `bb.trace.state: "open"`. With no
  snapshot by then, its own spans are never sent.
- After a `deleted` report, it sends a root marked `bb.trace.state:
  "deleted"` for the turns it already sent into that trace.

A span sent early keeps its parent, even when the parent is sent later.

Mark a span final when it records something that happened, such as a model
call, a check or a choice. Spans whose times or state still move, such as a
step in progress, should wait for the end.

Thread turns are sent as they finish, before the trace's own spans. Until the
trace ends, it has no root in Sentry.

A snapshot is dropped a day after its trace was sent, or after 30 days when
no turn was ever sent into its trace. The plugin keeps a small receipt for
finished traces so later turns and reports cannot resend their structure.
A span that starts more than 60 days before its trace was first seen, or
more than a day after it would be sent, is not sent. A report whose spans
all started that long ago, of a trace nothing was sent of, is not sent at
all: only a root marked `bb.trace.state: "too_old"` goes, for the turns
already sent into the trace. A receipt is kept for 68 days, until no span the trace was sent with
could pass that check.
Use a new trace key for each new trace.

### Workflow runs

The plugin builds a bb Workflows run's spans itself: the run, its phases, its
calls, and each worker's turns under its call. A provider only says where the
run hangs, by naming the workflow on the span that started it:

- `workflowName`, the name the workflow's script declares. Use this when you
  write the script yourself and give each one a unique name: you know the name
  before the run exists.
- `workflowRunId`, the run's id, when you know it.

You may learn which workflow a span started only after the workflow has run.
The plugin waits up to ten minutes after a workflow ends for a snapshot that
names it. After that it hangs the workflow run where the thread that started
it hangs.

Workers join a run when the run has the named call and the call names their
thread as its child. If Workflows refuses a run lookup or its answer fails
validation, that worker exports without workflow placement and other runs
can still be looked up. Workers also export without workflow placement if
Workflows is disabled or removed, or a temporary failure lasts 30 minutes.

### Model calls

A span that is a model call of your own, such as a decision, can use
OpenTelemetry's `gen_ai` attributes, and Sentry will count its tokens and cost:

- `gen_ai.operation.name`, such as `decide` or `chat`;
- `gen_ai.request.model`, a model identifier such as `openai/gpt-5` (see
  [Attributes](#attributes) for which are sent; the plugin sends the bare
  name, `gpt-5`, as `gen_ai.response.model`, which Sentry prices);
- `gen_ai.usage.input_tokens` and `gen_ai.usage.output_tokens`, where input
  includes cached tokens and output includes reasoning tokens.

Do not report a call that never happened, and do not report tokens that a bb
thread already accounts for: the plugin exports that thread too.

## Attributes

Use strings, finite numbers or booleans as values. Each attribute map keeps
at most 64 entries and each string value at most 2,000 characters. Keys in
both `attributes` and `content` must start with an ASCII letter and contain
at most 100 ASCII letters, digits, `.`, `_` or `-`.

The plugin applies these key rules without regard to case:

- `bb.*` and `sentry.*` are reserved, including `bb.environment.branch`
  and `bb.span.detail`. Use the contract's dedicated fields for agent,
  trace and workflow metadata.
- Both maps also drop `error.type`, `process.exit.code`,
  `gen_ai.agent.name`, `gen_ai.context.utilization`,
  `gen_ai.context.window_size`, `gen_ai.conversation.id`,
  `gen_ai.pipeline.name`, `gen_ai.provider.name`, `gen_ai.tool.name`,
  `gen_ai.tool.call.id`, `gen_ai.transfer.mode`, and
  `gen_ai.transfer.target.name`.
- Keys for user or model text belong in `content`:
  `gen_ai.input.*`, `gen_ai.output.*`, `gen_ai.tool.call.*`, `gen_ai.prompt*`,
  `gen_ai.completion*`, `gen_ai.system_instructions`,
  `gen_ai.request.messages`, `gen_ai.request.available_tools`,
  `gen_ai.response.text`, `gen_ai.response.tool_calls`, `gen_ai.tool.input`,
  `gen_ai.tool.output`, `gen_ai.tool.description` and
  `gen_ai.tool.definitions`. The reserved keys above still apply.
- Only `spans[].attributes` can set `gen_ai.usage.*`, `gen_ai.cost.*`,
  `gen_ai.operation.name`, `gen_ai.request.model`, `gen_ai.response.model`,
  and `gen_ai.request.reasoning.level`. Trace and thread attributes are
  shared across spans, so these keys would misattribute usage and cost.

An identifier is up to 80 characters after trimming, with no recognized
secret. It starts with an ASCII letter, digit or underscore. The remaining
characters can also include `.`, `#` and `-`. A colon may separate parts
when the next part starts with a letter or underscore. With content capture
off, ordinary attribute strings must be identifiers.

Model IDs in `gen_ai.request.model` and `gen_ai.response.model`, and a
thread context's `model`, are sent with content capture on or off only when
something vouches for them, as for bb's own turns (see
[model names](privacy.md#model-names)):

- They pass the basic checks: up to 128 characters, no whitespace, no path,
  file extension, IP address, `host:port`, host name or known secret shape.
- And bb's model catalog lists them (a thread context's `model` only, for
  the thread's provider), the user's `modelIds` setting names them, or they
  read as a model id: a bare name such as `gpt-5` or `llama3.1:8b`, a name
  under a provider or vendor on the plugin's bundled list (`openai/gpt-5`),
  under a listed gateway and vendor (`openrouter/anthropic/claude-sonnet-4`),
  `hf.co/<org>/<model>`, or `[fireworks/]accounts/<account>/models/<model>`.
  The model can end with a tag like `:q4`, a revision like `@20250514` or
  `@eu`, and a context suffix like `[1m]`, which is stripped.

A model under your own namespace (`example/decider-1`) is withheld unless the
user lists it in `modelIds`. A withheld model is dropped and the span gets
`bb.model.withheld: true` instead. `gen_ai.response.model` is sent as the
bare pricing name: the last part of the id, without `~`, `[1m]` or a
routing-only suffix such as `:nitro`.

Reasoning levels use plain IDs of up to 80 ASCII letters, digits, underscores
or hyphens, starting with a letter or digit. With content capture on, other
attribute strings are scrubbed for secrets before they are cut.

Prefix your attributes with your plugin's name, such as `example.run_id`.

## Content

The plugin has a `captureContent` setting, off by default. It decides whether
prompts, replies, tool arguments and outputs leave the machine. You are not
told its value; send content anyway, and the plugin decides.

- Put text in `spans[].content` and `spans[].errorMessage`, never in `name`
  or `attributes`.
- `content` accepts strings only and follows the [attribute key rules](#attributes).
  An attribute on the span or shared by the trace takes precedence over the
  same key in `content`, regardless of case.
- While `captureContent` is off, those two fields are dropped as the snapshot
  comes in, and are never stored or sent.
- While it is on, they are scrubbed for secrets and capped as they come in:
  8,000 characters per content value, and 48 KB of content per span. Values
  past the 48 KB are dropped; the span is kept. They are stored that way until
  sent. If `captureContent` is turned off before then, they are dropped when
  sending.
- Send only content you are comfortable having stored on this machine until
  it is sent. Scrub the text yourself first if you have a scrubber.

## Ids

Trace and span ids are hashes of the provider's plugin id, the trace key and
the span key. So a thread's turns and the trace's own spans link up without
talking to each other, and a restart cannot fork a trace. Keep `trace.key` and
span keys stable for the life of a trace.
