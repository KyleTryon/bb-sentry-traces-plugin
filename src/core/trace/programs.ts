/**
 * Which program a shell command ran, without the command line: a name from a
 * fixed list of well-known programs (plus the ones a user adds in settings)
 * and its category, or `other`. Pure: no bb, no I/O.
 */
import { basename, isSetup, isShellCode, simpleCommands } from "./shell.js";
import { scrubSecrets } from "../scrub/secrets.js";

/** The name and category sent for a program not on the list, and for no program at all. */
const OTHER = "other";
/** The category of a program a user added without naming one. */
const CUSTOM = "custom";

/** Well-known programs by category. Every name here may be sent without content capture. */
const DEFAULT_PROGRAMS: Readonly<Record<string, readonly string[]>> = {
  vcs: ["git", "gh", "glab", "jj", "hg", "svn", "git-lfs", "tig", "lazygit", "sl", "fossil", "bzr", "repo"],
  package: [
    "npm", "pnpm", "yarn", "bun", "npx", "bunx", "pnpx", "corepack", "volta", "nvm", "fnm",
    "pip", "pip3", "pipx", "uv", "uvx", "poetry", "pipenv", "pdm", "hatch", "conda", "mamba", "micromamba",
    "cargo", "rustup", "go", "gem", "bundle", "bundler", "rbenv", "rvm", "composer", "pecl",
    "brew", "port", "apt", "apt-get", "apt-cache", "dpkg", "dnf", "yum", "rpm", "apk", "pacman", "yay",
    "zypper", "snap", "flatpak", "nix", "nix-env", "nix-shell", "choco", "scoop", "winget",
    "mvn", "mvnw", "gradle", "gradlew", "sbt", "lein", "dotnet", "nuget", "pod", "carthage",
    "mix", "hex", "rebar3", "opam", "cabal", "stack", "ghcup", "luarocks", "cpan", "cpanm",
    "conan", "vcpkg", "asdf", "mise", "pkgx", "jbang", "sdk", "dart", "pub", "flutter",
  ],
  runtime: [
    "node", "python", "python3", "py", "ipython", "ruby", "irb", "php", "perl", "java", "kotlin",
    "scala", "groovy", "clojure", "elixir", "iex", "erl", "lua", "luajit", "rscript", "julia",
    "deno", "tsx", "ts-node", "swift", "dotnet-script", "ghc", "ghci", "runghc", "ocaml",
    "racket", "guile", "sbcl", "zig", "nim", "crystal", "wasmtime", "wasmer",
    "jupyter", "streamlit", "uvicorn", "gunicorn", "flask", "django-admin", "rails", "rake", "artisan",
  ],
  build: [
    "make", "gmake", "cmake", "ninja", "meson", "bazel", "bazelisk", "buck", "buck2", "pants", "scons",
    "autoconf", "automake", "configure", "tsc", "vite", "webpack", "esbuild", "rollup", "parcel", "swc",
    "babel", "turbo", "nx", "lerna", "rspack", "rsbuild", "tsup", "unbuild", "next", "nuxt", "astro",
    "svelte-kit", "ng", "expo", "react-native", "electron-builder", "xcodebuild", "xcrun", "swiftc",
    "gcc", "g++", "cc", "c++", "clang", "clang++", "rustc", "javac", "kotlinc", "ld",
    "ar", "strip", "lipo", "codesign", "notarytool", "pkgbuild", "productbuild", "wasm-pack",
    "just", "task", "earthly", "mage", "tox", "nox", "hugo", "jekyll", "mkdocs", "sphinx-build",
    "docusaurus", "storybook", "protoc", "buf", "sqlc", "prisma", "drizzle-kit", "wails", "tauri",
  ],
  test: [
    "jest", "vitest", "pytest", "py.test", "mocha", "ava", "tap", "jasmine", "karma", "playwright",
    "cypress", "rspec", "minitest", "phpunit", "pest", "ctest", "gotestsum", "nextest", "cargo-nextest",
    "bats", "hyperfine", "k6", "locust", "behave", "cucumber", "detox", "maestro", "xctest", "unittest",
    "coverage", "nyc", "c8", "stryker",
  ],
  lint: [
    "eslint", "prettier", "biome", "oxlint", "dprint", "stylelint", "standard", "xo", "tslint",
    "ruff", "black", "isort", "flake8", "pylint", "mypy", "pyright", "pyre", "bandit", "autopep8", "yapf",
    "clippy", "cargo-clippy", "rustfmt", "gofmt", "goimports", "golangci-lint", "staticcheck", "govulncheck",
    "shellcheck", "shfmt", "knip", "depcheck", "madge", "rubocop", "standardrb", "phpstan", "psalm",
    "php-cs-fixer", "phpcs", "swiftlint", "swiftformat", "ktlint", "detekt", "checkstyle", "clang-format",
    "clang-tidy", "cppcheck", "hadolint", "actionlint", "yamllint", "markdownlint", "markdownlint-cli2",
    "vale", "cspell", "codespell", "typos", "commitlint", "lint-staged", "pre-commit", "husky", "semgrep",
    "trivy", "gitleaks", "tflint", "sqlfluff", "taplo", "editorconfig-checker", "license-checker",
  ],
  search: [
    "rg", "grep", "egrep", "fgrep", "find", "fd", "fdfind", "ag", "ack", "fzf", "locate", "mdfind",
    "ast-grep", "sg", "comby", "ctags", "zoekt", "ugrep", "zgrep", "where", "whereis",
  ],
  file: [
    "ls", "cat", "bat", "less", "more", "head", "tail", "sed", "awk", "gawk", "cp", "mv", "rm", "rmdir",
    "mkdir", "touch", "chmod", "chown", "chgrp", "ln", "wc", "sort", "uniq", "cut", "tr", "diff",
    "colordiff", "delta", "cmp", "comm", "patch", "tar", "gzip", "gunzip", "zcat", "bzip2", "xz", "zstd",
    "zip", "unzip", "7z", "jq", "yq", "gojq", "dasel", "xmllint", "tree", "stat", "du", "df", "dust",
    "file", "xxd", "hexdump", "od", "strings", "realpath", "readlink", "dirname", "basename", "mktemp",
    "split", "paste", "join", "column", "nl", "fold", "fmt", "rev", "tac", "tee", "truncate", "shasum",
    "sha256sum", "sha1sum", "md5", "md5sum", "base64", "iconv", "dos2unix", "exa", "eza", "lsd",
    "pbcopy", "pbpaste", "ditto", "install", "shred", "sqlite3", "csvlook", "mlr", "xsv", "qsv",
    "pandoc", "convert", "magick", "ffmpeg", "ffprobe", "sips", "pdftotext", "plutil", "vim", "nvim",
    "nano", "code", "cursor", "zed", "subl",
  ],
  network: [
    "curl", "wget", "http", "xh", "httpie", "ssh", "scp", "sftp", "rsync", "nc", "netcat",
    "ncat", "socat", "telnet", "dig", "nslookup", "host", "ping", "traceroute", "mtr", "netstat", "ss",
    "ifconfig", "ip", "arp", "route", "nmap", "tcpdump", "openssl", "ssh-keygen", "ssh-add", "mosh",
    "grpcurl", "websocat", "wscat", "ngrok", "cloudflared", "tailscale", "mkcert", "certbot",
    "psql", "mysql", "mongosh", "mongo", "redis-cli", "sqlcmd", "clickhouse",
  ],
  cloud: [
    "docker", "docker-compose", "podman", "nerdctl", "colima", "lima", "buildah", "skopeo", "kubectl",
    "k9s", "kubectx", "kubens", "kind", "minikube", "k3d", "helm", "helmfile", "kustomize", "skaffold",
    "tilt", "argocd", "istioctl", "terraform", "tofu", "terragrunt", "pulumi", "ansible",
    "ansible-playbook", "packer", "vagrant", "nomad", "consul", "vault", "aws", "sam", "cdk", "eksctl",
    "gcloud", "gsutil", "bq", "az", "azd", "func", "doctl", "flyctl", "fly", "vercel", "netlify",
    "wrangler", "heroku", "railway", "render", "firebase", "supabase", "amplify", "serverless", "sls",
    "oci", "ibmcloud", "linode-cli", "hcloud", "scw", "stripe", "sentry-cli", "op", "doppler", "sops",
  ],
  system: [
    "ps", "top", "htop", "btop", "kill", "killall", "pkill", "pgrep", "lsof", "env", "printenv", "which",
    "type", "command", "echo", "printf", "sleep", "wait", "open", "xdg-open", "start", "osascript",
    "defaults", "launchctl", "systemctl", "journalctl", "service", "sudo", "doas", "su", "time", "timeout",
    "gtimeout", "nice", "renice", "nohup", "xargs", "parallel", "watch", "uname", "whoami", "id",
    "hostname", "date", "cal", "uptime", "free", "vm_stat", "sysctl", "sw_vers", "system_profiler",
    "diskutil", "hdiutil", "mount", "umount", "ulimit", "umask", "chsh", "crontab", "at", "caffeinate",
    "pmset", "log", "dmesg", "screen", "tmux", "zellij", "clear", "reset", "history", "alias", "true",
    "false", "test", "exit", "exec", "stdbuf", "dotenv", "cd", "pwd", "pushd", "popd", "export", "unset", "set", "source",
    "read", "seq", "yes", "expr", "bc", "dc", "tput", "stty", "say", "afplay", "mdls", "xattr",
    "security", "spctl", "csrutil", "scutil", "networksetup", "powershell", "pwsh", "cmd", "wsl",
  ],
  shell: ["bash", "sh", "zsh", "dash", "ksh", "fish", "nu", "elvish", "xonsh", "tcsh", "csh"],
  agent: [
    "bb", "sentry", "claude", "codex", "gemini", "aider", "cursor-agent", "opencode", "amp", "goose",
    "copilot", "ollama", "llm", "mcp", "qwen", "crush", "cline", "grok", "kiro", "pi",
  ],
};

