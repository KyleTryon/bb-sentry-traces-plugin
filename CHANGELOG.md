# Changelog

All notable changes to this plugin are listed here. Versions follow
[Semantic Versioning](https://semver.org/); the Git tag for a release is
`v<version>`.

## Unreleased

- Prompts accepted mid-turn, such as an answer to the agent's question or a
  workflow's result, go on the `chat` span running when the turn accepted
  them, or else the next one, instead of all on the first. The turn's `invoke_agent` span still carries them
  all.
- A question an agent asks and keeps working through counts as waiting only
  once the agent stops. Its calls and text no longer vanish into the wait:
  the model time between them gets `chat` spans, and `bb.turn.wait_ms` and
  `bb.turn.model_ms` count it as the agent's own. Codex asks this way.
- New `bb.span.untimed: true` on a call bb saw only finish, or saw start
  and finish at the same moment, as Codex reports web searches and some
  commands: its 0 ms length is unknown rather than instant.

## 0.6.0

- **Breaking:** with content capture on or off, a model name is sent only
  when bb's model catalog lists it, the new `modelIds` setting names it, or
  it reads as a model id under provider and vendor names from a bundled list
  (models.dev and LiteLLM). Other names, such as two words under a slash
  (`notes/plan`), a host or a file, are withheld: no model attributes,
  `chat unknown`, and `bb.model.withheld: true`.
  Gateway ids such as `openrouter/~anthropic/claude-opus-latest` and
  `groq/meta-llama/llama-4-scout-17b-16e-instruct` are sent when both the
  gateway and the vendor are listed; Hugging Face's `hf.co/<org>/<model>`
  and Fireworks' `accounts/<account>/models/<model>` (optionally under
  `fireworks/` or `fireworks_ai/`) are sent as well.
- **Breaking:** `gen_ai.response.model` is now the bare name Sentry prices,
  without a gateway or vendor prefix, a leading `~`, `[1m]` or a
  routing-only suffix such as `:nitro` (`openrouter/z-ai/glm-5.3` answers
  as `glm-5.3`). `:free`, `:batch`, `:tee` and `:extended` stay.
  `gen_ai.request.model` keeps the full id. An alias such as `opus` answers
  as the model the provider reported running for each model request.
- **Breaking:** `gen_ai.provider.name` names the gateway or provider a model
  went through first (`openrouter/anthropic/x` is `openrouter`), then the
  model's family, and uses OpenTelemetry's current names (`mistral`, not
  `mistral_ai`; `moonshot_ai`, `azure.ai.inference`, `ibm.watsonx.ai`).
- Added the `modelIds` setting: exact ids, `prefix/*`, or `id=model-name`
  to price a custom, orchestrator or reseller model as a model Sentry knows.
- `bb sentry-traces status` shows how many turns had their model withheld
  and whether bb's model catalog could be read; `--json` shows them as
  `stats.modelsWithheld` and `modelCatalog` (`state` and `unavailable`).
  `export --summary` names the withheld models, locally.
- **Breaking for filters on `bb.turn.cause`:** a worker thread's turn that
  started while its bb Workflows call ran now carries `bb.turn.cause:
  workflow`; it had no cause before. A turn typed into the worker thread
  after the call finished still has none.
- **Breaking for filters on `error.type` and span status messages:** with
  content capture off, an error code is sent only when bb or an agent
  provider declares it, or when every word of it is from the plugin's list
  of error words and it ends in one that says how it failed. The declared
  codes include every provider error category, interrupt reason and
  interaction cancel reason in bb's SDK, Claude Code's result subtypes
  (`error_max_turns`, …), Codex's error kinds, OpenAI's API error codes
  (`invalid_api_key`, …) and gRPC status codes. Codes
  such as `overloaded_error`, `rate_limit_error`, `resource_exhausted` and
  `verify_failed` still pass. A code with any other word, such as
  `fire-bob-on-friday`, `cancer_found` or `kyle_login_failed`, is sent as
  the fixed fallback.
- **Breaking for filters on subagent names:** with content capture off, a
  subagent's kind is sent only when an agent provider defines it: Claude
  Code's `general-purpose`, `Explore`, `Plan`, `fork`, `claude`,
  `web-fetch`, `statusline-setup`, `output-style-setup`,
  `claude-code-guide` and `Bash`, and its bundled `code-review` and
  `security-review` skills; Codex's `default`, `explorer` and `worker`;
  OpenCode's `general` and `explore`; Gemini CLI's `codebase_investigator`;
  and Antigravity's `research`. Your own agents, plugin agents such as
  `sentry:seer`, other skills and kinds the model writes are sent as
  `subagent`.
