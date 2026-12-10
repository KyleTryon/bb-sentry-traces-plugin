/**
 * Reads a shell command line the way a shell would split it, so a command span
 * can be named after the program it runs, and takes off the shell a provider
 * wrapped a command in. Pure: no bb, no I/O.
 */
import { text } from "../text.js";

export function basename(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

const SETUP_COMMANDS = new Set(["cd", "export", "set", "source", ".", "mkdir", "true", ":"]);
const SHELL_KEYWORDS = new Set(["for", "while", "until", "if", "case", "do", "then", "{", "("]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
// A heredoc's body is data, not commands to name the span after. The rest of
// its first line stays (`cat <<EOF > file`, `cat <<EOF | kubectl apply -f -`),
// and the marker becomes a `<<…` word.
const HEREDOC_START = /<<-?[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/;
const HEREDOC_WORD = "<<…";
/** A command line longer than this is read up to here: no real one comes near it. */
const MAX_PARSED_LENGTH = 1_048_576;

/**
 * A command line without its heredoc bodies. A heredoc whose terminator was
 * cut off, as in a clipped command, runs to the end. One pass over the
 * lines, so a line made of thousands of unfinished heredocs costs no more
 * than its length: this runs in bb's own process.
 */
function withoutHeredocs(command: string): string {
  if (!command.includes("<<")) return command;
  const lines = command.split("\n");
  const kept: string[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? "";
    const start = HEREDOC_START.exec(line);
    // The body starts on the next line; a marker on the last line has none.
    if (!start || index === lines.length - 1) {
      kept.push(line);
      continue;
    }
    kept.push(line.slice(0, start.index) + HEREDOC_WORD + line.slice(start.index + start[0].length));
    // Searched from the next line on, never from the top: each line is looked at once.
    let end = index + 1;
    while (end < lines.length && lines[end]?.trim() !== start[2]) end++;
    if (end === lines.length) break;
    index = end;
  }
  return kept.join("\n");
}

/**
 * `cat > file`, `echo … > file`, and `tee` only write a file for the next
 * step, and `cat <<EOF | …` only hands text to the next program.
 */
function writesFile(words: readonly string[]): boolean {
  const [program = ""] = words;
  if (program === "tee") return true;
  if (program === "cat" && words.includes(HEREDOC_WORD)) return true;
  return ["cat", "echo", "printf"].includes(program) && words.some((word) => word.startsWith(">"));
}

/**
 * Splits a command line into simple commands, each a list of words, the way a
 * shell would: quotes, `$(…)`, backticks, and line continuations keep their
 * contents together, `#` comments run to the end of the line, and `&&`, `||`,
 * `|`, `;`, `&`, and newlines separate.
 */
function shellCommands(command: string): string[][] {
  const commands: string[][] = [];
  let words: string[] = [];
  let word = "";
  let inWord = false;
  const endWord = () => {
    if (inWord) words.push(word);
    word = "";
    inWord = false;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };
  for (let index = 0; index < command.length; index++) {
    const char = command.charAt(index);
    const next = command[index + 1];
    if (char === "'") {
      const close = command.indexOf(char, index + 1);
      const end = close === -1 ? command.length : close;
      word += command.slice(index + 1, end);
      inWord = true;
      index = end;
    } else if (char === '"') {
      // Inside double quotes, a backslash escapes `"`, `\\`, `$`, and backticks.
      let end = index + 1;
      for (; end < command.length && command[end] !== '"'; end++) {
        if (command[end] === "\\" && '"\\$`'.includes(command[end + 1] ?? "x")) end++;
        word += command[end] ?? "";
      }
      inWord = true;
      index = end;
    } else if ((char === "$" && next === "(") || char === "`") {
      // Command substitution stays one word, nested parentheses included.
      let depth = 0;
      let end = index;
      for (; end < command.length; end++) {
        const current = command[end];
        if (char === "`" ? current === "`" && end > index : current === ")" && --depth === 0) break;
        if (char !== "`" && current === "(") depth++;
      }
      word += command.slice(index, end + 1);
      inWord = true;
      index = end;
    } else if (char === "\\") {
      if (next !== "\n") {
        word += next ?? "";
        inWord = true;
      }
      index++;
    } else if (char === "&" && (command[index - 1] === ">" || next === ">")) {
      // A redirection such as `2>&1` or `&>`, not a separator.
      word += char;
      inWord = true;
    } else if (char === "\n" || char === ";" || char === "&" || char === "|") {
      endCommand();
      if ((char === "&" || char === "|") && next === char) index++;
    } else if (/\s/.test(char)) {
      endWord();
    } else if (char === "#" && !inWord) {
      // A shell comment runs to the end of the line; mid-word `#` (e.g. `foo#bar`) is not one.
      endCommand();
      const end = command.indexOf("\n", index + 1);
      if (end === -1) break;
      index = end;
    } else if (char === "{" && next === "}" && !inWord) {
      // `xargs -I {} cp {} out/`: a placeholder, not a group.
      word += "{}";
      inWord = true;
      index++;
    } else if ((char === "(" || char === ")" || char === "{" || char === "}") && !inWord) {
      endCommand();
    } else if (char === ")" && !word.endsWith("(")) {
      // A subshell's end right after a word, `(cd web && npm ci)`, ends the command
      // and is not part of the word. `spawn()` keeps its parentheses.
      endCommand();
    } else {
      word += char;
      inWord = true;
    }
  }
  endCommand();
  return commands;
}

/**
 * The simple commands of a command line, each without its `VAR=value`
 * prefixes. A heredoc's body is left out: it is data, not commands.
 */
export function simpleCommands(command: string): string[][] {
  return shellCommands(withoutHeredocs(command.slice(0, MAX_PARSED_LENGTH)))
    .map((words) => words.filter((word) => !ASSIGNMENT.test(word)))
    .filter((words) => words.length > 0);
}

/** Keywords that open a condition or a word list, and the keyword that ends it: `if … then`, `for … do`. */
const OPENING: Readonly<Record<string, string>> = {
  if: "then", elif: "then", while: "do", until: "do", for: "do", select: "do",
};
/** Keywords before a command that runs: `then git pull`, `do git add "$f"`, `! git diff --quiet`. */
const LEADING = new Set(["then", "do", "else", "!"]);
/** Keywords that only close a construct: `fi`, `done < list.txt`, `esac`. */
const CLOSING = new Set(["fi", "done", "esac", "}", "]]", "in", "function"]);

/**
 * The commands a command line runs, its shell code read through: the body of
 * an `if`, `while`, `until`, `for` or `select`, and of a function defined on
 * the line, without the keywords around it. A condition and a `for` list are
 * left out, words of a `[[ … ]]` with `&&` inside it too: they are never what
 * the line is about, and the list may be paths. Everything between `case`
 * and `esac` is left out, as a pattern reads like a command. A construct
 * that never ends leaves out the rest of the line. One pass, no recursion.
 */
export function runCommands(command: string): string[][] {
  const commands: string[][] = [];
  let until: string | null = null;
  let caseDepth = 0;
  let inTest = false;
  for (const simple of simpleCommands(command)) {
    let words: string[] = simple;
    if (caseDepth > 0) {
      if (words[0] === "case") caseDepth++;
      else if (words[0] === "esac") caseDepth--;
      continue;
    }
    if (inTest) {
      inTest = !words.includes("]]");
      continue;
    }
    if (until !== null) {
      if (words[0] !== until) continue;
      until = null;
    }
    while (words.length > 0 && LEADING.has(words[0] ?? "")) words = words.slice(1);
    const first: string = words[0] ?? "";
    if (!first || CLOSING.has(first) || first.endsWith("()")) continue;
    if (first === "case") {
      caseDepth = 1;
      continue;
    }
    const opened: string | undefined = OPENING[first];
    if (opened) {
      until = opened;
      continue;
    }
    if (first === "[[" && !words.includes("]]")) {
      inTest = true;
      continue;
    }
    commands.push(words);
  }
  return commands;
}

/** Shell code rather than one program: a loop, a conditional, a function definition (`spawn() {`). */
export function isShellCode(program: string): boolean {
  return SHELL_KEYWORDS.has(program) || program.endsWith("()");
}

/** A command that only sets up the next one: `cd x`, `export`, `cat > file`, `tee`. */
export function isSetup(words: readonly string[]): boolean {
  const [program = ""] = words;
  return !program || program.startsWith("-") || SETUP_COMMANDS.has(program) || writesFile(words);
}

/**
 * The words of the part of a command line that matters, past `cd x &&`,
 * `VAR=value`, and file setup. Empty for a shell loop or conditional.
 */
function commandWords(command: string): string[] {
  for (const words of runCommands(command)) {
    if (isSetup(words)) continue;
    return isShellCode(words[0] ?? "") ? [] : words;
  }
  return [];
}

/** The program a command line is about. */
export function programOf(command: string): string {
  const [program] = commandWords(command);
  return (program && basename(program)) || "shell";
}

/** A POSIX shell asked to run a script: `/bin/bash -lc`, `sh -c`, `zsh -c`. */
const POSIX_SHELL = /^(?:\S*\/)?(?:ba|z|da|k)?sh(?:\.exe)?$/i;
const POSIX_SCRIPT_FLAG = /^-l?c$/;
/** PowerShell asked to run a script, with any options before `-Command`. */
const POWERSHELL = /^(?:\S*[\\/])?(?:powershell|pwsh)(?:\.exe)?$/i;
const POWERSHELL_SCRIPT_FLAG = /^-(?:command|c)$/i;
const CMD = /^(?:\S*[\\/])?cmd(?:\.exe)?$/i;
const CMD_SCRIPT_FLAG = /^\/c$/i;
const WRAPPED_POSIX = /^(\S+)\s+(-l?c)\s+([\s\S]+)$/;
const WRAPPED_POWERSHELL = /^(\S+)((?:\s+-\S+(?:\s+[^-\s"']\S*)?)*?)\s+(-(?:command|c))\s+([\s\S]+)$/i;
const WRAPPED_CMD = /^(\S+)\s+(\/c)\s+([\s\S]+)$/i;

/** Where the script starts in a command given as words, or -1 when no shell wraps it. */
function scriptStart(words: readonly string[]): number {
  const [shell = "", flag = ""] = words;
  if (POSIX_SHELL.test(shell) && POSIX_SCRIPT_FLAG.test(flag)) return 2;
  if (CMD.test(shell) && CMD_SCRIPT_FLAG.test(flag)) return 2;
  if (!POWERSHELL.test(shell)) return -1;
  const at = words.findIndex((word, index) => index > 0 && POWERSHELL_SCRIPT_FLAG.test(word));
  return at === -1 ? -1 : at + 1;
}

function unquote(script: string): string {
  const trimmed = script.trim();
  const quoted = /^(["'])([\s\S]*)\1$/.exec(trimmed);
  return quoted?.[2] ?? trimmed;
}

/**
 * Providers often wrap a command in the shell that runs it (Codex's
 * `/bin/bash -lc "…"`, `sh -c`, `pwsh -Command`, `cmd /c`); show what
 * actually ran. Only the span's content changes, never its tool name.
 */
export function unwrapCommand(command: unknown): string {
  if (Array.isArray(command)) {
    const words = command.map(text);
    const start = scriptStart(words);
    return (start > 0 && start < words.length ? words.slice(start) : words).join(" ");
  }
  const raw = text(command);
  const line = raw.trim();
  const posix = WRAPPED_POSIX.exec(line);
  if (posix && POSIX_SHELL.test(posix[1] ?? "")) return unquote(posix[3] ?? "");
  const powershell = WRAPPED_POWERSHELL.exec(line);
  if (powershell && POWERSHELL.test(powershell[1] ?? "")) return unquote(powershell[4] ?? "");
  const cmd = WRAPPED_CMD.exec(line);
  if (cmd && CMD.test(cmd[1] ?? "")) return unquote(cmd[3] ?? "");
  return raw;
}
