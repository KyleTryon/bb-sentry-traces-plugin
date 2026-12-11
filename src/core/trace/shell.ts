/**
 * Reads a shell command line the way a shell would split it, so a command span
 * can be named after the program it runs, and takes off the shell a provider
 * wrapped a command in. Pure: no bb, no I/O.
 */
import { head, text } from "../text.js";

export function basename(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

const SETUP_COMMANDS = new Set(["cd", "export", "set", "source", ".", "mkdir", "true", ":", "tee"]);
const SHELL_KEYWORDS = new Set(["for", "while", "until", "if", "case", "do", "then", "{", "("]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const HEREDOC_START = /<<-?[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/y;
const HEREDOC_WORD = "<<…";
const ARITHMETIC_WORD = "((";
/** A command line longer than this is read up to here: no real one comes near it. */
const MAX_PARSED_LENGTH = 1_048_576;

/** Index terminators once so a missing delimiter never costs a scan of the remaining script. */
function heredocEnds(command: string): Map<string, { offsets: number[]; next: number }> {
  const ends = new Map<string, { offsets: number[]; next: number }>();
  let offset = 0;
  for (const line of command.split("\n")) {
    offset += line.length;
    const marker = line.trim();
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(marker)) {
      const entries = ends.get(marker);
      if (entries) entries.offsets.push(offset);
      else ends.set(marker, { offsets: [offset], next: 0 });
    }
    offset++;
  }
  return ends;
}

/**
 * `cat > file` and `echo … > file` only write a file for the next
 * step, and `cat <<EOF | …` only hands text to the next program.
 */
function writesFile(words: readonly string[]): boolean {
  const [program = ""] = words;
  if (program === "cat" && words.includes(HEREDOC_WORD)) return true;
  return ["cat", "echo", "printf"].includes(program) && words.some((word) => word.startsWith(">"));
}

/**
 * Splits a command line into simple commands, each a list of words, the way a
 * shell would: quotes, `$(…)`, backticks, and line continuations keep their
 * contents together, `#` comments run to the end of the line, and `&&`, `||`,
 * `|`, `;`, `&`, and newlines separate.
 */
function* shellCommands(command: string): Generator<{ words: string[]; end: number }, void> {
  const ends = command.includes("<<") ? heredocEnds(command) : undefined;
  const heredocs: string[] = [];
  let words: string[] = [];
  let word = "";
  let inWord = false;
  const endWord = () => {
    if (inWord) words.push(word);
    word = "";
    inWord = false;
  };
  const endCommand = (end: number) => {
    endWord();
    const result = { words, end };
    words = [];
    return result;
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
    } else if ((char === "$" && next === "(") || char === "`" || (char === "(" && next === "(" && !inWord)) {
      // Substitution stays one word, nested parentheses included. An arithmetic command is shell code.
      let depth = 0;
      let end = index;
      for (; end < command.length; end++) {
        const current = command[end];
        if (char === "`" ? current === "`" && end > index : current === ")" && --depth === 0) break;
        if (char !== "`" && current === "(") depth++;
      }
      word += char === "(" ? ARITHMETIC_WORD : command.slice(index, end + 1);
      inWord = true;
      index = end;
    } else if (char === "\\") {
      if (next !== "\n") {
        word += next ?? "";
        inWord = true;
      }
      index++;
    } else if (char === "<" && next === "<") {
      if (command[index + 2] === "<") {
        word += "<<<";
        index += 2;
      } else {
        HEREDOC_START.lastIndex = index;
        const start = HEREDOC_START.exec(command);
        const marker = start?.[2];
        if (start && marker) {
          endWord();
          word = HEREDOC_WORD;
          heredocs.push(marker);
          index += start[0].length - 1;
        } else {
          word += "<<";
          index++;
        }
      }
      inWord = true;
    } else if (char === "&" && (command[index - 1] === ">" || next === ">")) {
      // A redirection such as `2>&1` or `&>`, not a separator.
      word += char;
      inWord = true;
    } else if (char === "\n" || char === ";" || char === "&" || char === "|") {
      yield endCommand(index);
      if ((char === "&" || char === "|") && next === char) index++;
    } else if (/\s/.test(char)) {
      endWord();
    } else if (char === "#" && !inWord) {
      // A shell comment runs to the end of the line; mid-word `#` (e.g. `foo#bar`) is not one.
      yield endCommand(index);
      const end = command.indexOf("\n", index + 1);
      if (end === -1) break;
      index = end - 1;
    } else if (char === "{" && next === "}" && !inWord) {
      // `xargs -I {} cp {} out/`: a placeholder, not a group.
      word += "{}";
      inWord = true;
      index++;
    } else if ((char === "(" || char === ")" || char === "{" || char === "}") && !inWord) {
      yield endCommand(index);
    } else if (char === ")" && !word.endsWith("(")) {
      // A subshell's end right after a word, `(cd web && npm ci)`, ends the command
      // and is not part of the word. `spawn()` keeps its parentheses.
      yield endCommand(index);
    } else {
      word += char;
      inWord = true;
    }
    if (char === "\n" && heredocs.length > 0) {
      for (const marker of heredocs) {
        const entries = ends?.get(marker);
        if (!entries) continue;
        while ((entries.offsets[entries.next] ?? Infinity) <= index) entries.next++;
        // Recover at the next line when no terminator follows this declaration.
        index = entries.offsets[entries.next] ?? index;
      }
      heredocs.length = 0;
    }
  }
  yield endCommand(command.length);
}

/** Shell source or the exact words of one process invocation. */
export type CommandInput = string | readonly string[];

/**
 * The simple commands of a command line, each without its `VAR=value`
 * prefixes. A heredoc's body is left out: it is data, not commands.
 */
export function simpleCommands(command: CommandInput): string[][] {
  if (typeof command !== "string") return command.length > 0 ? [[...command]] : [];
  const commands: string[][] = [];
  for (const { words } of shellCommands(head(command, MAX_PARSED_LENGTH))) {
    if (words.length === 0) continue;
    const simple = words.filter((word) => !ASSIGNMENT.test(word));
    if (simple.length > 0) commands.push(simple);
  }
  return commands;
}

/** Keywords that open a condition or a word list, and the keyword that ends it: `if … then`, `for … do`. */
const OPENING = new Map([
  ["if", "then"], ["elif", "then"], ["while", "do"], ["until", "do"], ["for", "do"], ["select", "do"],
]);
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
export function runCommands(command: CommandInput): string[][] {
  if (typeof command !== "string") return simpleCommands(command);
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
    if (!first || first === ARITHMETIC_WORD || CLOSING.has(first) || first.endsWith("()")) continue;
    if (first === "case") {
      caseDepth = 1;
      continue;
    }
    const opened = OPENING.get(first);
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
export function isSetup(words: readonly string[], shell = true): boolean {
  const [program = ""] = words;
  return !program || program.startsWith("-") || SETUP_COMMANDS.has(program) || (shell && writesFile(words));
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
const WRAPPED_POSIX = /^[ \t]+-l?c[ \t]+/;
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
export function unwrapCommand(command: unknown): CommandInput {
  if (Array.isArray(command)) {
    const words = command.map(text);
    const start = scriptStart(words);
    const script = words[start];
    if (start < 0 || script === undefined) return words;
    return POSIX_SHELL.test(words[0] ?? "") ? script : words.slice(start).join(" ");
  }
  const raw = text(command);
  const line = raw.trim();
  const shellEnd = line.search(/\s/);
  if (shellEnd < 0) return raw;
  const shell = line.slice(0, shellEnd);
  const posix = POSIX_SHELL.test(shell) ? WRAPPED_POSIX.exec(line.slice(shellEnd)) : null;
  if (posix) {
    const rest = line.slice(shellEnd + posix[0].length);
    const { value: first, done } = shellCommands(rest).next();
    if (!done && first.words[0] !== undefined) {
      const suffix = rest.slice(first.end);
      // A comment in the script ends before the outer shell's next command.
      return suffix ? `${first.words[0]}\n${suffix}` : first.words[0];
    }
  }
  const powershell = POWERSHELL.test(shell) ? WRAPPED_POWERSHELL.exec(line) : null;
  if (powershell) return unquote(powershell[4] ?? "");
  const cmd = CMD.test(shell) ? WRAPPED_CMD.exec(line) : null;
  if (cmd) return unquote(cmd[3] ?? "");
  return raw;
}