- Sent-trace receipts expire 68 days after their trace was sent, counted on
  a clock that moves at most two days per daily prune and never back, at
  most 5,000 receipts per prune. A provider span that starts more than 60
  days before its trace was first seen, or more than a day after it would
  be sent, is not sent, and is counted as dropped once; the rest of the
  trace and its root still go. A report whose spans all started that long
  ago, of a trace nothing was sent of, is retired unsent but for a stand-in
  root.
- `bb sentry-traces status` shows `text withheld (unsafe to cut)`, and
  `--json` shows `stats.textWithheld`: how many values were sent with the
  withheld marker in place of their text. Marker text that a prompt or
  reply quotes is not counted.
- Kept open provider traces eligible to send new spans and their root after
  Sentry rejects a payload. Status counts only the unaccepted spans due
  in that send as dropped.
- Bounded the work to scrub and cut large captured text, including minified
  JSON and logs with authorization headers. When the end cannot be cut
  safely, the scrubber tries the start. If neither cut is safe, the span
  carries a fixed withholding marker.
- Honored backoff, including a longer `Retry-After`, for later turns when
  a retryable response fills the current turn's span checkpoint.
- **Breaking for queries by trace:** workflow runs and their workers now
  join the request trace under the launching tool call when it can be
  identified, or under the originating turn when the call is unclear,
  instead of a trace of their own. Existing runs keep their original
  placement.
- A workflow launched with bb's `bb_workflow_run` tool hangs under that call
  also when an agent reports the tool's MCP-prefixed name
  (`mcp__<server>__bb_workflow_run`).
- A sent workflow run keeps its placement after its entry is dropped: a
  receipt of where it went is kept for 30 days, so a worker turn that comes
  days later joins the same trace and the run is not sent again. A run
  pushed out by the 200-run cap keeps its receipt too. A worker of a run
  started more than 30 days ago, or before a receipt the 1,000-receipt cap
  dropped early, is exported as a thread of its own.
- A turn or workflow run sent part way names or withholds each model in its
  retry as its sent part did, whatever bb's catalog says by then.
- bb's model-catalog cache keeps at most 50 lists and drops those past their
  ten minutes.
- Spans out of time are counted as dropped also when the final send of an
  ended provider trace fails.
- A provider report whose spans all started too long ago now sends a root
  marked `bb.trace.state: "too_old"` for the turns already sent into its
  trace, instead of leaving them without one. A turn claimed under a span
  too old to send hangs under the root.
- With content capture on, a header or flag credential longer than 4,096
  characters (`Authorization`, key and token headers, `Cookie`, `curl -u`,
  `mysql -p`) is redacted whole; only its first 4,096 characters were.

## 0.5.0

- Fixed retries of provider traces and workflow runs resending spans from
  batches Sentry already accepted.
- Reported unaccepted spans due in a rejected send, spans left when a retry
  checkpoint fills, and spans left when an ended run reaches its retry
  limit as dropped.
- Kept a retried turn in the same trace when a background subagent
  completed between prompt acceptance and turn start.

- Fixed: here-strings, arithmetic shifts and missing heredoc delimiters
  no longer hide later commands in a trace. Quoted and punctuated heredoc
  delimiters match the closing line, so the body stays out of the chain.
- Fixed: a POSIX shell wrapper reports the commands in its script and
  any commands that follow it on the outer line.
- Fixed: shell punctuation in an argument array stays inside its argument
  when reading the command chain and its exit status.
- Fixed: names such as `constructor` are handled like other commands and
  subcommands, including when added through `commandPrograms`.
- Changed: delegation display text supplies only built-in agent kinds.
  Sentry filters for custom agent names inferred from display text now
  need to include `subagent`. Valid custom names from structured kind fields
  still appear as recorded.
- Prevented provider span content from overriding attributes or setting model
  call keys.
- Kept a receipt for finished provider traces so later turns cannot resend
  their root and spans after snapshot cleanup.
- Used the trace root for turns whose claimed parent span is missing from the
  latest provider snapshot.
- Kept other workflow runs eligible for placement when one lookup is refused
  or returns malformed data.
- Verified the run's call and child thread before placing a workflow worker.
- Checked provider report size before validation and capped `report_threads`
  calls at 16 MB. Split larger batches across calls.
