/**
 * Which program a shell command ran: the list of known programs, the
 * setting that adds to it, and how a command line is read for its program.
 */
import { describe, expect, it } from "vitest";
import { commandProgram, commandSubcommand, exitOneIsAnswer, readCommand, invalidPrograms, programsMessage, programTable } from "../src/core/trace/programs.js";
import { programOf, simpleCommands, unwrapCommand } from "../src/core/trace/shell.js";
import { GLOBAL_OPTIONS, SCRIPT_NAMES, SUBCOMMANDS } from "../src/core/trace/subcommands.js";

const DEFAULTS = programTable(null);
const program = (command: string, content = false, table = DEFAULTS) =>
  commandProgram(unwrapCommand(command), content, table);
const subcommand = (command: string, content = false, table = DEFAULTS) =>
  commandSubcommand(unwrapCommand(command), content, table);

describe("the program of a command", () => {
  it.each([
    ["git status", "git", "vcs"],
    ["npm test", "npm", "package"],
    ["pnpm install --frozen-lockfile", "pnpm", "package"],
    ["python3 script.py", "python", "runtime"],
    ["pip3 install -r requirements.txt", "pip", "package"],
    ["make -j8", "make", "build"],
    ["vitest run", "vitest", "test"],
    ["eslint .", "eslint", "lint"],
    ["rg -n TODO src", "rg", "search"],
    ["ls -la", "ls", "file"],
    ["curl -s https://example.com", "curl", "network"],
    ["kubectl get pods", "kubectl", "cloud"],
    ["sleep 5", "sleep", "system"],
    ["bash scripts/build.sh", "bash", "shell"],
    ["bb thread list", "bb", "agent"],
  ])("names %s after %s (%s)", (command, name, category) => {
    expect(program(command)).toEqual({ name, category });
  });

  it("takes the first command that matters, past setup and assignments", () => {
    expect(program("cd app && npm test")).toEqual({ name: "npm", category: "package" });
    expect(program("export CI=1; FOO=bar cargo test")).toEqual({ name: "cargo", category: "package" });
    expect(program("mkdir -p out && cp a out/")).toEqual({ name: "cp", category: "file" });
    expect(program("git diff | head -50")).toEqual({ name: "git", category: "vcs" });
    expect(program('echo "== tests =="; npm test')).toEqual({ name: "npm", category: "package" });
    expect(program('echo "$PATH"')).toEqual({ name: "echo", category: "system" });
  });

  it("falls back to a setup command when that is all there is", () => {
    expect(program("cd /tmp")).toEqual({ name: "cd", category: "system" });
    expect(program("mkdir -p build")).toEqual({ name: "mkdir", category: "file" });
    expect(program("cat > notes.txt <<EOF\nsome text\nEOF")).toEqual({ name: "cat", category: "file" });
  });

  it("looks past a path and a Windows extension, and through a version suffix", () => {
    expect(program("/usr/bin/git log")).toEqual({ name: "git", category: "vcs" });
    expect(program("node_modules/.bin/jest --ci")).toEqual({ name: "jest", category: "test" });
    expect(program("Git.exe status")).toEqual({ name: "git", category: "vcs" });
    expect(program("python3.12 -V")).toEqual({ name: "python", category: "runtime" });
    expect(program("clang-17 -c a.c")).toEqual({ name: "clang", category: "build" });
  });

  it("looks through wrappers to a known program they run", () => {
    expect(program("npx --yes vitest run")).toEqual({ name: "vitest", category: "test" });
    expect(program("bunx tsc --noEmit")).toEqual({ name: "tsc", category: "build" });
    expect(program("pnpm exec playwright test")).toEqual({ name: "playwright", category: "test" });
    expect(program("uv run pytest -q")).toEqual({ name: "pytest", category: "test" });
    expect(program("uvx ruff check")).toEqual({ name: "ruff", category: "lint" });
    expect(program("sudo -E apt-get install -y jq")).toEqual({ name: "apt-get", category: "package" });
    expect(program("env -i PATH=/bin node x.js")).toEqual({ name: "node", category: "runtime" });
    expect(program("time timeout 30s nice -n 10 cargo build")).toEqual({ name: "cargo", category: "package" });
    expect(program("python -m pytest tests")).toEqual({ name: "pytest", category: "test" });
    expect(program("bundle exec rspec")).toEqual({ name: "rspec", category: "test" });
  });

  it("keeps the wrapper when what it runs is not on the list", () => {
    expect(program("npx create-something my-app")).toEqual({ name: "npx", category: "package" });
    expect(program("sudo ./install.sh")).toEqual({ name: "sudo", category: "system" });
    expect(program("python manage.py migrate")).toEqual({ name: "python", category: "runtime" });
    // A package script's name is not a program, even when it reads like one.
    expect(program("npm run test")).toEqual({ name: "npm", category: "package" });
  });

  it("reads the script of a shell a provider wrapped it in", () => {
    expect(program("/bin/bash -lc 'cd repo && git status'")).toEqual({ name: "git", category: "vcs" });
    expect(commandProgram(unwrapCommand(["zsh", "-c", "rg foo"]), false, DEFAULTS)).toEqual({
      name: "rg",
      category: "search",
    });
  });

  it("reads inside shell code, and is other for an empty line", () => {
    expect(program("for f in *.ts; do eslint $f; done")).toEqual({ name: "eslint", category: "lint" });
    expect(program("if true; then git pull; fi")).toEqual({ name: "git", category: "vcs" });
    expect(program("")).toEqual({ name: "other", category: "other" });
  });

  it("is other without content for any program not on the list", () => {
    for (const command of ["./scripts/release.sh", "/Users/me/bin/tool --x", "my-secret-tool", "$(which foo) bar"]) {
      expect(program(command)).toEqual({ name: "other", category: "other" });
    }
  });

  it("with content, keeps a plain basename not on the list, and nothing else", () => {
    expect(program("./scripts/release.sh --dry-run", true)).toEqual({ name: "release.sh", category: "other" });
    expect(program("/Users/me/bin/tool", true)).toEqual({ name: "tool", category: "other" });
    expect(program("$(which foo) bar", true)).toEqual({ name: "other", category: "other" });
    expect(program("'my tool' --x", true)).toEqual({ name: "other", category: "other" });
    expect(program("git status", true)).toEqual({ name: "git", category: "vcs" });
    expect(program("ghp_abcdefghijklmnopqrstuvwxyz0123456789 --x", true)).toEqual({ name: "other", category: "other" });
  });

  it("skips POSIX shell # comments while keeping mid-word, quoted and escaped # intact", () => {
    expect(program("# Check git status\ngit status")).toEqual({ name: "git", category: "vcs" });
    expect(program("# step 1\n# step 2\ngit status")).toEqual({ name: "git", category: "vcs" });
    expect(program("git status # trailing comment")).toEqual({ name: "git", category: "vcs" });
    expect(simpleCommands("git status # done\nnpm test")).toEqual([
      ["git", "status"],
      ["npm", "test"],
    ]);

    for (const commentsOnly of ["# only a comment", "# line 1\n# line 2", "   # indented comment"]) {
      expect(program(commentsOnly)).toEqual({ name: "other", category: "other" });
      expect(program(commentsOnly, true)).toEqual({ name: "other", category: "other" });
      expect(exitOneIsAnswer(commentsOnly, DEFAULTS)).toBe(false);
    }

    expect(simpleCommands("echo foo#bar")).toEqual([["echo", "foo#bar"]]);
    expect(simpleCommands("git checkout issue#123")).toEqual([["git", "checkout", "issue#123"]]);
    expect(program("git checkout issue#123")).toEqual({ name: "git", category: "vcs" });
    expect(simpleCommands('echo "# not a comment" && git status')).toEqual([
      ["echo", "# not a comment"],
      ["git", "status"],
    ]);
    expect(program('echo "# not a comment" && git status')).toEqual({ name: "git", category: "vcs" });
    expect(simpleCommands("echo '# not a comment' && git status")).toEqual([
      ["echo", "# not a comment"],
      ["git", "status"],
    ]);
    expect(program("echo '# not a comment' && git status")).toEqual({ name: "git", category: "vcs" });
    expect(simpleCommands("echo \\#literal")).toEqual([["echo", "#literal"]]);
    expect(simpleCommands("echo ${var#prefix}")).toEqual([["echo", "${var#prefix}"]]);

    expect(exitOneIsAnswer("grep foo bar\n# done", DEFAULTS)).toBe(true);
    expect(exitOneIsAnswer("grep foo bar # done", DEFAULTS)).toBe(true);
  });
});

