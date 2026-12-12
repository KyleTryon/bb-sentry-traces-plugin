# What each span carries

This page lists the attributes the plugin puts on its spans, for building
Sentry dashboards, queries and alerts. For what leaves the machine with
content capture off, see [What is sent](privacy.md).

Each attribute below can be sent with content capture off when it applies,
unless its row says it needs content capture. The `test` command sends its
own fixed sample text regardless of the setting.

Values that come from bb as words (a status, a mode, an id) are sent only
when they read as a plain word; anything else is left out. The exceptions are
listed with their attribute.

No attribute this plugin names has `token`, `auth` or another word Sentry's
default data scrubbing looks for in a key, since Sentry would drop it.
Sentry's own `gen_ai.usage.*` token counts are exempt.

## Every request

| Attribute | Meaning |
| --- | --- |
| `service.name` | Always `bb`. |
| `service.version` | bb's version. Left out when bb does not say. |
| `bb.install_kind` | How bb was installed: `desktop`, `npm` or `source`. Left out when bb does not say. |
| `deployment.environment.name`, `deployment.environment`, `sentry.environment` | The `environment` setting when it is a valid environment identifier. |

## Span names and status

| Attribute | Meaning |
| --- | --- |
| `gen_ai.operation.name` | The operation Sentry uses for agent monitoring. This plugin sets `invoke_agent`, `chat`, `execute_tool` and `invoke_workflow`. |
| `sentry.op` | Sentry's span operation. Agent, model, tool and workflow run spans prefix their operation with `gen_ai.`. Other operations include `bb.wait`, `bb.startup`, `bb.compaction`, `bb.error`, `bb.workflow.call` and `bb.workflow.phase`. Trace providers can name their own operations. |
| `sentry.description` | The span's name where Sentry needs an explicit description, such as on waits and workflow phases. With content capture off it uses the same name as the span, such as `workflow.phase 1`. |
| `error.type` | A short error code, such as `turn_failed`, `workflow_failed` or `workflow_call_failed`. Trace providers can supply a short code on their failed spans, with `error` as the fallback. A code must read as one, as described in the [trace provider contract](trace-provider-contract.md). |
| `bb.inferred` | `true` when the plugin inferred model time or supplied a root span for a provider trace or deleted workflow run. |

## Every span of a turn

Every span of a turn carries what kind of turn it was, the `chat` span with
the turn's cost included. A dashboard widget can split cost, tokens or tool
calls by any of these without joining spans.