- Rejected `__proto__` as a claim id before it could create an unreported claim.
- Accepted Sentry organization hostnames without a scheme and rejected reserved
  Sentry hostnames as organization slugs.
- Included the plain HTTP DSN warning in `status --json`.
- Rejected combining `--all` and `--turns` in `export`.
- Keep subagent turns out of the thread's turn count when an export resumes
  past their handoff. Later turns keep their indexes.
- Keep accepted prompts with their turn, including early accepts and steering.
  The first prompt sets the cause and requested model and determines trace
  ancestry and message links, even when bb accepted it before the turn started.
  With content capture on, steering is appended to the turn's scrubbed input.
- Keep calls with reused item IDs on their own turns.
- Preserve a failed subagent handoff and ignore late progress after the
  background agent finishes.
- Close items whose completion event still says they are pending.
- Save each accepted turn before sending the next. If storage is temporarily
  unavailable, retry the checkpoint before sending again. Reloads give an
  in-flight turn time to finish and save.
- Treat item types that match inherited object properties as tools.
- Fixed: each turn more than 12 causal steps from its request's root starts
  its own trace in either export order.
- Fixed: a long-running or quiet sender can still be found at the time it
  spawned or messaged a thread.
- Fixed: overlapping calls of the same rank are matched by their start time,
  so later completions cannot change the receiver's parent span.
- Fixed: a temporary failure to read a sender or its placement holds the
  receiving turn for up to 15 minutes. The plugin remembers any root chosen
  at the timeout.
- Changed: turning export off or excluding a project can leave missing
  spans in a request's trace, but no longer changes where its turns go.
- Changed: a parent with a spawn prompt already recorded can send its spans
  and usage before its child starts, when both will share the request trace.
- Fixed: messages accepted as steering no longer link to the turn they steered.
- Fixed: the recorded turn start decides the 24-hour wake-up window and
  whether a queued turn started inside a provider's trace.
- Fixed: spawn links can find children beyond the first page, with fewer
  reads for threads with many children.
- Fixed: spawn links target the child's first top-level turn even when
  its recent history only contains later turns.
- Fixed secret fragments appearing in cut text after redactions shortened it.
- Scrubbed structured keys and redacted entire credential fields and
  credential name/value records.