/** A program name: no path, no spaces, not long. Settings and sent names both obey it. */
const PROGRAM_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const CATEGORY_NAME = /^[a-z][a-z0-9_-]{0,31}$/;

/** Program names, lowercased, to their category. */
export type ProgramTable = ReadonlyMap<string, string>;

function defaultTable(): Map<string, string> {
  const table = new Map<string, string>();
  for (const [category, names] of Object.entries(DEFAULT_PROGRAMS)) {
    for (const name of names) if (!table.has(name)) table.set(name, category);
  }
  return table;
}

const DEFAULTS: ProgramTable = defaultTable();

/** One entry of the setting: `name` or `name:category`. Null when it is not plain. */
function parseEntry(entry: string): { name: string; category: string } | null {
  const at = entry.lastIndexOf(":");
  const name = at === -1 ? entry : entry.slice(0, at);
  const category = at === -1 ? CUSTOM : entry.slice(at + 1).toLowerCase();
  if (!PROGRAM_NAME.test(name) || !CATEGORY_NAME.test(category)) return null;
  return { name: name.toLowerCase(), category };
}

function entries(setting: string): string[] {
  return setting.split(/[\s,]+/).filter(Boolean);
}

/**
 * The setting's entries that are not plain program names, for its
 * validation message.
 */