describe("a wrapper's options and a project's own files", () => {
  it.each([
    ["timeout -s KILL 30 npm test", "npm", "package"],
    ["timeout --signal=KILL 30 npm test", "npm", "package"],
    ["sudo -u git ls /srv", "ls", "file"],
    ["sudo -n true", "true", "system"],
    ["env -u CI FOO=1 pytest -q", "pytest", "test"],
    ["nice -n 10 make", "make", "build"],
    ["xargs -n 1 -I {} rm {}", "rm", "file"],
    ["xargs -I % git add %", "git", "vcs"],
    ["xargs --replace rm", "rm", "file"],
    ["uv run -w rich pytest", "pytest", "test"],
    ["dotenv -c dev -- npm start", "npm", "package"],
    ["timeout 300 ./gradlew test", "gradlew", "package"],
    ["bin/bundle exec rspec", "rspec", "test"],
    ["xargs -n 1 rm", "rm", "file"],
    ["npx -p eslint prettier .", "prettier", "lint"],
    ["npx --yes -p typescript tsc --version", "tsc", "build"],
    ["npx --package=typescript -- tsc -v", "tsc", "build"],
    ["uvx --from ruff black .", "black", "lint"],
    ["uv run --with rich pytest", "pytest", "test"],
    ["conda run -n jest pytest", "pytest", "test"],
    ["pnpm --filter eslint exec vitest", "vitest", "test"],
    ["python3 -m pytest -q", "pytest", "test"],
    ["python3 -W ignore -m pytest", "pytest", "test"],
    ["python3 train.py -m git", "python", "runtime"],
    ["python3 -c 'import git' -m git", "python", "runtime"],
  ])("names %s after %s (%s)", (command, name, category) => {
    expect(program(command)).toEqual({ name, category });
  });

  it("keeps a wrapper's own name when what it runs is not on the list", () => {
    expect(program("sudo -u git ./deploy.sh")).toEqual({ name: "sudo", category: "system" });
    expect(program("timeout -s KILL 30 ./run-all")).toEqual({ name: "timeout", category: "system" });
  });

  it.each([
    "./scripts/test --all",
    "bin/start",
    "./test2",
    "scripts/install.sh && true",
    "tools/scripts/test",
    "../bin/start",
    "/Users/me/repo/scripts/test",
    "$ROOT/scripts/install",
  ])("does not take the project's own %s for a built-in program", (command) => {
    expect(program(command)).toEqual({ name: "other", category: "other" });
  });

  it.each([
    ["/usr/bin/git status", "git", "vcs"],
    ["/usr/bin/test -f x", "test", "system"],
    ["/opt/homebrew/bin/rg -n x", "rg", "search"],
    ["node_modules/.bin/jest --ci", "jest", "test"],
    ["./node_modules/.bin/next build", "next", "build"],
    [".venv/bin/python3 -m pytest", "pytest", "test"],
    ["./vendor/bin/phpunit", "phpunit", "test"],
    ["./gradlew build", "gradlew", "package"],
    ["./mvnw -q test", "mvnw", "package"],
    ["./configure --prefix=/usr", "configure", "build"],
    ["bin/rails test", "rails", "runtime"],
    ["tools/git status", "git", "vcs"],
    ["~/.pyenv/shims/python -m pytest", "pytest", "test"],
    ["/usr/libexec/git-core/git status", "git", "vcs"],
    ['"C:\\Program Files\\Git\\cmd\\git.exe" status', "git", "vcs"],
    ['"C:\\Windows\\System32\\find.exe" /c x', "find", "search"],
  ])("names the program given by path in %s", (command, name, category) => {
    expect(program(command)).toEqual({ name, category });
  });

  it("keeps a common name the user added, wherever it lives", () => {
    const table = programTable("test:system start");
    expect(program("./scripts/test --all", false, table)).toEqual({ name: "test", category: "system" });
    expect(program("bin/start", false, table)).toEqual({ name: "start", category: "custom" });
  });

  it("reads past a long heredoc or quoted text to the command that matters", () => {
    const long = "x".repeat(26_000);
    expect(program(`cat > f.txt <<'EOF'\n${long}\nEOF\nnpm test`)).toEqual({ name: "npm", category: "package" });
    expect(program(`echo '${long}' > f; pytest`)).toEqual({ name: "pytest", category: "test" });
    expect(program(`FOO=$(${long}) npm test`)).toEqual({ name: "npm", category: "package" });
    // A heredoc cut off before its end runs to the end.
    expect(program("cat <<EOF | kubectl apply -f -\nkind: Pod\nnpm test")).toEqual({ name: "kubectl", category: "cloud" });
  });

  it("reads a very long command line without stalling", () => {
    const started = Date.now();
    expect(program("npm test\n" + "cat <<A x\n".repeat(40_000))).toEqual({ name: "npm", category: "package" });
    expect(program("cat <<A x\n".repeat(40_000))).toBeDefined();
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("reads a command line of many finished heredocs in one pass", () => {
    const started = Date.now();
    // 50,000 heredocs that each end: looking for each end from the top took seconds.
    expect(simpleCommands("cat <<A\nbody\nA\n".repeat(50_000) + "npm test").at(-1)).toEqual(["npm", "test"]);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe("the programs setting", () => {
  it("adds plain names as custom, or in the category given", () => {
    const table = programTable("deploy-acme, release.sh  ship:deploy\nGit:mine");
    expect(program("./bin/deploy-acme --prod", false, table)).toEqual({ name: "deploy-acme", category: "custom" });
    expect(program("./scripts/release.sh", false, table)).toEqual({ name: "release.sh", category: "custom" });
    expect(program("ship it", false, table)).toEqual({ name: "ship", category: "deploy" });
    // A user's category replaces the default one; names are matched in any case.
    expect(program("git status", false, table)).toEqual({ name: "git", category: "mine" });
  });

  it("looks through a wrapper to a program the user added", () => {
    const table = programTable("my-runner");
    expect(program("npx my-runner --all", false, table)).toEqual({ name: "my-runner", category: "custom" });
  });

  it("ignores entries that are not plain names", () => {
    const table = programTable("./x.sh /usr/bin/tool a:1x c:: ok-tool");
    expect(table.has("./x.sh")).toBe(false);
    expect(table.has("x.sh")).toBe(false);
    expect(table.has("a")).toBe(false);
    expect(table.get("ok-tool")).toBe("custom");
    expect(programTable("")).toBe(DEFAULTS);
    expect(programTable(undefined)).toBe(DEFAULTS);
    expect(programTable(42)).toBe(DEFAULTS);
  });

  it("names the entries it refuses", () => {
    expect(invalidPrograms("git, my-tool:deploy, tool_2")).toEqual([]);
    expect(invalidPrograms("./x.sh, ok, -flag, a:1x, ünï")).toEqual(["./x.sh", "-flag", "a:1x", "ünï"]);
    const message = programsMessage(invalidPrograms("./x.sh"));
    expect(message).toContain('"./x.sh"');
    expect(message).toContain("my-tool:deploy");
  });
});

describe("the subcommand of a command", () => {
  it.each([
    ["git commit -m 'fix the thing'", "git commit"],
    ["git status --short", "git status"],
    ["git stash pop", "git stash pop"],
    ["git stash -m wip", "git stash"],
    ["git worktree add ../x -b y", "git worktree add"],
    ["gh pr create --title t --body b", "gh pr create"],
    ["gh pr view 123 --json title", "gh pr view"],
    ["gh run watch 123", "gh run watch"],
    ["gh api repos/acme/app/pulls", "gh api"],
    ["npm install", "npm install"],
    ["npm i -D vitest", "npm install"],
    ["npm ci", "npm ci"],
    ["npm test -- --grep x", "npm test"],
    ["npm run test", "npm run test"],
    ["npm run -s typecheck", "npm run typecheck"],
    ["pnpm lint", "pnpm lint"],
    ["pnpm --filter web build", "pnpm build"],
    ["pnpm add zod", "pnpm add"],
    ["yarn build", "yarn build"],
    ["bun run dev", "bun run dev"],
    ["cargo build --release", "cargo build"],
    ["cargo t", "cargo test"],
    ["cargo +nightly clippy -- -D warnings", "cargo clippy"],
    ["go test ./...", "go test"],
    ["go mod tidy", "go mod tidy"],
    ["uv pip install rich", "uv pip install"],
    ["uv sync", "uv sync"],
    ["pip3 install -r requirements.txt", "pip install"],
    ["python3 -m pip install rich", "pip install"],
    ["docker compose -f dev.yml up -d", "docker compose up"],
    ["docker run --rm -it alpine sh", "docker run"],
    ["kubectl -n prod get pods", "kubectl get"],
    ["kubectl rollout restart deploy/web", "kubectl rollout restart"],
    ["terraform -chdir=infra plan", "terraform plan"],
    ["tofu apply", "tofu apply"],
    ["make -j 8 test", "make test"],
    ["brew install jq", "brew install"],
  ])("reads %s as %s", (command, expected) => {
    expect(subcommand(command)).toBe(expected);
  });

  it("skips global options before the subcommand", () => {
    expect(subcommand("git -C /some/dir -c user.name=x --no-pager log --oneline")).toBe("git log");
    expect(subcommand("git --git-dir=/x/.git status")).toBe("git status");
    expect(subcommand("docker --context remote ps")).toBe("docker ps");
    expect(subcommand("docker -H ssh://host compose -p proj --env-file .env down")).toBe("docker compose down");
    expect(subcommand("npm --prefix web -w app run build")).toBe("npm run build");
    expect(subcommand("cargo --config build.jobs=2 -Z unstable-options build")).toBe("cargo build");
  });

  it("looks through the same wrappers and setup as the program", () => {
    expect(subcommand("cd app && git commit -m x")).toBe("git commit");
    expect(subcommand("/bin/bash -lc 'cd repo && git push origin main'")).toBe("git push");
    expect(subcommand("sudo -u deploy docker compose pull")).toBe("docker compose pull");
    expect(subcommand("time timeout 30 npm test")).toBe("npm test");
    expect(subcommand("CI=1 /usr/bin/git fetch")).toBe("git fetch");
    expect(subcommand('echo "== push =="; git push')).toBe("git push");
    expect(subcommand("uv run python -m pip list")).toBe("pip list");
    expect(subcommand("Git.exe status")).toBe("git status");
  });

  it("takes the first command that matters on a compound line", () => {
    expect(subcommand("git add -A && git commit -m x && git push")).toBe("git add");
    expect(subcommand("npm ci; npm test")).toBe("npm ci");
    expect(subcommand("git diff | head -50")).toBe("git diff");
    expect(subcommand("ls && git status")).toBeNull();
  });

  it("sends other for a subcommand not on the list, and leaves off a second word not on its list", () => {
    expect(subcommand("git my-alias --x")).toBe("git other");
    expect(subcommand("pnpm deploy-acme-prod")).toBe("pnpm other");
    expect(subcommand("make acme-target")).toBe("make other");
    expect(subcommand("cargo $(echo build)")).toBe("cargo other");
    expect(subcommand("npm run deploy-acme-prod")).toBe("npm run");
    expect(subcommand("npm run test:unit")).toBe("npm run");
    expect(subcommand("gh pr frobnicate")).toBe("gh pr");
    expect(subcommand("git stash")).toBe("git stash");
  });

  it("is null for a program without a list and a line without a subcommand", () => {
    expect(subcommand("ls -la")).toBeNull();
    expect(subcommand("python manage.py migrate")).toBeNull();
    expect(subcommand("./scripts/make test")).toBeNull();
    expect(subcommand("my-tool build")).toBeNull();
    expect(subcommand("git --version")).toBeNull();
    expect(subcommand("git -C dir")).toBeNull();
    expect(subcommand("")).toBeNull();
  });

  it("with content, sends a plain word not on the list, and nothing that is not plain", () => {
    expect(subcommand("git my-alias", true)).toBe("git my-alias");
    expect(subcommand("npm run test:unit", true)).toBe("npm run test:unit");
    expect(subcommand("gh pr frobnicate", true)).toBe("gh pr frobnicate");
    expect(subcommand("npm i", true)).toBe("npm install");
    expect(subcommand("cargo $(echo build)", true)).toBe("cargo other");
    expect(subcommand("npm run ./x/y", true)).toBe("npm run");
    expect(subcommand("git ghp_abcdefghijklmnopqrstuvwxyz0123456789", true)).toBe("git other");
  });

  it("follows a program the user recategorized", () => {
    expect(subcommand("git push", false, programTable("git:mine"))).toBe("git push");
  });
});

describe("the lists of subcommands", () => {
  const programs = Object.keys(SUBCOMMANDS);
  const lists = Object.values(SUBCOMMANDS);
  const all = lists.flatMap((list) => [
    ...list.names,
    ...Object.keys(list.verbs ?? {}),
    ...Object.values(list.verbs ?? {}).flat(),
    ...Object.keys(list.aliases ?? {}),
    ...Object.values(list.aliases ?? {}),
  ]);

  it("covers programs on the list only", () => {
    expect(programs.length).toBeGreaterThanOrEqual(200);
    for (const name of programs) expect(DEFAULTS.has(name), name).toBe(true);
    for (const key of Object.keys(GLOBAL_OPTIONS)) expect(DEFAULTS.has(key.split(" ")[0] ?? ""), key).toBe(true);
  });

  it("holds only plain words that the reading can match", () => {
    for (const word of [...all, ...SCRIPT_NAMES]) {
      // A word with `-` or `+` first would be skipped as an option, and never matched.
      expect(word, word).toMatch(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/);
    }
  });

  it("gives each subcommand with verbs a place among its program's subcommands", () => {
    for (const [program, list] of Object.entries(SUBCOMMANDS)) {
      for (const sub of Object.keys(list.verbs ?? {})) {
        expect(list.names.includes(sub) || (list.scripts === true && SCRIPT_NAMES.includes(sub)), `${program} ${sub}`).toBe(true);
      }
      for (const [alias, target] of Object.entries(list.aliases ?? {})) {
        expect(list.names.includes(target), `${program} ${alias}`).toBe(true);
      }
    }
  });
});

describe("the subcommands of more programs", () => {
  it.each([
    ["circleci config validate", "circleci config validate"],
    ["circleci local execute build", "circleci local execute"],
    ["glab mr create --fill", "glab mr create"],
    ["gt submit --stack", "gt submit"],
    ["gt ss", "gt submit"],
    ["jj git push -b main", "jj git push"],
    ["sentry issue view PROJ-1", "sentry issue view"],
    ["sentry-cli sourcemaps upload ./dist", "sentry-cli sourcemaps upload"],
    ["claude mcp add docs -- npx docs-server", "claude mcp add"],
    ["codex e 'fix the bug'", "codex exec"],
    ["agy models", "agy models"],
    ["cursor-agent status", "cursor-agent status"],
    ["opencode run 'do it'", "opencode run"],
    ["droid exec 'do it'", "droid exec"],
    ["aws --profile prod s3 cp a s3://b/c", "aws s3 cp"],
    ["aws sts get-caller-identity", "aws sts get-caller-identity"],
    ["gcloud --project p run deploy web --source .", "gcloud run deploy"],
    ["az aks get-credentials -g rg -n c", "az aks get-credentials"],
    ["./gradlew --no-daemon assembleDebug", "gradlew assembleDebug"],
    ["mvn -q -pl core clean install", "mvn clean"],
    ["dotnet add package Serilog", "dotnet add package"],
    ["flutter build apk --release", "flutter build apk"],
    ["deno task dev", "deno task dev"],
    ["turbo run build --filter web", "turbo run build"],
    ["nx affected -t test", "nx affected test"],
    ["npx prisma migrate dev --name init", "prisma migrate dev"],
    ["wrangler d1 execute db --command 'select 1'", "wrangler d1 execute"],
    ["vercel env pull .env.local", "vercel env pull"],
    ["supabase db push", "supabase db push"],
    ["fly deploy", "fly deploy"],
    ["pulumi stack select prod", "pulumi stack select"],
    ["helm repo update", "helm repo update"],
    ["kind create cluster --name x", "kind create cluster"],
    ["systemctl --user restart app.service", "systemctl restart"],
    ["sudo ip addr show", "ip address"],
    ["tmux new -s work", "tmux new-session"],
    ["xcrun simctl boot 'iPhone 16'", "xcrun simctl boot"],
    ["mise run test", "mise run test"],
    ["rails g model User", "rails generate"],
    ["ollama pull llama3", "ollama pull"],
    ["cf workers deployments", "cf workers deployments"],
    ["cf d1 query db --sql 'select 1'", "cf d1 query"],
    ["cloudflare auth whoami", "cloudflare auth whoami"],
    ["cf push my-app", "cf push"],
    ["resend emails send --to a@b.c", "resend emails send"],
    ["resend domains verify d_123", "resend domains verify"],
    ["render deploys create srv-123", "render deploys create"],
    ["render services list -o json", "render services list"],
    ["awslocal s3 ls", "awslocal s3 ls"],
    ["aws bedrock-runtime converse --model-id x", "aws bedrock-runtime converse"],
    ["aws route53resolver list-resolver-endpoints", "aws route53resolver"],
    ["eb deploy prod", "eb deploy"],
    ["copilot svc deploy --name api", "copilot svc deploy"],
    ["aws-vault exec prod -- aws s3 ls", "aws-vault exec"],
    ["localstack start -d", "localstack start"],
    ["s5cmd cp 's3://b/*' .", "s5cmd cp"],
    ["rain deploy stack.yml", "rain deploy"],
    ["q chat", "q chat"],
    ["mmx video generate --prompt x", "mmx video generate"],
    ["mcode exec review", "mcode exec review"],
    ["qwen mcp list", "qwen mcp"],
    ["kimi provider add", "kimi provider add"],
    ["dsh tui", "dsh tui"],
    ["dsh my-profile", "dsh other"],
    ["trae-cli run 'fix it'", "trae-cli run"],
    ["zcode hooks trust", "zcode hooks trust"],
  ])("reads %s as %s", (command, expected) => {
    expect(subcommand(command)).toBe(expected);
  });

  it("sends no subcommand for a common Linux command, whose next word is a path or pattern", () => {
    for (const command of ["sed -i s/a/b/ file", "grep -rn secret .", "ls -la /secret", "dd if=/dev/zero of=x bs=1M"]) {
      expect(subcommand(command)).toBeNull();
    }
    expect(program("dd if=/dev/zero of=x bs=1M")).toEqual({ name: "dd", category: "system" });
  });

  it("names the coding agents of the major labs", () => {
    for (const name of ["claude", "codex", "gemini", "grok", "vibe", "kiro-cli", "q", "copilot", "qwen", "kimi", "dsh", "zcode", "mmx", "mcode", "trae-cli", "opencode", "aider", "cline"]) {
      expect(program(`${name} --help`), name).toEqual({ name, category: "agent" });
    }
  });
});

describe("compound lines", () => {
  it("reads past a background job, a wait, and a subshell", () => {
    expect(subcommand("sleep 30 && gh run view 123")).toBe("gh run view");
    expect(program("sleep 30 && gh run view 123")).toEqual({ name: "gh", category: "vcs" });
    expect(subcommand("npm run dev & sleep 5 && curl localhost:3000")).toBe("npm run dev");
    expect(subcommand("sleep 5 & git push")).toBe("git push");
    expect(subcommand("(cd web && npm ci) && npm test")).toBe("npm ci");
    expect(subcommand("time (make test)")).toBe("make test");
    expect(subcommand("npm test > out.log 2>&1 &")).toBe("npm test");
    expect(subcommand("{ git status; git log; } | head")).toBe("git status");
    expect(simpleCommands("(cd web && npm ci)")).toEqual([["cd", "web"], ["npm", "ci"]]);
  });

  it("still names a wait or a label when that is all there is", () => {
    expect(program("sleep 5")).toEqual({ name: "sleep", category: "system" });
    expect(program("wait")).toEqual({ name: "wait", category: "system" });
    expect(program("time")).toEqual({ name: "time", category: "system" });
  });

  it("reads the body of a function defined on the line", () => {
    expect(program("spawn() { git push; }")).toEqual({ name: "git", category: "vcs" });
  });
});

describe("shell code", () => {
  const read = (command: string, content = false) => readCommand(unwrapCommand(command), content, DEFAULTS);

  it.each([
    ["if [ -f x ]; then git pull; fi", "git pull"],
    ['for f in *; do git add "$f"; done', "git add"],
    ["for f in *; do git add $f; done && git commit -m x", "git add"],
    ["while read -r f; do git add \"$f\"; done < list.txt", "git add"],
    ["until curl -sf localhost:3000; do sleep 1; done; npm test", "npm test"],
    ["if git diff --quiet; then echo clean; else git commit -am wip; fi", "git commit"],
    ["if a; then b; elif git fetch; then git rebase; fi", null],
    ["if [ -d node_modules ]; then :; else npm ci; fi", "npm ci"],
    ["! git diff --quiet && git commit -am x", "git diff"],
    ["[[ -f package.json ]] && npm install", "npm install"],
    ["[[ $a == x && $b == y ]] && git pull", "git pull"],
    ["test -f Makefile && make build", "make build"],
    ["for ((i=0; i<3; i++)); do git fetch; done", "git fetch"],
    ["deploy() { git push; }; deploy", "git push"],
    ["function deploy { git push; }", "git push"],
    ["if true; then\n  if false; then\n    npm test\n  fi\nfi", "npm test"],
    ["cat <<'EOF' > x.sh\nif true; then rm -rf /; fi\nEOF\ngit status", "git status"],
  ])("reads %j as %s", (command, expected) => {
    expect(read(command).subcommand).toBe(expected);
  });

  it("never takes a condition's words, a for list or a case pattern for a command", () => {
    expect(read("if git push; then echo ok; fi").program).toEqual({ name: "echo", category: "system" });
    expect(read("if git push; then echo ok; fi").subcommand).toBeNull();
    expect(read("while git fetch; do sleep 60; done").subcommand).toBeNull();
    expect(read("for p in git npm cargo; do echo $p; done").chain).toBeNull();
    const cased = read('case "$1" in git) echo a;; npm) echo b;; esac; make test');
    expect(cased.subcommand).toBe("make test");
    expect(cased.chain).toBe("make test");
    expect(read("case $x in\n  push) git push ;;\nesac").program).toEqual({ name: "other", category: "other" });
  });

  it("names a span with content capture after the program inside shell code", () => {
    expect(programOf("if [ -f x ]; then git pull; fi")).toBe("git");
    expect(programOf("for f in *; do eslint $f; done")).toBe("eslint");
    expect(programOf("if git pull")).toBe("shell");
  });

  it("takes a keyword as an argument for an argument", () => {
    expect(read("echo done && git push").subcommand).toBe("git push");
    expect(read('git commit -m "if then fi"').subcommand).toBe("git commit");
    expect(read("git commit -m if then").subcommand).toBe("git commit");
    expect(read("grep -rn done src").program).toEqual({ name: "grep", category: "search" });
  });

  it("falls back to other for a construct that never ends, and never throws", () => {
    expect(read("if git pull").program).toEqual({ name: "other", category: "other" });
    expect(read("for f in a b").program).toEqual({ name: "other", category: "other" });
    expect(read("case x in a) git push").program).toEqual({ name: "other", category: "other" });
    expect(read("[[ -f x && git push").program).toEqual({ name: "other", category: "other" });
    expect(read("if true; then git pull").subcommand).toBe("git pull");
    expect(read("fi; done; esac; then; do").program).toEqual({ name: "other", category: "other" });
  });

  it("reads any line made of shell words without throwing, and sends only plain words", () => {
    const tokens = [
      "if", "then", "else", "elif", "fi", "for", "in", "do", "done", "while", "until", "case", "esac", ";;", ";",
      "&&", "||", "|", "&", "(", ")", "{", "}", "[[", "]]", "[", "]", "!", "f()", "function", "git", "push",
      "npm", "run", "secret-x", "x)", '"', "'", "\\", "$(", "`", "<<EOF", "EOF", "\n", "=", "A=1", "--", "-m",
    ];
    let seed = 7;
    const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648);
    const sent = /^(?:[a-z0-9][a-z0-9._:-]*(?: [a-z0-9][a-z0-9._:-]*){0,2}|…)$/i;
    for (let line = 0; line < 3000; line++) {
      const length = next() % 24;
      const command = Array.from({ length }, () => tokens[next() % tokens.length]).join(" ");
      const reading = read(command);
      expect(reading.program.name, command).toMatch(/^[a-z0-9][a-z0-9._+-]*$/);
      expect(reading.subcommand === null || sent.test(reading.subcommand), command).toBe(true);
      for (const entry of reading.chain?.split(",") ?? []) expect(entry, command).toMatch(sent);
      expect(reading.chain ?? "", command).not.toContain("secret");
      expect(reading.subcommand ?? "", command).not.toContain("secret");
    }
  });
});

describe("the chain of a command line", () => {
  const chain = (command: string, content = false) => readCommand(unwrapCommand(command), content, DEFAULTS).chain;

  it.each([
    ["git add -A && git commit -m x && git push", "git add,git commit,git push"],
    ["cd app && npm ci && npm test", "npm ci,npm test"],
    ["git diff | head -50", "git diff,head"],
    ["npm run dev & sleep 5 && curl localhost:3000", "npm run dev,sleep,curl"],
    ["git fetch && git rebase origin/main || git rebase --abort", "git fetch,git rebase"],
    ['echo "== tests =="; npm test', "npm test"],
    ["[[ -f x ]] && npm install", "npm install"],
    ['for f in *; do git add "$f"; done; git commit -m x', "git add,git commit"],
    ["./scripts/secret-deploy.sh && git push", "other,git push"],
    ["git status", "git status"],
    ["ls -la", "ls"],
    ["cd /tmp", null],
    ["echo hi", null],
    ["", null],
  ])("reads %j as %s", (command, expected) => {
    expect(chain(command)).toBe(expected);
  });

  it.each([
    ['jq . <<< "foo"\nnpm test', "jq,npm test"],
    ["x=$((a << b))\nmake build", "make build"],
    ["((a << b))\nmake build", "make build"],
    ["cat <<MISSING\nnpm test", "npm test"],
    ["cat <<MISSING\ncat <<EOF\ngit push\nEOF\nnpm test", "npm test"],
    ["cat <<A <<B\ngit push\nA\ngit pull\nB\nnpm test", "npm test"],
    ['printf "<<EOF"\nnpm test\nEOF', "npm test,other"],
    ['bash -c "git status" && git push', "git status,git push"],
    ["sh -c 'git status # script comment' shell arg; git push", "git status,git push"],
  ])("keeps the commands that run in %j", (command, expected) => {
    const reading = readCommand(unwrapCommand(command), false, DEFAULTS);
    expect(reading.chain).toBe(expected);
    expect(reading.program.name).toBe(expected.split(/[ ,]/)[0]);
  });

  it.each([
    ["<<EOF-1", "EOF", "EOF-1"],
    ["<<END.marker", "END", "END.marker"],
    ["<<'END MARKER'", "END MARKER ", "END MARKER"],
    ['<<"END MARKER"', " END MARKER", "END MARKER"],
    ['<<"END\\"MARKER"', "END", 'END"MARKER'],
    ["<<EOF'-1'", "\tEOF-1", "EOF-1"],
    ["<<END\\ MARKER", "END", "END MARKER"],
    ["<<-'END MARKER'", " END MARKER", "\tEND MARKER"],
    ["<<''", " ", ""],
  ])("skips the body up to the exact terminator for %s", (opener, near, end) => {
    const command = `cat ${opener}\ngit push\n${near}\ngit pull\n${end}\nnpm test`;
    expect(simpleCommands(command)).toEqual([["cat", "<<…"], ["npm", "test"]]);
    expect(readCommand(command, false, DEFAULTS)).toMatchObject({ program: { name: "npm" }, chain: "npm test" });
  });

  it.each(["constructor", "valueOf", "toString", "__proto__"])("looks up %s without consulting prototypes", (word) => {
    const table = programTable(word);
    const name = word.toLowerCase();
    const expected = name === "__proto__" ? "other" : name;
    expect(readCommand(`${word} arg && git status`, false, table).chain).toBe(`${expected},git status`);
    expect(readCommand(`sudo ${word} arg`, false, table)).toMatchObject({
      program: { name: expected === "other" ? "sudo" : expected },
      subcommand: null,
    });
    expect(subcommand(`npm ${word}`, true)).toBe(`npm ${expected === "other" ? "other" : word}`);
    expect(subcommand(`gh pr ${word}`)).toBe("gh pr");
  });

  it("reads valued flags for both wrappers and subcommands", () => {
    expect(chain("conda --cwd repo run --prefix env pytest")).toBe("pytest");
    expect(chain("docker compose --file test.yml up && docker-compose --file test.yml down")).toBe("docker compose up,docker-compose down");
  });

  it("does not use an earlier program to explain an arithmetic command's exit code", () => {
    expect(exitOneIsAnswer("rg foo; ((a << b))", DEFAULTS)).toBe(false);
  });

  it("handles megabyte-sized near misses for heredocs and shell wrappers", () => {
    const started = performance.now();
    const long = "A".repeat(1_000_000);
    const nearMiss = "cat <<'" + long + "\nnpm test";
    const missing = "cat <<MISSING\n".repeat(74_000) + "npm test";
    const nearDelimiter = `cat <<EOF\n${long}!\nEOF\nnpm test`;
    const tabbedDelimiter = `cat <<-EOF\n${"\t".repeat(1_000_000)}EOF\nnpm test`;
    const nearWrapper = `bash${" ".repeat(1_000_000)}-cx git status`;
    expect(simpleCommands(nearMiss)).toHaveLength(1);
    expect(simpleCommands(missing).at(-1)).toEqual(["npm", "test"]);
    expect(simpleCommands(nearDelimiter).map(([program]) => program)).toEqual(["cat", "npm"]);
    expect(simpleCommands(tabbedDelimiter).at(-1)).toEqual(["npm", "test"]);
    expect(unwrapCommand(nearWrapper)).toBe(nearWrapper);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("cuts a long chain after ten entries, with a last …", () => {
    const programs = ["git status", "npm ci", "npm test", "cargo build", "go test", "make lint", "ls", "pwd", "rg x", "jq .", "curl x", "wc -l"];
    const entries = chain(programs.join(" && "))?.split(",");
    expect(entries).toHaveLength(11);
    expect(entries?.at(-1)).toBe("…");
  });

  it("cuts a chain at 200 characters", () => {
    const long = Array.from({ length: 10 }, (_, index) => `x${"y".repeat(40)}${index}`).join(" && ");
    const value = chain(long, true) ?? "";
    expect(value.length).toBeLessThanOrEqual(202);
    expect(value.endsWith("…")).toBe(true);
  });
});
