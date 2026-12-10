/**
 * Which program a shell command ran, without the command line: a name from a
 * fixed list of well-known programs (plus the ones a user adds in settings)
 * and its category, or `other`. Pure: no bb, no I/O.
 */
import { basename, isSetup, isShellCode, runCommands, simpleCommands } from "./shell.js";
import { GLOBAL_OPTIONS, SCRIPT_NAMES, SUBCOMMANDS } from "./subcommands.js";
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
    "pip", "pipx", "uv", "uvx", "poetry", "pipenv", "pdm", "hatch", "conda", "mamba", "micromamba",
    "cargo", "rustup", "go", "gem", "bundle", "bundler", "rbenv", "rvm", "composer", "pecl",
    "brew", "port", "apt", "apt-get", "apt-cache", "dpkg", "dnf", "yum", "rpm", "apk", "pacman", "yay",
    "zypper", "snap", "flatpak", "nix", "nix-env", "nix-shell", "choco", "scoop", "winget",
    "mvn", "mvnw", "gradle", "gradlew", "sbt", "lein", "dotnet", "nuget", "pod", "carthage",
    "mix", "hex", "rebar3", "opam", "cabal", "stack", "ghcup", "luarocks", "cpan", "cpanm",
    "conan", "vcpkg", "asdf", "mise", "pkgx", "jbang", "sdk", "dart", "pub", "flutter",
    "nuxi",
  ],
  runtime: [
    "node", "python", "py", "ipython", "ruby", "irb", "php", "perl", "java", "kotlin",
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
    "sha512sum", "b2sum", "cksum", "shuf", "numfmt", "envsubst", "gpg", "age", "lz4", "cpio", "unrar", "rename",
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
    "limactl", "circleci", "bk", "buildkite-agent", "act", "jira", "snyk", "datadog-ci", "neonctl", "turso",
    "pscale", "shopify", "twilio", "codecov", "sonar-scanner", "infisical", "tsh",
    "cf", "cloudflare", "resend", "eb", "ecs-cli", "rain", "cfn", "cfn-lint", "cfn-guard", "chalice",
    "aws-vault", "saml2aws", "aws-sso-util", "granted", "assume", "awslocal", "localstack", "cdklocal",
    "samlocal", "tflocal", "aws-iam-authenticator", "session-manager-plugin", "s5cmd", "awslogs", "aws-nuke",
    "cdk8s", "aws-shell", "lightsailctl",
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
    "dd", "nmcli", "ufw", "iptables", "nft", "hostnamectl", "timedatectl", "loginctl", "resolvectl", "udevadm",
    "busctl", "strace", "ltrace", "dtruss", "gdb", "lldb", "valgrind", "perf", "nm", "objdump", "otool", "readelf",
    "ldd", "lsblk", "fdisk", "parted", "blkid", "mkfs", "lscpu", "nproc", "vmstat", "iostat", "iotop", "pidof",
    "pstree", "getent", "useradd", "usermod", "userdel", "groupadd", "passwd", "visudo", "chroot", "shutdown",
    "reboot", "modprobe", "lsmod", "ionice", "taskset", "chattr", "lsattr", "setfacl", "getfacl", "fallocate",
    "update-alternatives", "ldconfig", "lsb_release", "man", "tldr", "entr", "fswatch", "inotifywait",
  ],
  shell: ["bash", "sh", "zsh", "dash", "ksh", "fish", "nu", "elvish", "xonsh", "tcsh", "csh"],
  agent: [
    "bb", "sentry", "claude", "codex", "gemini", "aider", "cursor-agent", "opencode", "amp", "goose",
    "copilot", "ollama", "llm", "mcp", "qwen", "crush", "cline", "grok", "kiro", "pi",
    "agy", "hermes", "droid", "gt", "q", "kiro-cli",
    "vibe", "vibe-acp", "vibe-app-server", "kimi", "dsh", "zcode", "mmx", "mcode", "trae-cli",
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
  "rename", "perf", "man", "act", "age",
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
  py: ["-W", "-X"],
};

/**
 * The first word at or after `from` that is not an option, an option's
 * value, an assignment or a plain number (when `skipped` says so), or the
 * end of the words. A `--` ends the options.
 */