- Redacted credential pairs in escaped JSON and incomplete logs.
- Expanded redaction to more API tokens, code assignments, flags and headers.
- Redacted URL userinfo with raw slashes and at signs in database passwords.
- **Breaking change:** update filters and settings that depend on these labels.
  - Provider span names must be identifiers. Names with spaces or slashes
    use their operation. Span names, operations, pipelines, trace keys and
    workflow IDs no longer qualify as identifiers when they contain `@`,
    have a namespace starting with a digit (such as `host:8080`), or begin
    with `.` or `-`. Affected labels use a fallback or are omitted.
  - Unrecognized error codes such as `timeout`, `AbortError` and `http_500`
    become `error` on provider spans. Unrecognized turn error messages
    and model fallback reasons are omitted with content capture off.
  - Three-part model IDs require one of `hf.co/<vendor>/`,
    `openrouter/<vendor>/`, `groq/openai/`, `vercel/anthropic/` and
    `lmstudio/qwen/`. Fireworks account IDs are also supported. Unrecognized three- or
    four-part IDs, invalid tag or revision syntax, arbitrary bracket suffixes,
    known path roots and file extensions, IP addresses, and known secret
    shapes are dropped. A `[1m]`-style context suffix is stripped on export.
  - Reasoning levels must be plain IDs, so values such as `max:16k` are
    dropped. Invalid saved environments such as `prod@eu` are omitted from
    export even though `status` still shows the saved value.
  - Provider attribute strings must be identifiers with content capture off,
    except for model and reasoning fields, which have their own validators.
    All `bb.*` keys, `error.type`, `process.exit.code` and the newly
    reserved `gen_ai.*` keys are dropped from both provider maps. See
    [provider attribute rules](docs/trace-provider-contract.md#attributes).
    Attribute text with capture on and provider agent labels are scrubbed
    before cutting.
  - The decoded DSN public key must contain only ASCII letters and digits.
    DSN keys are scrubbed from send-failure messages.
- Counted HTTP 2xx responses with bodies over 64 KiB as rejected batches.
- Fixed: long numeric command names fall back to `other` without stalling bb.
- Sped up scrubbing of large plain-text output by examining the kept end plus
  surrounding context before cutting.
- Redacted credential arguments in arrays, credential `key`/value records,
  and unquoted credential fields in inline object literals.
- Changed: subagent kinds that resemble hostnames, IP addresses, filenames
  or hex IDs now use `subagent`. Update filters that used those labels.
- Honored `Retry-After`, retried HTTP 408 and 425, counted OTLP partial
  success and kept HTTP error messages valid Unicode.
- Fixed usage overcounts when cache splits appear or breakdown counters
  are corrected.
- Clamped invalid span end times to the start time.
- Document all emitted attributes and when content capture is required.
- Document the `link` command and `organization` setting in the bundled skill.
- Clarify that `test` sends a synthetic request trace and a small linked trace.
- Show how to install from stable release tags without editing the version range.
- Declare supported Node versions for development and typecheck against Node 22.
- Keep free-text agent names and ids from provider claims out of exported
  turns and workflow calls when content capture is off. Sentry may group
  affected turns under the agent id or bb provider instead.

## 0.4.0

- Changed: **one trace per request**, not one per turn. A turn a person
  starts is the root of a trace, and everything it causes joins that trace
  as child spans, so Sentry shows the whole request as one waterfall. The
  first turn of a thread that `bb thread spawn` started, and a turn that
  `bb thread tell` started in another thread, hang under the `execute_tool`
  span of the call that sent them (or under the sending turn when no call
  was running). A turn bb itself started, as when a child finishes and bb
  wakes its parent, hangs under the thread's latest earlier turn that bb
  did not start, when that turn began in the last 24 hours. Each thread is
  still its own conversation, and span ids are unchanged; a root turn keeps
  the trace id it had before. See
  [One trace per request](docs/how-it-works.md#one-trace-per-request).
- Changed: span links (`spawned_thread`, `spawn_origin`, `messaged_thread`,
  `message_origin`) are sent only where the two sides are in different
  traces, as when one is in a workflow run or a trace provider's trace.
  Inside one trace the parent and child relation replaces them.
- New on every span of a turn: `bb.turn.cause` (`user`, `spawn`, `message`
  or `system`) says what started the turn, and
  `bb.trace.root_thread_id` names the thread whose turn is the trace's
  root, so `bb.trace.root_thread_id:<id>` finds everything a thread's
  requests caused. Both are ids and fixed words, sent with content capture
  off too, and left out for turns in a workflow run or a trace provider's
  trace.
- Fixed: a turn another thread spawned or messaged was never tied to the
  call that sent it. The read of the sending thread asked bb for more than
  100 events at a time, which bb refuses, so the `spawn_origin` and
  `message_origin` links of 0.3.0 were silently left out.
- Note: a trace's duration is now a whole request, which can run for hours,
  and Sentry's token and cost totals for a trace cover every thread the
  request started. Turns sent before this version stay in their old traces,
  one per turn. A turn whose sender was not sent (its project is excluded,
  or it ended before sending was turned on) is a trace of its own, and a
  turn whose sender cannot be read waits up to 15 minutes before it is sent
  that way. See
  [Known limits](docs/limits.md).

## 0.3.0

- New: **View in Sentry** thread action in bb's thread menus (header menu,
  sidebar row menu, right-click menu, and customizable quick actions) opens
  the thread's conversation in Sentry when `organization` is set and the
  thread's project is not excluded.
- New: a thread that `bb thread spawn` started or `bb thread tell` messaged
  is linked to the call that did it, and that call to the turn it started,
  with OpenTelemetry span links. Sentry shows them in a span's Links
  section, named by their `sentry.link.type` (`spawned_thread`,
  `spawn_origin`, `messaged_thread`, `message_origin`); each opens the
  other thread's span in its trace. Links are left out for a thread whose
  project is not sent. A turn that spawned a thread waits up to 15 minutes
  for that thread to start, so its call can link to the thread's first turn.
  See [Threads that start or message other threads](docs/attributes.md#threads-that-start-or-message-other-threads).
- Changed: `bb.thread.parent_id` is on every span of a turn, not only the
  turn's own, so the `chat` spans with cost carry it: a parent's cost with
  its children's is the sum over
  `bb.thread.id:<id> OR bb.thread.parent_id:<id>`.
- New: `bb sentry-traces test` also sends the first turn of a made-up thread
  its tool call spawned, in a trace of its own, linked both ways.
- New on command spans: `bb.command.subcommand` says what a command asked
  its program to do, such as `git commit`, `npm install`, `npm run test`,
  `gh pr create` or `docker compose up`, so a dashboard can tell commits
  from status checks and tests from installs. Without content capture only
  words from fixed lists per program are sent; anything else is
  `<program> other`, and a project's own script names are never sent. See
  [Command subcommands](docs/attributes.md#command-subcommands). About 260
  programs have a list, across version control, package managers, build
  tools, clouds and AWS tools (`aws` with about 250 services, `sam`, `eb`,
  `copilot`, `aws-vault`, `localstack`, …), hosting and vendor CLIs
  (`cf`, `render`, `resend`, `sentry`, `circleci`, `glab`, `supabase`, …)
  and coding agents (`claude`, `codex`, `opencode`, `agy`, `cursor-agent`,
  …).
- New programs on the list: more coding agents (`agy`, `hermes`, `droid`,
  `kiro-cli`, `q`, Mistral's `vibe`, Moonshot's `kimi`, DeepSeek's `dsh`,
  Z.ai's `zcode`, MiniMax's `mmx` and `mcode`, ByteDance's `trae-cli`;
  `kimi`, `dsh`, `zcode`, `trae-cli`, `mmx` and `mcode` with subcommands),
  vendor CLIs (`cf`, `resend`, `circleci`, `bk`, `act`, `gt`, `jira`, `snyk`,
  `datadog-ci`, `neonctl`, `turso`, `pscale`, `shopify`, …), AWS tools
  (`eb`, `ecs-cli`, `rain`, `aws-vault`, `localstack`, `s5cmd`, `q`, …) and Linux and
  macOS system tools (`dd`, `nmcli`, `ufw`, `strace`, `gdb`, `lsblk`, …).
  These were `other` before.
- New on command spans: `bb.command.chain` lists every command of a line
  in order, each as its subcommand or program, such as
  `git add,git commit,git push`, without repeats and cut after 10 entries
  or 200 characters. See
  [Command chains](docs/attributes.md#command-chains).
- Changed: shell code is read through to the commands it runs, so
  `if [ -f x ]; then git pull; fi` reports `git` and
  `for f in *; do git add "$f"; done` reports `git`, where both were
  `other`. Conditions, `for` lists and `case` arms are never read for a
  program, and a test (`[ … ]`, `[[ … ]]`, `test`) before the command is
  skipped. With content capture, such a command's span is also named after
  that program, not `shell`.
- Changed: a `sleep` or `wait` before the command that matters is skipped
  like a printed label, so `sleep 30 && gh run view` reports `gh`, not
  `sleep`. A subshell's closing parenthesis no longer sticks to the word
  before it, so `(cd web && npm ci)` reads as `npm ci`, and `time (make
  test)` reports `make`.
- Changed: `python3` and `pip3` now report as `bb.command.program`
  `python` and `pip`, like other versioned names. Dashboards that group or
  filter by `python3` or `pip3` see those commands under `python` and `pip`
  from this version on.

## 0.2.1

- New: `bb sentry-traces link [thread-id]` prints the address of a thread's
  conversation in Sentry, where all its turns show. It needs the new
  `organization` setting (a slug such as `acme`, or the address of any page
  of the organization), which is never sent. `status` prints where the
  conversations list is, and `link` says when the plugin has no record of
  sending the thread, because sending is off, its project is not sent, or
  no turn of it has finished since.

## 0.2.0

- Ready for ACP token usage: when bb records an ACP agent's prompt usage
  (get-bb/bb#6968), its tokens are sent per turn like any other provider's,
  and Sentry prices them in place of the agent's own running cost. A total
  that leaves the cache out, as Antigravity may send, still counts the
  model's thinking in the output.
- New on the turn span: `bb.usage.reported` says whether the thread's agent
  reports tokens (`tokens`), only a running cost (`cost`), or nothing
  (`none`), so a dashboard can tell a turn that cost nothing from one whose
  cost Sentry never learned, as for Antigravity and Grok over ACP.
- Fixed: a context window reading of more tokens than the window holds, as
  Grok sends (the input it billed for the turn), no longer sends a
  `gen_ai.context.utilization` above 1 or its `bb.context.used`; only the
  window goes.
- The README is a shorter guide. Every span attribute, the command program
  list and example Sentry queries moved to `docs/attributes.md`.
- Fixed: with content capture off, an error code or fallback reason that was
  a token, a key, a host or a file name (`ghp_…`, `AKIA…`,
  `db01.prod.acme.com`) was sent as it was. Error codes may no longer hold a
  `.`; a trace provider's `errorType` follows the same rule.
- Fixed: a model given as a Windows or relative path (`C:/Users/…`,
  `home/me/…`) or naming a model file (`….gguf`) was sent as the model.
- Fixed: a trace provider's `trace.key`, `pipeline`, span `op` and
  `workflowRunId` were sent as written. Each is now sent only when it reads as
  an id, and a span name of more than three words, or holding a secret, gives
  way to its op.
- Fixed: when something failed part way through an export, turns Sentry had
  already taken were sent again. A turn that cannot be built is now skipped
  like one Sentry refuses.
- Fixed: a provider trace or workflow run Sentry could not take was tried
  again every minute without end. It now backs off as a thread does, stops
  the sweep, and is given up after 8 tries.
- Fixed: a command line with tens of thousands of heredocs could hold up bb's
  server for seconds.
- Fixed: a subagent's context window, model and model fallback, when its
  provider reports them on the subagent's own turn, replaced those of the
  turn that started it.
- The turn span says more about the provider's rate limit:
  `bb.rate_limit.kind`, `bb.rate_limit.overage_status`, and for the tightest
  window that is not allowed, `bb.rate_limit.window`,
  `bb.rate_limit.window_status` and `bb.rate_limit.resets_in_ms`. Each word
  is sent only when it reads as an id; a window's label is not sent.
- New setting `excludedProjects`: bb project ids whose threads are never
  sent. Taking a project off the list sends its turns that finish from then
  on, not those that finished while it was left out.
- The settings page has short labels with a line of help under each, and
  the content capture switch names everything it sends: thinking, error
  text, thread titles and branch names as well as prompts, replies and tool
  calls.
- A DSN that cannot send is refused when it is saved, instead of showing
  only as a needs-configuration notice. An environment name Sentry would not
  accept (spaces, slashes, `None`) is refused too.
- `bb sentry-traces status` lists the projects not sent.
- Fixed: the synthetic trace sent by `bb sentry-traces test` now matches
  real turn spans (`gen_ai.input.messages` on the first `chat` span,
  `bb.agent.role` on `invoke_agent` spans, and `gen_ai.response.model` on
  the root `invoke_agent` and `chat` spans).
- Fixed: a model name that is not a model id, such as the path of a local
  model file, was sent as written, with content capture off too. A requested
  model, a fallback model and one a trace provider names are now sent only
  when they read as a model id.
- Fixed: a workflow call's provider, model and reasoning level, Workflows'
  statuses and a worker's run and call ids were sent as written with content
  capture off. Each is now sent only when it reads as an id.
- Fixed: a retry was dropped for good when bb could not read its thread
  once, as while bb starts. It is dropped only when bb says the thread is
  gone.
- Fixed: on a thread with a very long history, the first turn sent of an
  agent that reports a cost and no tokens carried the cost of the whole
  thread, not its own.
- Fixed: `bb sentry-traces export` showed old turns as the newest for a
  thread longer than one read, and could put the thread's whole token total
  on one of them. It now reads the whole thread, and says so when a thread
  is too long even for that.
- Fixed: a provider trace that ended with no spans was sent no root, so the
  thread turns already sent into it had no parent in Sentry.
- Fixed: POSIX shell `#` comments in command lines are skipped instead of
  being read as a `#` program or hiding exit-code-1 programs such as `grep`
  and `rg` at the end of a line.
- Fixed: detached subagent turns no longer become the active turn, absorb
  thread-scoped events, capture later detached subagent turns, or skew a
  later top-level turn's startup span.
- Fixed: repeated `item/completed` events for the same reply or reasoning
  item no longer duplicate entries.
- Fixed: background subagent tasks whose follow-up progress or completion
  events omit `parentToolCallId` (or `taskType`) still finish their
  subagent span and record its token usage.
- Fixed: a trace provider's thread claim now strips call-scoped attributes
  before attribute count and size limits apply, and drops
  `gen_ai.request.reasoning.level` from shared trace and thread attributes so
  it cannot leak onto tools, waits or subagent runs (an individual provider
  span can still set it).
- Fixed: provider span content over 8,000 characters no longer rewrites its
  cut count on export when `captureContent` is on.
- Fixed: self-parenting and cyclic parent chains in a trace provider's
  snapshot now fall back to the root span while keeping descendants pointed at
  them.
- Fixed: placing a workflow run in a provider's trace now prefers a span
  matching its `workflowRunId` over an earlier span matching only its
  `workflowName`.
- Fixed: workflow call spans now strip context-window tags such as `[1m]`
  from `gen_ai.request.model`, and `bb.agent.id` / `bb.agent.name` are capped
  to a single 80-character line.
- Fixed: finite attribute numbers outside JavaScript's safe integer range
  (such as `1e19` or `1e25`) were serialized as OTLP `intValue`, causing
  Sentry to reject the batch. They are now serialized as `doubleValue`.
- Fixed: token usage that populates only `cacheReadInputTokens` or
  `cacheWriteInputTokens` with `cachedInputTokens: 0` was dropped as empty
  and missed by restart detection.
- Fixed: turns exported before a token total arrived or advanced, skipped
  turns during a long gap without new usage, and failed exports while usage
  was pending could lose `bb.usage.turns` counts or prematurely lock a
  usage baseline on a thread's first export.

- With `captureContent` on, the model's thinking is sent where the agent
  records it, as a reasoning item's text or its summary (Claude Code, Codex
  and some ACP agents do): each stretch of it goes on the `chat` span that
  thought it, as a `reasoning` part, scrubbed and capped like a reply, and
  on the `invoke_agent` span of a turn with no `chat` span. Sentry shows it
  as a collapsed row in the conversation. The sections of a summary keep a
  blank line between them. A `gen_ai.output.messages` value too long for one
  attribute drops thinking first, then its oldest replies, instead of being
  cut into invalid JSON. Nothing of it is kept or sent with `captureContent`
  off.
- A prompt whose JSON is too long for one attribute, because escaping
  doubled it, keeps its start and stays valid JSON in
  `gen_ai.input.messages` instead of being cut into invalid JSON.
- The prompt goes on the turn's first `chat` span, not its last. Sentry puts
  a user message where the span that carries it starts, so the prompt showed
  at the end of its turn in the conversation.
- With `captureContent` on, each message an agent writes during a turn goes
  on the `chat` span of the model request that wrote it, and the
  `invoke_agent` span's output is the turn's last message: its answer.
  Before, every message of the turn went on the last `chat` span and on the
  `invoke_agent` span, oldest first, so Sentry showed a turn's first
  progress note ("Looking at the logs first.") as its output.
- A command an agent calls completed is sent as failed when it exited with
  a code above 0. Grok reports every command that ran as completed, so its
  failed commands showed as successful and `bb.turn.tool_errors` stayed at
  0. Exit code 1 is still no failure when the line's last command is a
  program that answers with it (`grep`, `rg`, `diff`, `test`, `[`, `which`,
  `pgrep` and the like): `cat f | grep x` is not a failure,
  `grep x f && npm test` is.
- A call that failed and then completed no longer keeps `error.type`.
- `zgrep` is on the list of known programs.
- `bb.turn.sender`, `bb.thread.source_id` and `bb.rate_limit.status` are sent
  only when they read as an id, and a sender is taken from the first line of
  a prompt only when it reads as a thread id. Before, text typed there could
  be sent with `captureContent` off.
- The turn's dimensions and `bb.environment.provider` no longer accept a
  value with `@`, `.`, `:` or `#` in it, such as an address.
- `bb sentry-traces export --summary` says when the token usage it shows is
  the thread's whole total rather than what each turn sent.
- `bb.command.program` no longer names a wrapper's option value as the
  program: `timeout -s KILL 30 npm test` is `npm`, `sudo -u git ls` is `ls`,
  `npx -p typescript tsc` is `tsc`, and `python3 train.py -m git` is
  `python3`. `xargs -I {} rm {}` is `rm`.
- A script of the project is no longer taken for the built-in program it
  shares a common name with: `./scripts/test`, `bin/start` and
  `tools/install` are `other`. This applies to a short list of such names
  (`test`, `start`, `install`, `make`, and so on); where programs are
  installed (`/usr/bin/test`, `node_modules/.bin/next`) they are still
  named, as is every other program given by path (`./gradlew`, `bin/rails`)
  and any name added in `commandPrograms`.
- A command line's heredocs are now read in one pass, so a very long line
  made of unfinished ones cannot stall bb.
- A token total stored without its latest report, as an earlier version of
  this plugin stored it, is no longer read as started over, which could
  charge a turn with the thread's whole total once after an update.

- A turn bb starts without a prompt, such as Claude Code woken by its
  background agent finishing, is sent with the model Claude Code names in its
  context snapshot (also when that reading comes in after the turn ended), or
  else the model the thread last ran, instead of none, so Sentry can price its
  tokens. Before, those turns' usage cost nothing. A turn's requested model is
  never replaced.
- A thread's token total or OpenCode's running cost that started over (bb or
  the agent's session restarted) charges the next turn with all of it
  instead of dropping that turn's usage. A total that grew by less than its
  own latest report counts as started over too.
- The README says which agents report no usage (Grok, Antigravity), that
  Claude Code's subagent tokens are not in bb's total, and how Sentry prices
  what is sent.
- Each turn's `invoke_agent` span says which thread a fork came from
  (`bb.thread.source_id`), the environment provider's id
  (`bb.environment.provider`) and the workspace kind
  (`bb.environment.workspace_kind`). They are ids and enums only, and are left
  out on a bb that does not report them.
- Command spans carry `bb.command.program` and `bb.command.category`: the
  program a shell command ran (`git`, `npm`, `pytest`) and its category
  (`vcs`, `package`, `test`, and so on), read from the command line past
  setup, assignments and wrappers such as `npx` or `uv run`. With
  `captureContent` off only a name on the built-in list of well-known
  programs is sent, and `other` for anything else; nothing else of the
  command line is kept.
- New `commandPrograms` setting: program names to add to that list, each
  optionally with its own category (`deploy-tool:deploy`). Names that are not
  plain identifiers are refused.
- OpenCode commands, which start with a placeholder and send their command
  line in a later event, are now named after that command line.
- Every span of a turn now carries the turn's dimensions: `bb.turn.status`,
  `bb.turn.initiator`, `bb.turn.source`, `bb.permission_mode`,
  `bb.thread.origin`, `bb.thread.hidden`, `bb.service_tier`,
  `bb.environment.provider` and `bb.environment.workspace_kind`.
  `gen_ai.request.reasoning.level` is now on the turn's `chat` spans too, and
  never on a subagent's run. Sentry's widgets read one span at a time, so cost on a
  `chat` span can now be split by them. Values that are not a plain word are
  left out.
- The turn's `invoke_agent` span sums the turn up: `bb.turn.tool_calls`,
  `bb.turn.tool_errors`, `bb.turn.edits`, `bb.turn.commands`,
  `bb.turn.subagents`, `bb.turn.compactions`, `bb.turn.model_ms`,
  `bb.turn.tool_ms` and `bb.turn.wait_ms`. See the README for how parallel
  calls, background work and subagents count.
- `bb.agent.role` on every `invoke_agent` span: `turn` or `subagent`.
- The resource names bb's version (`service.version`) and how bb was
  installed (`bb.install_kind`), read once from bb.
- Context window usage now reaches Sentry. `bb.context.used_tokens`,
  `bb.context.window_tokens` and `bb.subagent.tokens` never did: Sentry's
  default data scrubbing drops an attribute with `token` in its key. They are
  now `bb.context.used`, Sentry's `gen_ai.context.window_size` and
  `bb.subagent.usage.total`, and a new `gen_ai.context.utilization` gives the
  fraction of the window used. The context attributes are on the turn's
  `invoke_agent` span and its last `chat` span. A test keeps every attribute
  name clear of the scrubbed words.
- Claude Code's context window reading, which comes in just after its turn
  ends, is no longer missed: an export waits up to 3 seconds for it when the
  turn has no reading yet.

## 0.1.0

First public release.

- Sends finished turns of bb threads to Sentry Agent Monitoring over Sentry's
  OTLP endpoint: `invoke_agent` spans per turn, `execute_tool` spans per call,
  subagent handoffs, inferred `chat` spans, and per-turn token usage.
- One Sentry conversation per thread (`gen_ai.conversation.id`).
- Works with every bb agent provider: Claude Code (including `delegation`
  subagents and forked Skills), Codex, Pi and ACP agents. Subagents are found
  by the shape of bb's events, not by tool names. Agents that report a cost
  but no tokens send their own cost (`gen_ai.cost.total_tokens`).
- Workflow runs exported as one trace per run, under their phases and calls,
  through bb's bundled Workflows plugin. With Workflows disabled, workers
  export as threads of their own.
- Trace provider contract (version 2): another plugin can group threads into
  one trace and name its agents by reporting them through this plugin's
  `report_threads` and `report_trace` RPC methods. This plugin calls no
  provider and names none. See
  [docs/trace-provider-contract.md](docs/trace-provider-contract.md).
- Off by default. Message content, including free-text errors, is a separate
  opt-in (`captureContent`) and is scrubbed for common secret shapes before it
  is cut and sent.
- Sends each turn once across restarts and retries. A turn that never ended
  is sent as interrupted; turning export off and on again sends nothing from
  the gap.
- `bb sentry-traces status`, `test` and `export` commands.