export function invalidPrograms(setting: string): string[] {
  return entries(setting).filter((entry) => parseEntry(entry) === null);
}

/** Why the setting's `invalid` entries were refused. */
export function programsMessage(invalid: readonly string[]): string {
  const shown = invalid
    .slice(0, 3)
    .map((entry) => JSON.stringify(entry.slice(0, 40)))
    .join(", ");
  return (
    `Not a plain program name: ${shown}. Use names such as my-tool, without a path or spaces, ` +
    "each optionally followed by :category in lowercase, such as my-tool:deploy."
  );
}

/**
 * The default programs plus the ones in the setting (comma or space
 * separated, each `name` or `name:category`). Entries that are not plain
 * names are ignored. A user's category replaces the default one.
 */
export function programTable(setting: unknown): ProgramTable {
  const extra = entries(typeof setting === "string" ? setting : "")
    .map(parseEntry)
    .filter((entry) => entry !== null);
  if (extra.length === 0) return DEFAULTS;
  const table = new Map(DEFAULTS);
  for (const { name, category } of extra) table.set(name, category);
  ADDED.set(table, new Set(extra.map((entry) => entry.name)));
  return table;
}

/** A program as sent: a plain name and its category, each `other` when unknown. */
export interface CommandProgram {
  name: string;
  category: string;
}