| Attribute | Meaning |
| --- | --- |
| `gen_ai.conversation.id`, `bb.thread.id` | The thread. Sentry groups a thread's turns into one conversation. |
| `bb.thread.title` | The scrubbed thread title. Only with content capture. |
| `bb.thread.parent_id` | The thread that is this one's parent, when it has one, such as the thread that spawned it. Also sent when the parent's project is not sent. |
| `bb.project.id`, `bb.provider.id` | The bb project, and the agent provider, such as `claude-code`. |
| `bb.turn.id`, `bb.turn.index` | The turn and its position among the thread's top-level turns. Subagent turns share their parent turn's index. |
| `bb.turn.status` | How the turn ended: `completed`, `failed`, `interrupted`, or `running` for a turn sent before it ended. |
| `bb.turn.initiator`, `bb.turn.source` | Who started the turn (`user`, `agent`, `system`) and how the prompt arrived (such as `spawn`). |
| `bb.turn.cause` | What started the turn, which decides where it is in its trace: `user` (a person; the root of its own trace), `spawn` or `message` (another thread's call sent its prompt, and the turn is in that turn's trace), `system` (bb started it, and it is in the trace of the thread's earlier turn), or `workflow` (a bb Workflows call ran it in a worker thread: it started before the call finished, and it is under that call). Left out for a turn in a trace provider's trace that is not a workflow worker's, and for a turn typed into a worker thread after its call finished. See [threads that start or message other threads](#threads-that-start-or-message-other-threads). |
| `bb.trace.root_thread_id` | The thread whose turn is the root of the trace: the thread's own id for a root turn. Also on workflow spans and worker turns when the run joins a request trace. Omitted in standalone workflow and provider traces. |
| `bb.permission_mode` | The permission mode the turn ran with. |
| `bb.service_tier` | The service tier the turn was requested with. |
| `bb.thread.origin`, `bb.thread.hidden` | How the thread came to be, and whether it is hidden. |
| `bb.environment.provider`, `bb.environment.workspace_kind` | The environment provider's id (a local checkout, a container, a cloud or custom provider; `custom` when the id is not a plain word), and the workspace kind: `managed-worktree`, `unmanaged-worktree` or `other`. |

## The turn's own span

The turn's `invoke_agent` span also says where and how it ran.

| Attribute | Meaning |
| --- | --- |
| `bb.agent.role` | `turn` on the turn's own span, `subagent` on a subagent's run. Every `invoke_agent` span has one, so a widget can count turns with `bb.agent.role:turn`. |
| `gen_ai.agent.name` | The agent on an agent run, chat or tool call. Uses the claimed agent's name, then its id, then the bb provider or `bb-agent`. Claim fields must be identifiers with content capture off. Subagents use their kind or `subagent`; with content capture off, only a kind an agent provider defines (see [privacy](privacy.md#with-content-capture-off)). |
| `gen_ai.request.model` | The model the turn was requested with, as requested (`openrouter/anthropic/claude-opus-5-5`), without a context-window suffix such as `[1m]`. Sent only when bb's model catalog lists it, the `modelIds` setting names it, or it reads as a model id; see [which model names are sent](privacy.md#model-names). |
| `gen_ai.response.model` | The model that answered, by the name Sentry prices it under: the last part of the id (`claude-opus-5-5`), without a leading `~`, `[1m]` or a routing-only suffix (`:nitro`, `:floor`, `:online`, `:exacto`, `:thinking`). `:free`, `:batch`, `:tee` and `:extended` stay: they are priced on their own. After a mid-turn fallback, the fallback model. For an alias such as `opus`, the model the provider reported running at the end of that model request (or its first report). An `id=name` entry of the `modelIds` setting gives the name. |
| `gen_ai.provider.name` | Who the request went to, in OpenTelemetry's names: the gateway or provider the model was routed through (bb's catalog says, or the id's first part: `openrouter`, `zai-coding-plan`), then the model's family (`claude` is `anthropic`), then the bb provider: `claude-code` is `anthropic`, `codex` is `openai`, and any other provider id is sent as written when it is a plain identifier. Slugs with an OpenTelemetry name use it (`mistralai` is `mistral`, `x-ai` is `x_ai`, `bedrock` is `aws.bedrock`); other gateways are sent as their own slug. Sent with a withheld model too, as it names no model. |
| `bb.model.withheld` | `true` when a model was named but nothing vouched for it. When it was the requested model, neither model attribute is sent and the `chat` span is named `chat unknown`. When only the model a provider fell back to mid-turn was withheld, `gen_ai.request.model` is still sent, and the spans from the fallback on carry the flag and no `gen_ai.response.model`. Only `true`: never the name, a part of it or a hash. Also on workflow call spans and on a trace provider's spans whose model was withheld. |
| `gen_ai.request.reasoning.level` | The requested reasoning level when it reads as a plain id, on the turn's `invoke_agent` and `chat` spans and on workflow calls that report it. |
| `gen_ai.input.messages` | The scrubbed prompt and accepted steering. The turn's own span carries all of them, in order. Each `chat` span carries the ones the agent took in during it: the prompt on the first, and a message accepted mid-turn on the `chat` span running when it was accepted, or else the next one. Only with content capture on exported turns. |
| `gen_ai.output.messages` | The scrubbed answer on the turn's own span, and replies and thinking on the `chat` spans that produced them. Only with content capture on exported turns. |
| `bb.model_fallback.reason` | Why the provider fell back to another model mid-turn. A short code, or nothing, without content capture. |
| `bb.environment.id`, `bb.environment.worktree`, `bb.host.id` | The environment and machine. |
| `bb.environment.branch` | The branch. Only with content capture, because bb names branches after the thread's title. |
| `bb.thread.owner_id` | The thread this one's life is tied to. |
| `bb.thread.origin_plugin` | The plugin that started the thread. |
| `bb.thread.source_id` | The thread a fork came from. |
| `bb.turn.sender` | The thread that sent the prompt, when another thread did. |
| `bb.turn.running` | `true` on a turn sent before it ended. |

### Turn totals

The turn's own span also sums the turn up, so a widget over
`bb.agent.role:turn` spans counts each turn once. They are plain counts and
milliseconds. None uses a `gen_ai.usage.*` or `gen_ai.cost.*` name, which
Sentry adds up across a trace.

| Attribute | Meaning |
| --- | --- |
| `bb.turn.tool_calls` | Every `execute_tool` span of the turn except subagent handoffs: the turn's agent's calls, the calls its subagents made, and work left running in the background. |
| `bb.turn.tool_errors` | Those calls that failed. An interrupted call is not an error. A command that exited with a code above 0 failed, even when its agent called it completed, except exit code 1 when the line's last command is a program that answers with it (`grep`, `diff`, `test`). An agent that marks such a command failed itself is taken at its word, so agents can differ there. |
| `bb.turn.edits`, `bb.turn.commands` | Those calls that edited a file, or ran a command. |
| `bb.turn.subagents`, `bb.turn.compactions` | Subagent runs started, and context compactions. |
| `bb.turn.model_ms` | The model's own time: the sum of the turn's `chat` spans. A turn with no model time of its own still gets one `chat` span, spanning the turn, to carry its usage; it counts as none. |
| `bb.turn.tool_ms` | Wall-clock time the turn's agent spent in tool calls. Calls that run in parallel count once. |
| `bb.turn.wait_ms` | Wall-clock time the turn waited on the user, such as for a permission or a question. An agent that asks and keeps working (Codex can) waits only from when the last call it started or text it wrote after asking ended; the `wait` span still covers the whole time the question was open. |
| `bb.usage.turns` | On the turn that carries token usage for more than one turn: how many it covers. |

The three times never overlap and never add up to more than the turn: where
two things happen at once, waiting counts before tools, and tools before the
model. Background work and a subagent's own calls run alongside the agent, so
they count in `bb.turn.tool_calls` but not in `bb.turn.tool_ms`. The time the
agent spends waiting on a subagent is in none of the three, including a
question or permission prompt the subagent itself waits on.

### Rate limits and context window

| Attribute | Meaning |
| --- | --- |
| `bb.rate_limit.status` | The provider's rate limit status during the turn. |
| `bb.rate_limit.kind`, `bb.rate_limit.overage_status` | What the limit is (`subscription-window`, `credits`, `spend-control`), and whether the provider lets usage run over it. |
| `bb.rate_limit.window`, `bb.rate_limit.window_status`, `bb.rate_limit.resets_in_ms` | The tightest limit window that is not `allowed` (blocked before warning, then the soonest reset): the provider's key for it, such as `five_hour`, its status, and the milliseconds from the provider's report until it resets. Unset while every window is allowed. |
| `bb.context.used`, `gen_ai.context.window_size`, `gen_ai.context.utilization` | How full the context window got by the turn's end: the tokens in it, the model's window in tokens, and the fraction used (1 is full). Also on the turn's last `chat` span. A reading of more tokens than the window holds, as Grok sends (the input it billed for the turn, every model call added up), says nothing about how full the context is: only the window is sent. |
| `bb.usage.reported` | What the thread's agent reports of its usage: `tokens`, `cost` (a running cost and no tokens, as OpenCode), or `none` (as Antigravity and Grok over ACP). A turn with `none` has no cost in Sentry because it was never reported, not because it cost nothing. |

Each value is the latest the provider reported during the turn. A provider
that reports no rate limits to bb, as most ACP agents do, sends none. bb
reports no share of a rate limit window used, so none is sent. A window's
label (the provider's display text) is never sent.

Claude Code reports a turn's context window just after the turn ends, so an
export waits up to 3 seconds for it when the turn has none yet.

Some queries over `bb.agent.role:turn` spans:

| To see | Query |
| --- | --- |
| Turns that ran into a limit | `bb.rate_limit.window_status:[warning,blocked]`, grouped by `bb.rate_limit.window` |
| Turns a limit stopped | `bb.rate_limit.window_status:blocked` |
| How long until a window resets | min of `bb.rate_limit.resets_in_ms` |
| How full the context gets | p95 of `gen_ai.context.utilization`, grouped by `gen_ai.response.model` |
| Turns whose cost Sentry never learned | `bb.usage.reported:none`, grouped by `bb.provider.id` |

## Model time

`chat <model>` spans are the model's time between calls, inferred from the
gaps between events. One `chat` span of each turn carries its reported usage
or cost, so Sentry counts it once.

| Attribute | Meaning |
| --- | --- |
| `bb.phases` | What the model was doing in that time: `model`, `thinking`, `writing`. |
| `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.usage.total_tokens` | The turn's input, output and total token counts. |
| `gen_ai.usage.cache_read.input_tokens`, `gen_ai.usage.cache_creation.input_tokens` | The input tokens read from or written to the cache. Omitted when zero. |
| `gen_ai.usage.reasoning.output_tokens` | The turn's reasoning tokens, when reported and above zero. |
| `gen_ai.cost.total_tokens` | The cost in USD reported by an agent that sends cost without token counts. |

## Tool calls

Every call is an `execute_tool <tool>` span, named by the tool's own name
(`shell`, `Read`, `mcp__docs__search`). A tool name that is not a plain
identifier is sent as `tool`.

| Attribute | Meaning |
| --- | --- |
| `gen_ai.tool.name`, `gen_ai.tool.call.id` | The tool, and bb's id for the call. |
| `gen_ai.tool.call.arguments`, `gen_ai.tool.call.result` | The scrubbed arguments and result of a tool call. Only with content capture. |
| `bb.span.kind`, `bb.span.status` | What the call was (`command`, `tool`, `read`, `edit`, `search`, …) and how it ended. A failed subagent handoff keeps its failure even if its background task completes. |
| `bb.span.detail` | A scrubbed detail from the event, such as a command line or file name. Only with content capture. |
| `bb.span.background` | `true` on calls or subagent runs that ran in the background. |
| `process.exit.code` | A command's exit code. |
| `bb.command.program`, `bb.command.category` | For a command, the program it ran. See [Command programs](#command-programs). |
| `bb.command.subcommand` | For a command, what it asked its program to do, such as `git commit`. See [Command subcommands](#command-subcommands). |
| `bb.command.chain` | For a command, every command its line runs, in order, such as `git add,git commit,git push`. See [Command chains](#command-chains). |
| `bb.span.running` | `true` on background work still running when its turn ended, closed at the turn's end. |
| `bb.span.untimed` | `true` on a call bb saw only finish, or saw start and finish at the same moment, as Codex reports web searches and some commands: its 0 ms length is unknown, not instant. |

### Command programs

Every command span is `execute_tool shell`. To tell which programs are slow
or failing, command spans also carry `bb.command.program` and
`bb.command.category`:

| Category | Programs, for example |
| --- | --- |
| `vcs` | `git`, `gh`, `glab`, `jj`, `hg`, `svn` |
| `package` | `npm`, `pnpm`, `yarn`, `bun`, `npx`, `pip`, `uv`, `poetry`, `cargo`, `go`, `gem`, `brew`, `apt-get`, `mvn`, `gradle`, `dotnet` |
| `runtime` | `node`, `python`, `ruby`, `php`, `perl`, `java`, `deno`, `tsx` |
| `build` | `make`, `cmake`, `bazel`, `tsc`, `vite`, `webpack`, `esbuild`, `turbo`, `xcodebuild`, `gcc`, `clang`, `rustc` |
| `test` | `jest`, `vitest`, `pytest`, `mocha`, `playwright`, `cypress`, `rspec`, `phpunit` |
| `lint` | `eslint`, `prettier`, `biome`, `ruff`, `black`, `mypy`, `pyright`, `shellcheck`, `knip` |
| `search` | `rg`, `grep`, `find`, `fd`, `ag`, `fzf` |
| `file` | `ls`, `cat`, `head`, `sed`, `awk`, `cp`, `mv`, `rm`, `mkdir`, `diff`, `tar`, `jq` |
| `network` | `curl`, `wget`, `ssh`, `rsync`, `dig`, `psql` |
| `cloud` | `docker`, `podman`, `kubectl`, `helm`, `terraform`, `aws`, `gcloud`, `az`, `vercel`, `wrangler` |
| `system` | `ps`, `kill`, `env`, `which`, `echo`, `sleep`, `open`, `osascript`, `launchctl`, `sudo` |
| `shell` | `bash`, `sh`, `zsh`, `fish` |
| `agent` | `bb`, `sentry`, `claude`, `codex`, `gemini`, `grok`, `vibe`, `kiro-cli`, `qwen`, `kimi`, `dsh`, `mcode`, `opencode`, `agy`, `cursor-agent`, `droid` |

The full list is in
[src/core/trace/programs.ts](../src/core/trace/programs.ts). The program is
the first command that matters on the line, past `cd dir &&`, `VAR=value`,
a printed label, a `sleep` or `wait`, and the shell a provider wrapped it
in. Every simple command of a line counts, whether `&&`, `||`, `;`, `|`, a
background `&` or a subshell's parentheses separate them:
`npm run dev & sleep 5 && curl …` is `npm`, `sleep 30 && gh run view` is
`gh`, and `(cd web && npm ci) && npm test` is `npm`. A test (`[ -f x ]`,
`[[ … ]]`, `test`) is skipped like a label.

A command supplied as an argument array is read as a single invocation.
Shell operators inside an argument stay part of that argument. For a POSIX
shell wrapper such as `bash -c`, the script argument is parsed as shell
source. A string such as `bash -c 'git status' && git push` contributes
commands from the script and from the rest of the outer line.

Heredoc bodies are skipped up to the exact closing delimiter. The opening
delimiter can be quoted or contain punctuation. With `<<-`, leading tabs
are ignored on the closing line. Parsing resumes on the next line for a
missing delimiter. Here-strings (`<<<`) and arithmetic shifts inside
`((…))` or `$((…))` open no heredoc.

Shell code is read through to the commands it runs:
`if [ -f x ]; then git pull; fi` is `git`, and
`for f in *; do git add "$f"; done` is `git`, as are a `while`, `until`
or `select` body, an `else` branch, and the body of a function the line
defines (`deploy() { git push; }`). A condition (`if git diff --quiet`,
`while read -r f`) and a `for` list are never read for a program: they say
when the line runs something, and a list may hold paths. Everything between
`case` and `esac` is left out, as a pattern such as `git)` reads like a
command. A construct that never closes (`if git pull` alone) leaves out the
rest of the line, so such a line is `other`. A wrapper such as
`npx`, `pnpm exec`, `uv run`, `python -m`, `sudo`, `env` or `timeout` is
looked through to the program it runs when that one is on the list. Paths
and Windows extensions are dropped, and a versioned name such as
`python3`, `python3.12` or `pip3` reports as `python` or `pip`.

With content capture off, only a name on the list (or in the
`commandPrograms` setting) is sent; any other program, a script path such as
`./deploy.sh`, and a shell loop are `other`. Nothing else of the command line
is kept. With content capture on, a program not on the list is sent by its
file name when that is a plain identifier, with category `other`.

### Command subcommands

The program alone does not tell a commit from a status check, or tests from
an install. For programs with well-known subcommands, command spans also
carry `bb.command.subcommand`: the program and its subcommand, such as
`git commit`, `npm install`, `cargo test` or `docker run`, and for a few
subcommands that group others, a third word, such as `gh pr create`,
`git stash pop`, `docker compose up`, `go mod tidy` or `kubectl rollout
restart`. The value starts with the program so that grouping by it alone
reads well: `run` means different things to `npm`, `cargo`, `docker` and
`gh`.

About 260 programs have a list. For example:

| Kind | Programs | Values, for example |
| --- | --- | --- |
| Version control | `git`, `gh`, `glab`, `jj`, `hg`, `svn`, `sl`, `gt`, `git-lfs` | `git commit`, `git stash pop`, `gh pr create`, `gh run watch`, `glab mr create`, `jj git push`, `gt submit` |
| JavaScript | `npm`, `pnpm`, `yarn`, `bun`, `deno`, `corepack`, `volta`, `nvm`, `fnm` | `npm install`, `npm run test`, `pnpm lint`, `deno task dev`, `nvm use` |
| Python, Ruby, PHP | `pip`, `pipx`, `uv`, `poetry`, `pdm`, `hatch`, `conda`, `gem`, `bundle`, `composer`, `rails`, `django-admin` | `pip install`, `uv pip install`, `poetry add`, `bundle exec`, `rails generate` |
| Compiled languages | `cargo`, `rustup`, `go`, `dotnet`, `mvn`, `gradle`, `gradlew`, `sbt`, `swift`, `mix`, `cabal`, `stack`, `dart`, `flutter` | `cargo clippy`, `go mod tidy`, `dotnet add package`, `mvn clean`, `gradlew assembleDebug`, `flutter build apk` |
| Build and frameworks | `make`, `just`, `task`, `bazel`, `turbo`, `nx`, `ng`, `next`, `vite`, `astro`, `expo`, `prisma`, `xcrun` | `make test`, `turbo run build`, `next build`, `prisma migrate dev`, `xcrun simctl boot` |
| Tests and linters | `vitest`, `playwright`, `cypress`, `ruff`, `biome`, `golangci-lint`, `pre-commit`, `semgrep`, `trivy`, `snyk` | `playwright test`, `ruff check`, `pre-commit run`, `snyk test` |
| Containers and clusters | `docker`, `podman`, `nerdctl`, `kubectl`, `helm`, `kind`, `minikube`, `k3d`, `argocd`, `skaffold` | `docker compose up`, `kubectl rollout restart`, `helm repo update`, `kind create cluster` |
| Cloud and infrastructure | `aws`, `gcloud`, `az`, `terraform`, `tofu`, `pulumi`, `vault` | `aws s3 cp`, `aws sts get-caller-identity`, `gcloud run deploy`, `az aks get-credentials`, `terraform plan` |
| AWS tools | `aws` (about 250 services), `awslocal`, `sam`, `cdk`, `eb`, `copilot`, `amplify`, `eksctl`, `ecs-cli`, `rain`, `cfn-guard`, `chalice`, `aws-vault`, `saml2aws`, `granted`, `localstack`, `s5cmd`, `q` | `aws bedrock-runtime converse`, `sam deploy`, `eb deploy`, `copilot svc deploy`, `aws-vault exec` |
| Hosting and vendor CLIs | `cf` (Cloudflare and Cloud Foundry), `render`, `resend`, `vercel`, `netlify`, `wrangler`, `fly`, `heroku`, `firebase`, `supabase`, `sentry`, `sentry-cli`, `circleci`, `bk`, `stripe`, `op`, `jira`, `datadog-ci`, `neonctl`, `turso`, `shopify` | `cf workers deployments`, `render deploys create`, `resend emails send`, `supabase db push`, `sentry issue view`, `sentry-cli sourcemaps upload`, `circleci config validate` |
| Coding agents | `bb`, `claude`, `codex`, `gemini`, `qwen`, `mmx`, `mcode`, `opencode`, `agy`, `cursor-agent`, `copilot`, `droid`, `grok`, `goose`, `ollama` | `bb thread tell`, `claude mcp add`, `codex exec`, `opencode run`, `ollama pull` |
| System | `brew`, `apt`, `apt-get`, `dnf`, `apk`, `systemctl`, `launchctl`, `ip`, `nmcli`, `ufw`, `tmux`, `security` | `brew install`, `apt-get install`, `systemctl restart`, `ip address`, `tmux new-session` |

Common Unix commands such as `ls`, `grep`, `sed`, `cat`, `find` or `dd` have
no subcommands: the word after them is a path, a pattern or an option, so
they carry `bb.command.program` (category `file`, `search` or `system`) and
no `bb.command.subcommand`.

Common script and target names are `test`, `build`, `lint`, `dev`, `check`,
`typecheck`, `format`, `start`, `clean`, `e2e`, `coverage`, `deploy` and a
few more. Aliases report as the subcommand they stand for: `npm i` is
`npm install`, `cargo t` is `cargo test`. The full lists are in
[src/core/trace/subcommands.ts](../src/core/trace/subcommands.ts).

The subcommand is read from the same command as the program, through the
same wrappers (`sudo`, `timeout`, `python -m pip`, a shell a provider
wrapped it in), and past the program's global options: `git -C dir -c k=v
commit` is `git commit`, `docker --context x compose -f f.yml up` is
`docker compose up`, `cargo +nightly build` is `cargo build`.

With content capture off, only words from these fixed lists are sent:

- A subcommand not on the program's list is `<program> other`, such as
  `git other` for a git alias, or `pnpm other` for a script run by its name.
- A second word not on its subcommand's list is left off: `npm run
  my-script` is `npm run`, and `gh pr frobnicate` is `gh pr`. A project's
  own script or target name is never sent.
- A program without a list (`ls`, `python`, a program added in the
  `commandPrograms` setting), a line that gives no subcommand
  (`git --version`) and a line that runs only shell code send no
  `bb.command.subcommand`.

With content capture on, a word not on a list is sent as it is when it is a
plain word without a path that is not shaped like a secret, such as
`npm run test:unit`. The `commandPrograms` setting adds programs, not
subcommands.

### Command chains

`bb.command.subcommand` is the one command that matters on a line. To see
everything a chained line does, command spans also carry
`bb.command.chain`: each command of the line, in order, as its
`bb.command.subcommand` value or, for a program without subcommands, its
`bb.command.program` value, joined by commas.

| Command line | `bb.command.chain` |
| --- | --- |
| `git add -A && git commit -m "…" && git push` | `git add,git commit,git push` |
| `cd app && npm ci && npm test` | `npm ci,npm test` |
| `git diff \| head -50` | `git diff,head` |
| `npm run dev & sleep 5 && curl localhost:3000` | `npm run dev,sleep,curl` |
| `for f in *; do git add "$f"; done; git commit -m x` | `git add,git commit` |
| `./deploy.sh && git push` | `other,git push` |

- It holds the same words as the other two attributes, under the same rules
  with and without content capture: nothing else of the line.
- Setup (`cd`, `export`, `mkdir`, `cat > file`, `tee`), printed labels
  (`echo`, `printf`) and tests (`[ … ]`, `test`) are left out. A wait
  (`sleep`, `wait`) stays: it is time the line spent. Conditions, `for`
  lists and `case` arms are left out as for the program.
- A command that repeats an earlier entry is left out, so a step that runs
  in a loop or twice on a line shows once, and the same steps group the same
  way however often they run. The order is the order of first appearance.
- It stops after 10 entries or 200 characters with a last `…` entry, and
  looks at the first 1,000 commands of a line.
- A line with nothing left (`cd /tmp`, `echo hi`) sends no
  `bb.command.chain`.

To find every line that pushed, filter on `bb.command.chain` containing
`git push`; to group by what lines do as a whole, group by it.

## Subagents

A subagent shows as a handoff: the `execute_tool` span of the call that
started it (`Agent`, or the tool itself, such as `Skill`) records the handoff,
with the subagent's own `invoke_agent <kind>` span and its tool calls nested
under it.

A subagent is named by its kind when bb records one in a structured field.
Kinds containing dots, `localhost`, IP addresses, UUIDs and hex IDs of
eight or more characters use `subagent`.
A delegation that only has display text can supply a built-in kind such as
`Explore` or `general-purpose`. Other display labels use `subagent`.

| Attribute | Meaning |
| --- | --- |
| `gen_ai.transfer.target.name`, `gen_ai.transfer.mode` | The subagent's name and the handoff mode, `return_to_caller`, on the call that started it. |
| `bb.subagent.usage.total` | The tokens the subagent used, when its agent reports them. |

## Threads that start or message other threads

A thread that runs `bb thread spawn` or `bb thread tell` starts a turn of
another thread. That thread is a conversation of its own, but the turn goes
in the same trace, as a child span: one request is
[one trace](how-it-works.md#one-trace-per-request).

| `bb.turn.cause` | The turn | Its trace | Its `invoke_agent` span's parent |
| --- | --- | --- | --- |
| `user` | Any turn the rows below do not cover | A new one, with the turn as its root | None |
| `spawn` | The first turn of a thread another thread's call spawned | The trace of the turn that spawned it | The `execute_tool` span of the call that spawned it |
| `message` | A turn another thread's message started | The trace of the turn that sent it | The `execute_tool` span of the call that sent it |
| `system` | A turn bb itself started (`bb.turn.initiator: system`), as when a child finishes and bb wakes its parent | The trace of the thread's latest earlier turn that bb did not start | That turn's `invoke_agent` span |
| `workflow` | A turn of a worker thread that started while its bb Workflows call ran | The workflow run's trace, or the trace of the request that launched the run | The `workflow.call` span of its call |

The call is the one running in the other thread when the thread was created
or the message sent. A `bb thread` command ranks first, then another `bb`
command, then any other call. Among equally ranked calls the one that
started most recently wins. When no call was running, the parent is the
sending turn's `invoke_agent` span. A turn bb started with no prompt of its
own, as when a background agent finishes, counts as `system`.

A turn that has no trace to join is the root of a trace of its own, and
keeps its `bb.turn.cause`; its `bb.trace.root_thread_id` is then its own
thread. That is a `system` turn whose earlier turn started more than 24
hours before, or that has none, and a `spawn` or `message` turn whose
sender is in a workflow run or a trace provider's trace. A turn also starts
its own trace beyond 12 causal steps or after a temporary placement failure
outlasts the 15-minute wait. Export settings and limits can leave the root
or other spans missing without changing the trace ID.

`bb.trace.root_thread_id` is the same on every turn of a trace, however
deep, so `bb.trace.root_thread_id:<thread id>` finds every span the
thread's requests caused, and the sum of `gen_ai.cost.total_tokens` over it
is what they cost. `bb.thread.parent_id:<thread id>` finds a thread's
children, one level down. Workflow worker turns in a request trace share
its `bb.trace.root_thread_id` and carry `bb.turn.cause: workflow`, as do
the worker turns of a standalone run. Standalone workflow runs omit
`bb.trace.root_thread_id`, and provider traces omit both attributes.

A turn that spawned a thread can wait for its first turn to start, up to
15 minutes after the thread was created. It waits if it is in a workflow
or provider trace or if the child has no recorded request yet. Later turns
can be sent meanwhile, and the thread's usage waits with the spawning turn.

### Links across traces

Where the two sides are in different traces, they are joined by
OpenTelemetry span links instead. Sentry shows them in a span's **Links**
section, named after the link's type (`spawned_thread.trace_id`,
`spawned_thread.span_id`), and each id opens the other span in its trace:

| Span | Links to | `sentry.link.type` |
| --- | --- | --- |
| The `execute_tool` call that spawned a thread | That thread's first turn (`invoke_agent`) | `spawned_thread` |
| The turn a spawn started | The call that spawned it | `spawn_origin` |
| The `execute_tool` call that messaged a thread | The turn the message started | `messaged_thread` |
| The turn a message started | The call that sent it | `message_origin` |

The two sides can be in different traces when one of them is in a workflow
or provider trace, or when a deep chain splits. A call already sent when
the child starts cannot gain a new link. Inside one trace the parent and
child relation replaces the link.

| Attribute | Meaning |
| --- | --- |
| `sentry.link.type` | The relationship between the two spans, from the table above. The only attribute a span link carries. |

`message_origin` is Sentry's own type for the span that sent the message
this one handles; the others are this plugin's. Each link is marked sampled.
The other thread's id is on the linked span itself, as `bb.thread.id`.

A message is found from the sending side when it went to one of its
children or its parent. Only the first prompt of a turn counts. A link is
left out if its target cannot be placed. If export settings or limits skip
that turn, the linked span can be missing in Sentry. Sentry does not search
or group by links.

## Workflow runs and trace providers

These attributes describe [workflow runs](how-it-works.md#workflow-runs) and
the traces that [trace providers](how-it-works.md#trace-providers) report.
Providers can also supply their own keys under the
[trace provider contract](trace-provider-contract.md).

| Attribute | Meaning |
| --- | --- |
| `bb.workflow.run_id`, `bb.workflow.name`, `bb.workflow.origin_thread_id` | The run, the workflow, and the thread that started it. |
| `gen_ai.pipeline.name` | The workflow name in a standalone or request trace, or the pipeline name a trace provider supplies. |
| `bb.workflow.status` | The run status, or `deleted` on a stand-in root for a run Workflows no longer has. |
| `bb.workflow.call_id`, `bb.workflow.call.index` | The workflow call's id and index in the run. |
| `bb.workflow.call.status` | The status of a workflow call. |
| `bb.workflow.call.cached` | `true` when a call replayed an earlier result. |
| `bb.workflow.call.thread_id` | The worker thread a call started, when it has one. |
| `bb.workflow.call.provider_retries`, `bb.workflow.call.repairs` | The call's provider retry and repair attempt counts. Omitted when zero. |
| `bb.workflow.phase` | The scrubbed phase name recorded on a workflow call. Only with content capture. |
| `bb.workflow.phase.index` | The zero-based phase index, on the phase span and its calls. |
| `bb.workflow.phase.calls` | The number of calls in a phase, on its phase span. |
| `bb.agent.id` | The agent id supplied by a trace provider for a thread, also on its workflow call when available. Sent with capture off only when it is a plain id that does not look like a secret. With capture on, scrubbed and kept to one short line. |
| `bb.agent.name` | The agent name supplied by a trace provider, on the workflow call for that agent's thread. Sent with capture off only when it is an identifier that does not look like a secret. With capture on, scrubbed and kept to one short line. |
| `bb.trace.provider`, `bb.trace.key` | The provider and the trace key it reported. The key is only sent when it meets the [identifier rules](trace-provider-contract.md#attributes). |
| `bb.trace.state` | `open` when a provider trace aged out while still open, `deleted` when its provider no longer has it, or `too_old` when every span it reported started too long ago to send. On the root span. |

## Test traces

| Attribute | Meaning |
| --- | --- |
| `bb.synthetic` | `true` on every span sent by `bb sentry-traces test`, regardless of the content capture setting. |
