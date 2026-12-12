# What is sent

What leaves your machine, with the `captureContent` setting off and on, and
how content is scrubbed before it goes. [What each span carries](attributes.md)
lists every attribute.

## With content capture off

With `captureContent` off (the default), a span carries only:

- the tool's own name (`shell`, `Read`, `mcp__docs__search`). Tools can
  use qualified names such as `sentry:seer`. Each part after a colon
  starts with a letter or underscore. Free-text names use `tool`.
- for a subagent, only a kind that an agent provider defines: Claude
  Code's `general-purpose`, `Explore`, `Plan`, `fork`, `claude`,
  `web-fetch`, `statusline-setup`, `output-style-setup`,
  `claude-code-guide` and `Bash`, and its bundled `code-review` and
  `security-review` skills; Codex's `default`, `explorer` and `worker`;
  OpenCode's `general` and `explore`; Gemini CLI's `codebase_investigator`;
  and Antigravity's `research`. Any other kind, such as your own agents, plugin agents and
  names the model writes, is sent as `subagent`. With content capture on, a
  kind that reads as an identifier is sent as written.
- agent names and ids from a trace provider's thread claim, when they read
  as identifiers and do not look like secrets. Without a usable name or id,
  the turn uses its bb provider name or `bb-agent`.
- for a command, the program it ran when that program is on the list of
  [command programs](attributes.md#command-programs), and `other` when
  it is not
- for a command of a program with well-known subcommands, its subcommand
  from a fixed list (`git commit`, `npm run test`), `<program> other` when
  it is not on the list, and never a project's own script name; see
  [command subcommands](attributes.md#command-subcommands)
- for a command line, the chain of all its commands in those same words
  (`git add,git commit`); see [command chains](attributes.md#command-chains)
- start and end times, status, exit code, and a fixed error type
- error messages only when they are a short machine code, such as
  `overloaded_error`, a known system code such as `ENOENT`, or a fixed
  provider reason. Free-text error messages are content.
- the [model ID](#model-names) when something vouches for it, reasoning level,
  token counts or cost, and the thread, turn and project IDs. A reasoning
  level must be a plain ID of up to 80 ASCII letters, digits, underscores
  or hyphens, starting with a letter or digit.
- provider span names when they are single identifiers. Other names use
  the span's operation or a fixed fallback.
- the parent thread's id, and where the turn sits among the threads that
  spawned or messaged each other: the span of the other thread it hangs
  under or links to, by its ids and a fixed link type; why the turn is in
  its trace, as one of five fixed words (`bb.turn.cause`: `user`, `spawn`,
  `message`, `system`, `workflow`); and the id of the thread whose turn is the trace's
  root (`bb.trace.root_thread_id`). See
  [threads that start or message other threads](attributes.md#threads-that-start-or-message-other-threads)
- how full the context window was, and the provider's rate limit statuses,
  kind, window key and time to reset when each reads as an id

It does not carry prompts, replies, the model's thinking, command lines, tool
arguments, tool outputs, file paths, error text, the thread title, or the
task a subagent was given. Without the first prompt, Sentry lists each
conversation as untitled.

The `organization` setting is never sent. It only builds the links that
`bb sentry-traces link` and `status` print.

### Trace providers

A trace provider can report its own spans and attach attributes to spans in
its trace. With content capture off, its attribute values can be finite
numbers, booleans or strings that read as short identifiers or model ids.
Known secret shapes in those strings are dropped. Span names, operations and
error types are checked, and reserved keys keep a provider from setting the
plugin's own fields on bb spans. Provider span content and free-text errors
stay on the machine.

See the [trace provider contract](trace-provider-contract.md#attributes)
for the attribute rules.

### Model names

A model name is not written by a user as such, but every place it comes
from can carry other text: a model spawning a thread can pass any
`--model`, a custom agent's model can be a path to a local file, a workflow
script names its own, and a trace provider can send anything. So a model is
sent, with content capture on or off, only when something vouches for it:

1. **Basic checks, always.** At most 128 characters, no whitespace or `\`,
   no absolute or relative path (`/`, `.`, `~/`, a drive letter, `//`,
   `..`, a root such as `Users/`, `Desktop/` or `src/`), no file extension,
   no IP address (IPv4 or IPv6), `localhost`, `host:port` or host name
   (a dotted name ending in any letters-only label, such as `.com`, `.de`,
   `.internal` or `.box`; `hf.co` and `inference.net` are namespaces, and a
   dotted version such as `llama3.1` is not a host), at most one
   `@`, and no known secret shape. These apply to every source below,
   bb's catalog included.
2. **bb's model catalog.** A model bb lists for the thread's provider (what
   the model picker shows, including `customModels` and what a custom agent
   reports) is one the user picked or configured. The export reads the list
   from bb, never an event handler; see [limits](limits.md#model-names).
3. **The `modelIds` setting.** Exact ids, or `prefix/*` for every model
   under a prefix, for models nothing else can vouch for, such as an Azure
   deployment name a trace provider reports. `id=model-name` also prices a
   custom, orchestrator or reseller model as a model Sentry knows. It is
   empty by default.
4. **The name check.** A bare name (`claude-opus-5-5`, `llama3.1:8b`), a name
   under a provider or vendor (`zai-coding-plan/glm-5.4`), or under a gateway
   and a vendor (`openrouter/anthropic/claude-opus-5-5`), where each prefix
   is on a bundled list of provider and vendor names taken from models.dev
   and LiteLLM, without folder names such as `public`, `notes` or `src`.
   Provider keys in those registries are kept even when they are words
   (`meta`, `writer`); a single word seen only at the start of model ids is
   kept only once reviewed as a vendor, so `recursive/merger-plan` is
   withheld. Hugging Face's `hf.co/<org>/<model>` and Fireworks'
   `accounts/<account>/models/<model>` shapes also pass.

Anything else is withheld: neither model attribute is sent, the model span
is `chat unknown`, and the spans carry `bb.model.withheld: true`. Never a
hash or part of the name: a hash of a short text can be guessed, and is a
stable pseudonym either way. `bb sentry-traces status` counts the turns
whose model was withheld, without naming it; `bb sentry-traces export
<thread> --summary`, whose output stays on this machine, names it, so it can
be added to `customModels` or `modelIds`.

A single bare word still passes the name check: `acquire-acme-corp` cannot
be told from a deployment or model name. See
[limits](limits.md#model-names).

## With content capture on

With `captureContent` on, spans also carry accepted prompts and replies
(`gen_ai.input.messages`, `gen_ai.output.messages`), each call's arguments
and result, error text, and the thread title. The plugin also scrubs display
names and ids from agent claims and keeps them to one short line.

Provider strings in `attributes` are scrubbed and capped when stored and
checked again on export. With content capture on, those strings may carry
text, and provider `content` fields are scrubbed and capped before storage.
With capture off, `content` fields are dropped at ingestion and on export.

- **The transcript reads in order.** The turn's input includes its first
  prompt and any accepted steering, in acceptance order and within the
  shared input cap, on the turn's `invoke_agent` span. Each prompt also goes
  on the `chat` span that took it in: the first prompt on the first, a
  message accepted mid-turn on the `chat` span running when it was
  accepted, or else the next one. Each reply goes on the `chat` span that wrote it,
  and the final answer also goes on `invoke_agent`.
- **Thinking is included where the agent shows it.** Claude Code, Codex and
  some ACP agents record their model's thinking or its summary; each stretch
  goes on its `chat` span as a `reasoning` part, which Sentry shows as a
  collapsed row.
- **Long messages are cut safely.** A message too long for one attribute
  loses thinking first, then its oldest replies, so it always stays valid
  JSON.

## Secret scrubbing

Text is scrubbed before the final cut. For long plain text, the scrubber
looks at the end it will keep plus extra context. When a secret may cross
the window's edge or too little context remains after redaction, it tries a
wider window with up to 1 MiB of extra context. To keep the end of a very
long line, it checks up to 4 MiB of skipped text for credential context
without running the scrubber over that prefix. If it cannot safely keep the
end, it tries keeping the start with the usual cut marker. If neither cut is
safe, the span carries `[… content withheld: unsafe to cut]` in place of
the text. `bb sentry-traces status` counts the values sent that way as
`text withheld (unsafe to cut)`, and `stats.textWithheld` in `--json`,
never the text. In structured content, keys and values are scrubbed before
serialization and cutting. A credential-named
field's entire value is redacted, including arrays and objects. In records
such as `{"name":"DB_PASSWORD","value":"…"}` and
`{"key":"X-Api-Key","value":"…"}`, the credential name also protects the
associated value.

The scrubber covers, among others:

- API keys and tokens from Anthropic, OpenAI, GitHub, GitLab, Slack, Stripe,
  npm, Google (API keys and OAuth tokens), AWS, Azure (account and storage
  keys), Sentry, SendGrid, DigitalOcean, PyPI, Linear and Twilio. It also
  covers Slack and Discord webhook URLs and JWTs.
- PEM and PGP private keys and age secret keys.
- URL userinfo, including connection strings with raw slashes and at signs
  in database passwords. Ordinary web URL paths can contain at signs.
- HTTP authorization, cookie and credential-named headers such as
  `PRIVATE-TOKEN` and `X-API-Key`.
- Credential values passed in command flags such as `--token`, `curl -u`,
  `sshpass -p`, `docker login -p`, `mysql -p` and `redis-cli -a`.
  Long credential flags and `curl -u` or `curl --user` also protect the
  next argument in an argument array.
- Credential-named dotenv and YAML fields, quoted JSON fields (including
  escaped JSON in logs), inline object literals such as `{ password: "…" }`,
  and common code assignments such as
  `os.environ['API_KEY'] = '…'`.

Where it cannot tell whether text is a secret, it redacts: a command that only
names a credential in quotes, such as `grep 'API_KEY=' src && echo done`,
loses the rest of that line. The scrubber is a best effort, not a guarantee,
so only turn content on for a Sentry project you would trust with the
transcript.