const UNKNOWN: CommandProgram = { name: OTHER, category: OTHER };

/**
 * Names on the list that are also what a project calls its own scripts:
 * `./scripts/test`, `bin/start`, `tools/install`. Given with a path, one of
 * these is only the listed program where programs are installed.
 */
const COMMON_SCRIPT_NAMES = new Set([
  "test", "start", "install", "file", "task", "log", "service", "host", "http", "time", "kill", "open",
  "read", "set", "type", "command", "wait", "watch", "sort", "split", "join", "find", "convert", "code",
  "coverage", "standard", "render", "exit", "exec", "env", "source", "export", "echo", "true", "false",
  "date", "id", "reset", "clear", "history", "alias", "at", "patch", "diff", "stat", "tree", "touch",
  "next", "just", "make", "stack", "mix", "repo", "sdk", "parallel", "screen", "say", "yes", "seq",
]);

/**
 * Whether a word with a path points at an installed program: `/usr/bin/test`,
 * `C:\\Windows\\System32\\find.exe`, `node_modules/.bin/next`. A path into the
 * project (`./scripts/test`, `bin/start`, `/home/me/app/tools/install`) does
 * not.
 */
function isInstalledPath(word: string): boolean {
  const parts = word.split(/[\\/]/);
  const first = parts[0] ?? "";
  const directories = parts.slice(0, -1).filter((part) => part !== "" && part !== ".");
  const last = directories.at(-1)?.toLowerCase() ?? "";
  if (last === ".bin") return true;
  const rooted = first === "" || first === "~" || /^[A-Za-z]:$/.test(first);
  return rooted && ["bin", "sbin", "system32", "shims"].includes(last);
}

/** The names a user added, by the table that holds them. */
const ADDED = new WeakMap<ProgramTable, ReadonlySet<string>>();

/**
 * A word's program name as looked up: its basename, without a Windows
 * extension, lowercased. A versioned name such as `python3.12` or
 * `clang-17` falls back to its unversioned one. A script of the project is
 * not taken for the built-in program it shares a common name with; a name
 * the user added is theirs wherever it lives.
 */
function lookup(word: string, table: ProgramTable): CommandProgram | null {
  const name = basename(word).replace(/\.(?:exe|cmd|bat)$/i, "").toLowerCase();
  const hasPath = /[\\/]/.test(word);
  for (const candidate of [name, name.replace(/-?\d+(?:\.\d+)*$/, "")]) {
    const category = table.get(candidate);
    if (!category) continue;
    const projectScript =
      hasPath && COMMON_SCRIPT_NAMES.has(candidate) && !ADDED.get(table)?.has(candidate) && !isInstalledPath(word);
    if (!projectScript) return { name: candidate, category };
  }
  return null;
}

/**
 * Programs that run another program given later on their line. Options,
 * `VAR=value` words and plain numbers (`timeout 30`, `nice -n 10`) before it
 * are skipped.
 */
