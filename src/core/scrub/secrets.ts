/**
 * Captured content passes through here before it leaves the machine: known
 * secret shapes are replaced, then the text is capped (`cut.ts`). This is a
 * best effort, not a guarantee. Content capture stays off unless the user turns
 * it on. Structured values are scrubbed string by string in `value.ts`.
 *
 * Text is scrubbed before it is cut, so a cut cannot split a secret into a
 * piece that no longer looks like one.
 */
export const REDACTED = "[redacted]";

const LONG_MULTILINE_SECRET = /PRIVATE KEY|\b(?:Basic|Bearer)\s|\bAuthorization\s{0,8}:/i;
const SECRET_LINE_START = /[_.:/@=+"'-]|eyJ/;
const EDGE_LOOK = 8_192;

/** Whether the narrow window needs more context at its cut. */
export function needsWiderScrub(value: string, edge: number, window: string): boolean {
  const before = value.slice(Math.max(0, edge - EDGE_LOOK), edge);
  const after = value.slice(edge, edge + EDGE_LOOK);
  if (LONG_MULTILINE_SECRET.test(before + after) || LONG_MULTILINE_SECRET.test(window)) return true;
  if (before.endsWith("\n") || after.startsWith("\n")) return false;
  return SECRET_LINE_START.test(before.slice(before.lastIndexOf("\n") + 1));
}

/**
 * Names ending in `_KEY` that are not credentials: database, cache and map
 * keys and the like. `PRIMARY_KEY=id` is code, `STRIPE_KEY=…` is not.
 */
const PLAIN_KEY_NAME =
  "(?:PRIMARY|FOREIGN|SORT|PARTITION|CACHE|IDEMPOTENCY|ROUTING|PUBLIC|PUB|HASH|RANGE|LOOKUP|GROUP|MAP|ROW|DEDUPE?|UNIQUE|OBJECT|S3|I18N|TRANSLATION|STORAGE|SHORTCUT|HOT|SEARCH|INDEX|SHARD|BUCKET|FIELD|ITEM|ENTRY|STATE|LABEL|MESSAGE|LOCALE|COLUMN|TABLE|EVENT|METRIC|TAG|QUERY|LIST|SECTION|REACT|SSH_PUBLIC)";

/**
 * Names of credential-like variables and fields. `AUTHOR` is not one;
 * `AUTHORIZATION` is. The short words `PASS`, `PWD` and `KEY` count only as a
 * whole part of a name (`DB_PASS`, `MYSQL_PWD`, `SIGNING_KEY`, `api-key`), so
 * `passport`, `monkey` and a plain `key` are left alone.
 */
const CREDENTIAL_NAME =
  "(?:API[_-]?KEY|(?<!(?:MAX|INPUT|OUTPUT|TOTAL|CACHED|REASONING)[_-])TOKEN(?:S(?![A-Za-z0-9]|[_-]COUNT)|(?!S))|AZURE[_-]STORAGE[_-]KEY|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|ACCESS[_-]?KEY|ACCOUNT[_-]?KEY" +
  "|AUTH(?!OR(?!IZ))|SESSION|COOKIE|PRIVATE[_-]?KEY|DSN" +
  "|(?<![A-Za-z0-9])(?:PASS|PWD)(?![A-Za-z0-9])" +
  `|(?<=[A-Za-z0-9])(?<!${PLAIN_KEY_NAME})[_-]KEY(?![A-Za-z0-9]))`;
// A label before a same-line window can affect the rest of the line.
const LINE_CREDENTIAL = new RegExp(String.raw`${CREDENTIAL_NAME}|PRIVATE KEY|\b(?:Basic|Bearer|sshpass|docker|redis-cli)\b`, "i");
const TOKEN_BREAK = /[\s"',;!<>]/;
const TAIL_CONTEXT_LIMIT = 4_194_304;
// Include a label that starts just before the window.
const LABEL_LOOKAHEAD = 512;

/** A single-line tail can keep its end once any token crossing the window has ended. */
export function safeSingleLineTail(value: string, edge: number, guard: string): boolean {
  // Beyond this much skipped text, let the caller try keeping the start instead.
  const labelLimit = edge + LABEL_LOOKAHEAD;
  if (labelLimit > TAIL_CONTEXT_LIMIT || LINE_CREDENTIAL.test(value.slice(0, labelLimit))) return false;
  if (TOKEN_BREAK.test(guard)) return true;
  // Without a delimiter in the guard, rule out a token prefix in the same run.
  for (let at = edge - 1; at >= 0; at--) {
    const char = value.charAt(at);
    if (TOKEN_BREAK.test(char)) return true;
    if (SECRET_LINE_START.test(char) || value.startsWith("eyJ", at)) return false;
  }
  return true;
}

/**
 * The rest of a name around a credential word. Bounded, so a long run of
 * name characters cannot make a match try every split of it.
 */
const NAME_PART = "[A-Za-z0-9_.-]{0,64}";
const FIELD_NAME = `${NAME_PART}${CREDENTIAL_NAME}${NAME_PART}`;

/** Lines that look like dotenv or YAML assignments. */
const ENV_LINE = new RegExp(
  String.raw`^(\s*(?:export\s+|-\s+)?${FIELD_NAME}\s*[=:]\s*)\S.*$`,
  "i",
);

/** The credential name and assignment anywhere in a line. */
const INLINE_NAME = new RegExp(
  String.raw`(?<![A-Za-z0-9_.-])${FIELD_NAME}[ \t]{0,8}=(?!=|>)[ \t]{0,8}`,
  "gi",
);
/**
 * An unquoted value: it runs to whitespace, a quote or a shell separator. A
 * backslash is part of it unless it escapes a quote or is JSON's `\n`.
 */
const UNQUOTED_VALUE = /(?:[^\s"'\\&;|]|\\(?!["'nrt]))+/y;
/** How far past its line a quoted value with no closing quote on that line is followed. */
const MAX_VALUE_LINES_CHARS = 4_096;

/** Whether the character at `index` is a quote of the kind asked for: escaped (`\"`) or plain. */
function isQuote(text: string, index: number, quote: string, escaped: boolean): boolean {
  if (text[index] !== quote) return false;
  let from = index;
  while (text[from - 1] === "\\") from--;
  return escaped ? (index - from) % 4 === 1 : (index - from) % 2 === 0;
}

/** Where every quote of one kind sits on one line. Built once per line and kind. */
class LineQuotes {
  private readonly found = new Map<string, { quotes: number[]; next: number }>();

  constructor(
    private readonly text: string,
    private readonly start: number,
    readonly end: number,
  ) {}

  /** How many quotes of this kind follow the opening quote, and where the first sits. */
  after(from: number, quote: string, escaped: boolean) {
    const kind = `${escaped ? "\\" : ""}${quote}`;
    let positions = this.found.get(kind);
    if (!positions) {
      const quotes: number[] = [];
      for (let index = this.start; index < this.end; index++) {
        if (isQuote(this.text, index, quote, escaped)) quotes.push(index);
      }
      positions = { quotes, next: 0 };
      this.found.set(kind, positions);
    }
    const { quotes } = positions;
    while ((quotes[positions.next] ?? Infinity) < from) positions.next++;
    return { first: quotes[positions.next], count: quotes.length - positions.next };
  }
}

/**
 * Where the value that starts at `at` ends, or `at` when there is none.
 *
 * A quote right after the `=` may open a value (`TOKEN="a b"`) or close a
 * string that ends in the name (`grep 'API_KEY=' src`), and nothing in the
 * text says which for certain. So a doubt redacts, by how many more quotes of
 * its kind the line has:
 *
 * - an odd number: the next one closes the value, unless another credential
 *   name sits before it, and then the rest of the line goes;
 * - an even number: the quotes do not pair up from here, and the rest of the
 *   line goes;
 * - none: the value runs to its closing quote on a later line, or else to the
 *   end of its line.
 */
function inlineValueEnd(text: string, at: number, line: LineQuotes, clippedEnd: boolean): number {
  const escaped = text[at] === "\\" && (text[at + 1] === '"' || text[at + 1] === "'");
  const quote = text[escaped ? at + 1 : at];
  if (quote !== '"' && quote !== "'") {
    UNQUOTED_VALUE.lastIndex = at;
    return UNQUOTED_VALUE.test(text) ? UNQUOTED_VALUE.lastIndex : at;
  }
  // Quote pairing elsewhere on a clipped line is unknown.
  if (clippedEnd && line.end === text.length) return line.end;
  const open = at + (escaped ? 2 : 1);
  const { first, count } = line.after(open, quote, escaped);
  if (first === undefined) {
    const limit = Math.min(text.length, line.end + MAX_VALUE_LINES_CHARS);
    for (let index = line.end; index < limit; index++) {
      if (isQuote(text, index, quote, escaped)) return index + 1;
    }
    return line.end;
  }
  if (count % 2 === 0) return line.end;
  return text.slice(open, first).search(INLINE_NAME) === -1 ? first + 1 : line.end;
}

function scrubInlineAssignments(text: string, clippedEnd: boolean): string {
  let out = "";
  let done = 0;
  let line = new LineQuotes(text, 0, -1);
  let from = 0;
  for (;;) {
    INLINE_NAME.lastIndex = from;
    const match = INLINE_NAME.exec(text);
    if (!match) break;
    const at = match.index + match[0].length;
    if (at > line.end) {
      const end = text.indexOf("\n", at);
      line = new LineQuotes(text, text.lastIndexOf("\n", at - 1) + 1, end === -1 ? text.length : end);
    }
    const end = inlineValueEnd(text, at, line, clippedEnd);
    if (end > at) {
      out += text.slice(done, at) + REDACTED;
      done = end;
    }
    from = Math.max(end, at);
  }
  return done === 0 ? text : out + text.slice(done);
}

/** Credential fields in JSON and code, including bare keys in object literals. */
const QUOTED_PAIR = new RegExp(
  String.raw`(?:(\\{0,8}["'])${FIELD_NAME}\1(?:\][ \t]{0,8})?[ \t]{0,8}(?:=>|[:=](?!=))` +
    String.raw`|\bdefine\([ \t]{0,8}(\\{0,8}["'])${FIELD_NAME}\2[ \t]{0,8},` +
    String.raw`|[{,][ \t]{0,8}${FIELD_NAME}[ \t]{0,8}:(?=[ \t]{0,8}\\{0,8}["']))[ \t]{0,8}`,
  "gi",
);
const VALUE_QUOTE = /\\{0,8}["']/y;
const JSON_NUMBER = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

/** Finds the closing delimiter or the end of the line for an incomplete value. */
function quotedEnd(text: string, from: number, delimiter: string): number {
  const quote = delimiter.charAt(delimiter.length - 1);
  let slashes = 0;
  for (let at = from; at < text.length; at++) {
    const char = text[at];
    if (char === "\n" || char === "\r") return at;
    if (char === quote && slashes % (2 * delimiter.length) === delimiter.length - 1) {
      return at - delimiter.length + 1;
    }
    slashes = char === "\\" ? slashes + 1 : 0;
  }
  return text.length;
}

/** Replaces values after a credential field or flag. */
function scrubLabeledValues(text: string, label: RegExp, unquoted: RegExp): string {
  let out = "";
  let done = 0;
  label.lastIndex = 0;
  while (label.test(text)) {
    const at = label.lastIndex;
    VALUE_QUOTE.lastIndex = at;
    const delimiter = VALUE_QUOTE.exec(text)?.[0];
    unquoted.lastIndex = at;
    const from = at + (delimiter?.length ?? 0);
    const end = delimiter
      ? quotedEnd(text, from, delimiter)
      : (unquoted.test(text) ? unquoted.lastIndex : at);
    if (end <= from) continue;
    out += text.slice(done, from) + REDACTED;
    done = end;
    label.lastIndex = delimiter && text.startsWith(delimiter, end) ? end + delimiter.length : end;
  }
  return done === 0 ? text : out + text.slice(done);
}

/**
 * What a private key marker says after BEGIN or END: `RSA PRIVATE KEY`, or
 * `PGP PRIVATE KEY BLOCK` for a PGP key. Its kind is bounded, so a run of
 * spaces cannot make every match attempt walk it.
 */
const MARKER_NAME = "[A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----";
/** Every key marker has this; text without it has no key to look for. */
const KEY_MARKER = "PRIVATE KEY";
const BEGIN_MARKER = new RegExp(`-----BEGIN ${MARKER_NAME}`, "g");
const END_MARKER = new RegExp(`-----END ${MARKER_NAME}`, "g");
/** The header lines of an encrypted or PGP key, which sit between its marker and its body. */
const KEY_HEADER = /(?:Proc-Type|DEK-Info|Comment|Version|Hash|Charset):[^\r\n\\]*/y;
const KEY_CHAR = /[A-Za-z0-9+/=]/;
/** A piece of key body this long is taken to be one whatever it looks like. */
const LONG_KEY_PIECE = 16;

/**
 * Whether a run of key characters is key body and not a word of the text
 * around the key. A short run is body only when it could not be a plain word:
 * it has a digit, `+`, `/` or `=`, or mixes cases past its first letter.
 */
function isKeyBody(piece: string): boolean {
  if (piece.length >= LONG_KEY_PIECE) return true;
  return /[0-9+/=]/.test(piece) || (/[a-z]/.test(piece) && /[A-Z]/.test(piece.slice(1)));
}

/** The index after any spaces, tabs and line breaks at `at`; JSON's `\n`, `\r` and `\t` count. */
function skipGap(text: string, at: number): number {
  for (;;) {
    const char = text[at];
    if (char === " " || char === "\t" || char === "\r" || char === "\n") at++;
    else if (char === "\\" && "nrt".includes(text[at + 1] ?? "x")) at += 2;
    else return at;
  }
}

function skipGapBack(text: string, at: number): number {
  for (;;) {
    const char = text[at - 1];
    if (char === " " || char === "\t" || char === "\r" || char === "\n") at--;
    else if (at >= 2 && text[at - 2] === "\\" && "nrt".includes(char ?? "x")) at -= 2;
    else return at;
  }
}

const LINE_BREAK = /[\r\n]|\\[nr]/;
/** A line break, or the quote that closes a string the key sits at the end of. */
const LINE_END = /^(?:[\r\n"]|\\[nr"])/;

/** Whether only spaces and tabs sit between `at` and the end of its line. */
function endsLine(text: string, at: number): boolean {
  while (text[at] === " " || text[at] === "\t") at++;
  return at >= text.length || LINE_END.test(text.slice(at, at + 2));
}

/** Whether only spaces and tabs sit between the start of its line and `at`. */
function startsLine(text: string, at: number): boolean {
  while (text[at - 1] === " " || text[at - 1] === "\t") at--;
  if (at === 0 || text[at - 1] === "\n" || text[at - 1] === "\r") return true;
  return text[at - 2] === "\\" && (text[at - 1] === "n" || text[at - 1] === "r");
}

/** Where the key body that follows a BEGIN marker ends, or -1 when none follows. */
function keyBodyEnd(text: string, from: number, afterLong = false): number {
  let at = from;
  let end = -1;
  let long = afterLong;
  for (;;) {
    const start = skipGap(text, at);
    if (start === at) break;
    if (end === -1) {
      KEY_HEADER.lastIndex = start;
      if (KEY_HEADER.test(text)) {
        at = KEY_HEADER.lastIndex;
        continue;
      }
    }
    let stop = start;
    while (stop < text.length && KEY_CHAR.test(text.charAt(stop))) stop++;
    const piece = text.slice(start, stop);
    // A key's last line can be short and look like a word. Alone on the line
    // right after a long line of body, it is taken to be that last line.
    const lastLine = afterLong && LINE_BREAK.test(text.slice(at, start)) && endsLine(text, stop);
    if (!piece || !(isKeyBody(piece) || lastLine)) break;
    afterLong = piece.length >= LONG_KEY_PIECE;
    long ||= afterLong;
    end = at = stop;
  }
  return long ? end : -1;
}

/** A complete prefix that interrupts a key or authorization value begun before the window. */
export function hasTailFence(prefix: string): boolean {
  const sentinel = "\n0123456789abcdef";
  const probe = "\n" + prefix + sentinel;
  return /\S+\s+\S+\s/.test(prefix) && keyBodyEnd(probe, 0, true) < probe.length;
}

/** Where the key body that leads up to an END marker starts, or -1 when none does. */
function keyBodyStart(text: string, to: number): number {
  let at = to;
  let start = -1;
  let long = false;
  let nearest = true;
  for (;;) {
    const stop = skipGapBack(text, at);
    if (stop === at) break;
    let first = stop;
    while (first > 0 && KEY_CHAR.test(text.charAt(first - 1))) first--;
    // The `n` of a JSON `\n` is a line break, not the piece's first character.
    if (first > 0 && first < stop && text[first - 1] === "\\" && "nrt".includes(text.charAt(first)))
      first++;
    const piece = text.slice(first, stop);
    // The line just before the marker is the key's last line, short or not.
    const lastLine = nearest && LINE_BREAK.test(text.slice(stop, at)) && startsLine(text, first);
    if (!piece || !(isKeyBody(piece) || lastLine)) break;
    nearest = false;
    long ||= piece.length >= LONG_KEY_PIECE;
    start = at = first;
  }
  return long ? start : -1;
}

/**
 * Redacts keys with one marker missing: cut off by a tool or by bb before the
 * text got here. A lone marker is such a key only when key body sits next to
 * it. The marker and the body are redacted, and the text around them is kept;
 * code or prose that only mentions a marker keeps all its text.
 */
function scrubCutOffKeys(text: string): string {
  const ranges: Array<[number, number]> = [];
  for (const marker of text.matchAll(BEGIN_MARKER)) {
    const end = keyBodyEnd(text, marker.index + marker[0].length);
    if (end !== -1) ranges.push([marker.index, end]);
  }
  for (const marker of text.matchAll(END_MARKER)) {
    const start = keyBodyStart(text, marker.index);
    if (start !== -1) ranges.push([start, marker.index + marker[0].length]);
  }
  if (ranges.length === 0) return text;
  ranges.sort((a, b) => a[0] - b[0]);
  let out = "";
  let at = 0;
  for (const [start, end] of ranges) {
    if (end <= at) continue;
    // A range that starts inside the last one only makes it longer.
    if (start >= at) out += text.slice(at, start) + REDACTED;
    at = end;
  }
  return out + text.slice(at);
}

/**
 * Replaces whole keys, BEGIN marker to END marker. Done by hand, not with one
 * lazy pattern: that would walk to the end of the text from every BEGIN that
 * has no END after it.
 */
function scrubWholeKeys(text: string, clipped?: "start" | "end"): string {
  let out = "";
  let at = 0;
  if (clipped === "start") {
    // An opening marker from before the window could pair with the first END.
    END_MARKER.lastIndex = 0;
    const end = END_MARKER.exec(text);
    if (end) {
      out = REDACTED;
      at = end.index + end[0].length;
    }
  }
  for (;;) {
    BEGIN_MARKER.lastIndex = at;
    const begin = BEGIN_MARKER.exec(text);
    if (!begin) break;
    END_MARKER.lastIndex = begin.index + begin[0].length;
    const end = END_MARKER.exec(text);
    if (!end) {
      // The matching END could be past the window, even after non-key text.
      if (clipped === "end") {
        out += text.slice(at, begin.index) + REDACTED;
        at = text.length;
      }
      break;
    }
    out += text.slice(at, begin.index) + REDACTED;
    at = end.index + end[0].length;
  }
  // `matchAll` starts where these were left.
  BEGIN_MARKER.lastIndex = 0;
  END_MARKER.lastIndex = 0;
  return at === 0 ? text : out + text.slice(at);
}

/**
 * Redact URL userinfo. Some connection strings contain raw slashes or @ signs
 * in passwords, so accept those for database schemes. Other URLs stop at
 * their authority to keep paths like localhost:3000/@vite/client.
 */
const URL_CREDENTIALS =
  /(?:postgres(?:ql)?|mysql|mariadb|redis(?:s)?|mongodb(?:\+srv)?|amqps?):\/\/[^\s/:@"'`<>]{0,256}:[^\s"'`<>]{0,512}@|[a-z][a-z0-9+.-]{0,31}:\/\/[^\s/?#"'`<>]{1,512}@/gi;

/** `Basic` and what may be base64 of `user:password`, anywhere in a line. */
const BASIC_CREDENTIALS = /\bBasic\s+([A-Za-z0-9+/]{4,4096}={0,2})(?![A-Za-z0-9+/=])/g;

/**
 * Whether text after `Basic` is HTTP basic credentials: base64 of
 * `user:password`. Decoding it tells credentials from a word, as in
 * `Basic information`, which no pattern could.
 */
function isBasicCredential(encoded: string): boolean {
  try {
    // Printable text with a colon in it; a word decodes to binary.
    const decoded = atob(encoded);
    return decoded.includes(":") && /^[\x20-\x7e\u0080-ÿ]+$/.test(decoded);
  } catch {
    return false;
  }
}

/**
 * Credentials in HTTP headers anywhere in a line, as in `curl -H "…"`: the
 * value of an `Authorization` header (its scheme stays), of a header named
 * like a key or token, and of a cookie header. A value is taken whole, however
 * long: nothing follows it in the pattern, so that stays linear.
 */
const AUTH_HEADER = /(\b(?:Proxy-)?Authorization\s{0,8}:\s{0,8})((?:[A-Za-z][\w-]{0,20}\s+)?)[^\s"'\\]+/gi;
const NAMED_KEY_HEADER =
  /(\b(?:X-[A-Za-z0-9-]{0,32}(?:Key|Token|Secret|Auth|Signature)|Api-?Key|Private-Token)\s{0,8}:\s{0,8})[^\s"'\\]+/gi;
// A cookie header holds several values with spaces between them: up to 4,096
// characters are taken, then the rest of the word that runs past them.
const COOKIE_HEADER = /(\b(?:Set-)?Cookie\s{0,8}:\s{0,8})[^\s"'\\][^"'\r\n\\]{0,4095}[^\s"'\\]*/gi;

/** Passwords given as command flags: `curl -u user:pass` and `mysql -ppass`. */
const CURL_USER = /(\bcurl\b[^\n|;&]{0,256}?\s(?:-u|--user)(?:\s{1,8}|=)?["']?)[^\s"':]{0,256}:[^\s"']+/g;
const MYSQL_PASSWORD = /(\bmysql(?:dump|admin|sh|import)?\b[^\n|;&]{0,256}?\s-p)(["']?)[^\s"']+/g;

/** Short password flags only match on commands that use them for credentials. */
const LONG_PASSWORD_FLAG = "--(?:password|token|auth-token|api-key|secret)";
const PASSWORD_FLAG = new RegExp(
  String.raw`(?:(?<![\w-])${LONG_PASSWORD_FLAG}|\b(?:sshpass|docker[ \t]{1,16}login)\b[^\r\n;|&]{0,256}?[ \t]-p|\bredis-cli\b[^\r\n;|&]{0,256}?[ \t]-a)[ \t]{1,32}`,
  "gi",
);
const PASSWORD_ARG = new RegExp(`^${LONG_PASSWORD_FLAG}$`, "i");

/** Whether an argument flag takes a credential in the next argument. */
export function credentialArg(flag: string, command: string): boolean {
  return PASSWORD_ARG.test(flag) ||
    ((flag === "-u" || flag === "--user") && /(?:^|[\\/])curl(?:\.exe)?$/i.test(command));
}

/**
 * An AWS secret access key next to its name, as `aws configure` or a
 * credentials file has it: 40 characters that look like nothing on their own.
 */
const AWS_SECRET =
  /(\baws[A-Za-z0-9_.-]{0,32}secret[A-Za-z0-9_.-]{0,32}["']?\s{0,8}[\s=:,]\s{0,8}["']?)[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+=])/gi;

/** Credentials that keep the text around them: the name, header or flag stays. */
const LABELLED_PATTERNS: Array<[RegExp, string]> = [
  [AUTH_HEADER, `$1$2${REDACTED}`],
  [NAMED_KEY_HEADER, `$1${REDACTED}`],
  [COOKIE_HEADER, `$1${REDACTED}`],
  [CURL_USER, `$1${REDACTED}`],
  [MYSQL_PASSWORD, `$1$2${REDACTED}`],
  [AWS_SECRET, `$1${REDACTED}`],
];

/**
 * A token's prefix starts it only where no letter or digit comes before, so
 * short or ambiguous prefixes do not match inside ordinary identifiers.
 * The longer, distinctive prefixes can also be found glued to other text.
 */
const START = "(?<![A-Za-z0-9])";

/** Check JWT segments once per base64url run before looking for a prefix inside it. */
const BASE64_URL = "[A-Za-z0-9_-]";
const JWT_BODY = String.raw`\.${BASE64_URL}{10,}\.${BASE64_URL}{5,}`;
const JWT = new RegExp(
  `(?<!${BASE64_URL})(?=${BASE64_URL}{13,}${JWT_BODY})(${BASE64_URL}*?)${START}eyJ${BASE64_URL}{10,}${JWT_BODY}`,
  "g",
);

/** Known token shapes; each hit is replaced wholesale. */
const TOKEN_PATTERNS: RegExp[] = [
  new RegExp(`${START}(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}(?![A-Za-z0-9])`, "g"), // AWS access key ids
  /gh[pousr]_[A-Za-z0-9]{20,}/g, // GitHub tokens
  /github_pat_[A-Za-z0-9_]{20,}/g, // GitHub fine-grained tokens
  new RegExp(`${START}gl(?:pat|ptt|dt|rt|cbt|soat|ft|imt|agent)-[A-Za-z0-9_-]{20,}`, "g"), // GitLab tokens
  new RegExp(`${START}xox[abeprs](?:\\.xox[abeprs])?-[A-Za-z0-9-]{10,}`, "g"), // Slack tokens
  new RegExp(`${START}xapp-\\d-[A-Za-z0-9-]{10,}`, "g"), // Slack app tokens
  /\bhttps:\/\/hooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9_/-]{8,}/gi, // Slack webhooks
  /\bhttps:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_-]+/gi, // Discord webhooks
  new RegExp(`${START}AIza[0-9A-Za-z_-]{35}`, "g"), // Google API keys
  new RegExp(`${START}sk-[A-Za-z0-9_-]{20,}`, "g"), // OpenAI and Anthropic keys, sk-proj- and sk-ant- too
  new RegExp(`${START}[sr]k_(?:live|test)_[A-Za-z0-9]{10,}`, "g"), // Stripe secret and restricted keys
  new RegExp(`${START}whsec_[A-Za-z0-9]{20,}`, "g"), // Stripe webhook secrets
  new RegExp(`${START}npm_[A-Za-z0-9]{30,}`, "g"), // npm tokens
  new RegExp(`${START}hf_[A-Za-z0-9]{30,}`, "g"), // Hugging Face tokens
  new RegExp(`${START}sntry[su]_[A-Za-z0-9_=-]{20,}`, "g"), // Sentry auth tokens
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/gi, // bearer headers
  /SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, // SendGrid
  /ya29\.[A-Za-z0-9_-]{20,}/g, // Google OAuth
  /dop_v1_[a-f0-9]{64}(?![a-f0-9])/gi, // DigitalOcean
  /pypi-[A-Za-z0-9_-]{30,}/g, // PyPI
  /lin_api_[A-Za-z0-9]{30,}/g, // Linear
  /AGE-SECRET-KEY-1[QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L]{58}(?![A-Z0-9])/g, // age
  new RegExp(`${START}SK[0-9a-fA-F]{32}(?![A-Za-z0-9])`, "g"), // Twilio
];

/**
 * Replaces secrets in free text: PEM blocks, dotenv lines, inline assignments,
 * quoted pairs and known token shapes, including keys that arrive incomplete.
 */
export function scrubSecrets(value: string, clipped?: "start" | "end"): string {
  let out = value;
  if (out.includes(KEY_MARKER)) {
    out = scrubWholeKeys(out, clipped);
    out = scrubCutOffKeys(out);
  }
  // Check quoted fields and assignments before scanning individual lines.
  // An assignment can contain a quoted value that spans several lines.
  out = scrubInlineAssignments(scrubLabeledValues(out, QUOTED_PAIR, JSON_NUMBER), clipped === "end");
  out = out
    .split("\n")
    .map((line) => line.replace(ENV_LINE, `$1${REDACTED}`))
    .join("\n");
  out = scrubLabeledValues(out, PASSWORD_FLAG, UNQUOTED_VALUE).replace(URL_CREDENTIALS, REDACTED);
  for (const [pattern, replacement] of LABELLED_PATTERNS) out = out.replace(pattern, replacement);
  out = out.replace(BASIC_CREDENTIALS, (match, encoded: string) =>
    isBasicCredential(encoded) ? `Basic ${REDACTED}` : match,
  );
  out = out.replace(JWT, `$1${REDACTED}`);
  for (const pattern of TOKEN_PATTERNS) out = out.replace(pattern, REDACTED);
  return out;
}

/** A field named like a credential, as in `{"apiKey": "…"}`. */
export const CREDENTIAL_KEY = new RegExp(
  `^${FIELD_NAME}$`,
  "i",
);