function pastOptions(words: readonly string[], from: number, program: string, skipped: RegExp): number {
  const valued = [...(VALUE_OPTIONS[program] ?? []), ...(GLOBAL_OPTIONS[program] ?? [])];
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

/** Where the program a simple command runs is among its words, past the wrappers that run it. */
function programAt(words: readonly string[], table: ProgramTable): number {
  let at = 0;
  for (let depth = 0; depth < 4; depth++) {
    const inner = innerProgram(words, at, table);
    if (inner === null) break;
    at = inner;
  }
  return at;
}

/**
 * Which program a simple command runs, looking through wrappers such as
 * `sudo`, `npx` or `uv run` to the program they run when that one is on the
 * list. With `content` off only a name on the list is kept; with it on, any
 * plain basename is.
 */
function programOfWords(words: readonly string[], content: boolean, table: ProgramTable): CommandProgram {
  const word = words[programAt(words, table)] ?? "";
  const known = lookup(word, table);
  if (known) return known;
  if (!content) return UNKNOWN;
  // Content is scrubbed before it is kept: a name shaped like a secret is not one to keep.
  const name = basename(word);
  return PROGRAM_NAME.test(name) && scrubSecrets(name) === name ? { name, category: OTHER } : UNKNOWN;
}

/**
 * Commands that often only print a label or wait before the command that
 * matters: `echo "== tests =="; npm test`, `sleep 30 && gh run view`,
 * `npm run dev & sleep 5 && curl …` keeps `npm`.
 */
const LABELS = new Set(["echo", "printf", "sleep", "wait"]);
/** Labels that only print, left out of a chain. */
const LABELS_PRINTED = new Set(["echo", "printf"]);

/** A command that is only a label, or a wrapper left with nothing to run, as `time` in `time (make test)`. */
function isLabel(words: readonly string[]): boolean {
  const [first = ""] = words;
  return LABELS.has(first) || (words.length === 1 && PREFIX_WRAPPERS.has(first));
}

/**
 * The program a command line ran and its category: the first simple command
 * past `cd x &&`, `VAR=value`, file setup and a printed label, or the first
 * setup command when that is all there is. `other` for shell code (a loop, a conditional) and,
 * with `content` off, for any program not on the list. Nothing else of the
 * command is kept.
 */
export function commandProgram(command: string, content: boolean, table: ProgramTable): CommandProgram {
  return readCommand(command, content, table).program;
}

/** A test of a condition, `[ -f x ]`, `[[ -n $x ]]`: what the line checks, never what it does. */
const CONDITIONS = new Set(["[", "[[", "test"]);

/** Whether a command is only a label, a wait or a condition before the one that matters. */
function isAside(words: readonly string[]): boolean {
  return isLabel(words) || CONDITIONS.has(words[0] ?? "");
}

/** Whether a command can be the one a line is about: not shell code, not a stray option. */
function isCommand(words: readonly string[]): boolean {
  const [first = ""] = words;
  return first !== "" && !first.startsWith("-") && !isShellCode(first);
}

/** The simple command that matters among a line's commands, or null for shell code and an empty line. */
function mainOf(commands: readonly string[][]): readonly string[] | null {
  const main =
    commands.find((words) => !isSetup(words) && !isAside(words)) ??
    commands.find((words) => !isSetup(words)) ??
    commands[0];
  return main && isCommand(main) ? main : null;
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

/** Before the subcommand: an option, a `+toolchain` (`cargo +nightly build`), a plain number (`make -j 8`). */
const BEFORE_SUBCOMMAND = /^(?:[-+]|\d+$)/;
/** A word sent as it is with content capture: no path, no spaces, not long. */
const PLAIN_WORD = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

/**
 * A word as sent with content capture: the word itself when it is plain and
 * not shaped like a secret, else `other`.
 */
function contentWord(word: string): string {
  return PLAIN_WORD.test(word) && scrubSecrets(word) === word ? word : OTHER;
}

/**
 * What a simple command asked its program to do, as `program subcommand`:
 * `git commit`, `npm install`, `gh pr create`, `npm run test`, `docker compose
 * up`. Read past the program's global options (`git -C dir`, `docker
 * --context x`) and through the same wrappers as its program.
 *
 * Without content capture, only a subcommand on the program's list is sent;
 * any other is `program other`, and a second word not on its subcommand's
 * list is left off (`npm run` for a script of the project's own, `gh pr` for
 * an unknown verb). With content capture, a plain word is sent as it is.
 * Null for a program with no list of subcommands, and for a command that
 * gives its program no subcommand (`git --version`).
 */
function subcommandOfWords(words: readonly string[], content: boolean, table: ProgramTable): string | null {
  const at = programAt(words, table);
  const program = lookup(words[at] ?? "", table)?.name;
  const list = program ? SUBCOMMANDS[program] : undefined;
  if (!program || !list) return null;
  const subAt = pastOptions(words, at + 1, program, BEFORE_SUBCOMMAND);
  const word = words[subAt];
  if (word === undefined) return null;
  const sub = list.aliases?.[word] ?? word;
  const listed = list.names.includes(sub) || (list.scripts === true && SCRIPT_NAMES.includes(sub));
  if (!listed) return `${program} ${content ? contentWord(word) : OTHER}`;
  const verbs = list.verbs?.[sub];
  if (!verbs) return `${program} ${sub}`;
  const verb = words[pastOptions(words, subAt + 1, `${program} ${sub}`, OPTION)];
  if (verb !== undefined && verbs.includes(verb)) return `${program} ${sub} ${verb}`;
  if (verb !== undefined && content && contentWord(verb) !== OTHER) return `${program} ${sub} ${verb}`;
  return `${program} ${sub}`;
}

/** At most this many entries in a chain, and this many characters: a line of fifty commands is not a dashboard group. */
const MAX_CHAIN_ENTRIES = 10;
const MAX_CHAIN_LENGTH = 200;
/** The last entry of a chain that was cut. */
const CHAIN_MORE = "…";
/** Commands looked at for a chain: past this many, a line of repeats is not read to its end. */
const MAX_CHAIN_SCAN = 1_000;

/**
 * Every command a line runs, in order, each as its subcommand or, for a
 * program without one, its name: `git add,git commit,git push`,
 * `git diff,head`. Setup (`cd`, `export`, `cat > file`), printed labels and
 * conditions are left out; a wait (`sleep`) stays, as it is time the line
 * spent. A repeat of an earlier entry is left out, so the same chain reads
 * the same however often a step runs. Cut after ten entries or 200
 * characters, with a last `…`. Null when no command is left.
 */
function chainOf(commands: readonly string[][], content: boolean, table: ProgramTable): string | null {
  const entries: string[] = [];
  let length = 0;
  for (const words of commands.slice(0, MAX_CHAIN_SCAN)) {
    if (!isCommand(words) || isSetup(words) || CONDITIONS.has(words[0] ?? "") || LABELS_PRINTED.has(words[0] ?? "")) {
      continue;
    }
    if (words.length === 1 && PREFIX_WRAPPERS.has(words[0] ?? "")) continue;
    const entry = subcommandOfWords(words, content, table) ?? programOfWords(words, content, table).name;
    if (entries.includes(entry)) continue;
    if (entries.length === MAX_CHAIN_ENTRIES || length + entry.length + 1 > MAX_CHAIN_LENGTH) {
      entries.push(CHAIN_MORE);
      break;
    }
    entries.push(entry);
    length += entry.length + 1;
  }
  return entries.length > 0 ? entries.join(",") : null;
}

/** What is sent of a command line: its program, its subcommand, and the chain of all it runs. */
export interface CommandReading {
  program: CommandProgram;
  subcommand: string | null;
  chain: string | null;
}

/**
 * Reads a command line once for everything sent of it. The program and the
 * subcommand are the command that matters: the first past `cd x &&`,
 * `VAR=value`, a printed label, a wait, a condition and the shell code
 * around it (`if …; then git pull; fi` is `git pull`). `other` and no
 * subcommand for a line that runs nothing else.
 */
export function readCommand(command: string, content: boolean, table: ProgramTable): CommandReading {
  const commands = runCommands(command);
  const main = mainOf(commands);
  return {
    program: main ? programOfWords(main, content, table) : UNKNOWN,
    subcommand: main ? subcommandOfWords(main, content, table) : null,
    chain: chainOf(commands, content, table),
  };
}

/** The subcommand of a command line's command that matters; see `readCommand`. */
export function commandSubcommand(command: string, content: boolean, table: ProgramTable): string | null {
  return readCommand(command, content, table).subcommand;
}