const PREFIX_WRAPPERS = new Set([
  "sudo", "doas", "env", "time", "timeout", "gtimeout", "nice", "nohup", "exec", "xargs",
  "npx", "bunx", "pnpx", "uvx", "caffeinate", "stdbuf", "watch", "parallel", "dotenv",
]);
/** Programs that run another one after a subcommand: `pnpm exec jest`, `uv run pytest`. */
const SUBCOMMAND_WRAPPERS: Readonly<Record<string, readonly string[]>> = {
  npm: ["exec", "x"],
  pnpm: ["exec", "dlx", "x"],
  yarn: ["exec", "dlx"],
  bun: ["x"],
  uv: ["run"],
  poetry: ["run"],
  bundle: ["exec"],
  conda: ["run"],
  mise: ["exec", "x"],
  op: ["run"],
  python: ["-m"],
  python3: ["-m"],
  py: ["-m"],
};
const SKIPPED_WORD = /^(?:-|[A-Za-z_][A-Za-z0-9_]*=|\d+(?:\.\d+)?[smhd]?$)/;

/**
 * Options of a wrapper that take their value as the next word, so the value
 * is not read as the program: `sudo -u git ls`, `timeout -s KILL 30 npm test`,
 * `npx -p typescript tsc`, `uv run --with rich pytest`.
 */
const VALUE_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  sudo: ["-u", "--user", "-g", "--group", "-h", "--host", "-p", "--prompt", "-C", "-D", "--chdir", "-R", "-T", "-U", "-r", "-t"],
  doas: ["-u", "-C"],
  env: ["-u", "--unset", "-C", "--chdir"],
  time: ["-o", "--output", "-f", "--format"],
  timeout: ["-s", "--signal", "-k", "--kill-after"],
  gtimeout: ["-s", "--signal", "-k", "--kill-after"],
  nice: ["-n", "--adjustment"],
  exec: ["-a"],
  xargs: ["-I", "-n", "-P", "-L", "-d", "-E", "-s", "-a", "-J", "-R", "--max-args", "--max-procs", "--delimiter", "--arg-file"],
  npx: ["-p", "--package", "-w", "--workspace"],
  bunx: ["-p", "--package"],
  pnpx: ["-p", "--package"],
  uvx: ["--from", "--with", "-w", "--with-editable", "-p", "--python", "--index", "--default-index", "--with-requirements"],
  caffeinate: ["-t", "-w"],
  stdbuf: ["-i", "-o", "-e"],
  watch: ["-n", "--interval"],
  parallel: ["-j", "--jobs"],
  dotenv: ["-e", "-f", "--file", "-c", "--cascade"],
  npm: ["-p", "--package", "-w", "--workspace", "--prefix"],
  pnpm: ["-C", "--dir", "--filter", "-F", "--package", "--workspace-concurrency"],
  yarn: ["--cwd", "-p", "--package"],
  uv: ["--with", "-w", "--with-editable", "--index", "--default-index", "--from", "-p", "--python", "--group", "--extra", "--project", "--directory", "--env-file", "--with-requirements", "--package"],
  poetry: ["-C", "--directory", "-P", "--project"],
  conda: ["-n", "--name", "-p", "--prefix", "--cwd"],
  op: ["--env-file", "--account"],
  python: ["-W", "-X"],
  python3: ["-W", "-X"],
  py: ["-W", "-X"],
};

/**
 * The first word at or after `from` that is not an option, an option's
 * value, an assignment or a plain number (when `skipped` says so), or the
 * end of the words. A `--` ends the options.
 */
function pastOptions(words: readonly string[], from: number, program: string, skipped: RegExp): number {
  const valued = VALUE_OPTIONS[program] ?? [];
  let at = from;
  while (at < words.length) {
    const word = words[at] ?? "";
    if (word === "--") return at + 1;
    if (!skipped.test(word)) return at;
    at += valued.includes(word) ? 2 : 1;
  }
  return at;
}

const OPTION = /^-/;

/** The program a wrapper runs, when it is on the list. */
function innerProgram(words: readonly string[], at: number, table: ProgramTable): number | null {
  const program = lookup(words[at] ?? "", table)?.name;
  if (!program) return null;
  let next = -1;
  if (PREFIX_WRAPPERS.has(program)) next = pastOptions(words, at + 1, program, SKIPPED_WORD);
  const subcommands = SUBCOMMAND_WRAPPERS[program];
  if (next === -1 && subcommands) {
    if (subcommands.includes("-m")) {
      // `python -m pytest` names its module after `-m`, which only counts
      // among python's own options: after the script it is the script's.
      for (let index = at + 1; index < words.length && OPTION.test(words[index] ?? ""); index++) {
        const word = words[index] ?? "";
        if (word === "-m") next = index + 1;
        if (word === "-m" || word === "-c" || word === "-" || word === "--") break;
        if ((VALUE_OPTIONS[program] ?? []).includes(word)) index++;
      }
    } else {
      const sub = pastOptions(words, at + 1, program, OPTION);
      if (subcommands.includes(words[sub] ?? "")) next = pastOptions(words, sub + 1, program, OPTION);
    }
  }
  if (next === -1 || next >= words.length) return null;
  return lookup(words[next] ?? "", table) ? next : null;
}

/**
 * Which program a simple command runs, looking through wrappers such as
 * `sudo`, `npx` or `uv run` to the program they run when that one is on the
 * list. With `content` off only a name on the list is kept; with it on, any
 * plain basename is.
 */
function programOfWords(words: readonly string[], content: boolean, table: ProgramTable): CommandProgram {
  let at = 0;
  for (let depth = 0; depth < 4; depth++) {
    const inner = innerProgram(words, at, table);
    if (inner === null) break;
    at = inner;
  }
  const word = words[at] ?? "";
  const known = lookup(word, table);
  if (known) return known;
  if (!content) return UNKNOWN;
  // Content is scrubbed before it is kept: a name shaped like a secret is not one to keep.
  const name = basename(word);
  return PROGRAM_NAME.test(name) && scrubSecrets(name) === name ? { name, category: OTHER } : UNKNOWN;
}

/** Commands that often only print a label before the command that matters: `echo "== tests =="; npm test`. */
const LABELS = new Set(["echo", "printf"]);

/**
 * The program a command line ran and its category: the first simple command
 * past `cd x &&`, `VAR=value`, file setup and a printed label, or the first
 * setup command when that is all there is. `other` for shell code (a loop, a conditional) and,
 * with `content` off, for any program not on the list. Nothing else of the
 * command is kept.
 */
export function commandProgram(command: string, content: boolean, table: ProgramTable): CommandProgram {
  const commands = simpleCommands(command);
  const main =
    commands.find((words) => !isSetup(words) && !LABELS.has(words[0] ?? "")) ??
    commands.find((words) => !isSetup(words)) ??
    commands[0];
  const first = main?.[0];
  if (!main || !first || first.startsWith("-") || isShellCode(first)) return UNKNOWN;
  return programOfWords(main, content, table);
}

/**
 * Programs whose exit code 1 is an answer, not a failure: nothing matched,
 * the files differ, the condition is false, nothing was running.
 */
const ANSWERS_WITH_ONE = new Set([
  "grep", "egrep", "fgrep", "zgrep", "rg", "ag", "ack", "ugrep", "diff", "colordiff", "cmp", "test", "expr",
  "which", "command", "type", "pgrep", "pkill", "killall", "lsof",
]);
/** `[ -f x ]` and `[[ -n $x ]]` are `test`. */
const TEST_BRACKETS = new Set(["[", "[["]);

/**
 * Whether exit code 1 from this command line is an answer rather than a
 * failure. The exit code of a line is its last command's, so that command
 * decides: `cat f | grep x` yes, `grep x f && npm test` no. Only a program
 * on the list counts, read the same with and without content capture.
 */
export function exitOneIsAnswer(command: string, table: ProgramTable): boolean {
  const last = simpleCommands(command).at(-1);
  if (!last) return false;
  if (TEST_BRACKETS.has(last[0] ?? "")) return true;
  return ANSWERS_WITH_ONE.has(programOfWords(last, false, table).name);
}
