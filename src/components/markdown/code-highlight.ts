import type { ThemePalette } from "../../shared/colors.js";

export type CodeTokenKind = "plain" | "keyword" | "string" | "number" | "function" | "type" | "comment";

export type CodeToken = { text: string; color?: keyof ThemePalette };

export type HighlightState = {
  inBlockComment: boolean;
  quote: string | undefined;
};

type LangSpec = {
  lineComment: readonly string[];
  blockComment: readonly [string, string] | undefined;
  tripleQuotes: boolean;
  backtickString: boolean;
  singleQuoteString: boolean;
  hashDirective: boolean;
  decorators: boolean;
  shellVars: boolean;
  jsonKeys: boolean;
  yamlKeys: boolean;
  caseInsensitive: boolean;
  keywords: ReadonlySet<string>;
  literals: ReadonlySet<string>;
  types: ReadonlySet<string>;
  fnDeclKeywords: ReadonlySet<string>;
};

const words = (list: string) => new Set(list.split(/\s+/).filter(Boolean));

const JS_SPEC: LangSpec = {
  lineComment: ["//"],
  blockComment: ["/*", "*/"],
  tripleQuotes: false,
  backtickString: true,
  singleQuoteString: true,
  hashDirective: false,
  decorators: true,
  shellVars: false,
  jsonKeys: false,
  yamlKeys: false,
  caseInsensitive: false,
  keywords: words(
    "as async await break case catch class const continue debugger default delete do else enum export extends finally for from function get if implements import in instanceof interface let new of override package private protected public readonly return set static super switch this throw try type typeof var void while with yield satisfies",
  ),
  literals: words("true false null undefined NaN Infinity"),
  types: words("any bigint boolean never number object string symbol unknown void"),
  fnDeclKeywords: words("function"),
};

const PY_SPEC: LangSpec = {
  lineComment: ["#"],
  blockComment: undefined,
  tripleQuotes: true,
  backtickString: false,
  singleQuoteString: true,
  hashDirective: false,
  decorators: true,
  shellVars: false,
  jsonKeys: false,
  yamlKeys: false,
  caseInsensitive: false,
  keywords: words(
    "and as assert async await break case class continue def del elif else except finally for from global if import in is lambda match nonlocal not or pass raise return try while with yield",
  ),
  literals: words("True False None"),
  types: words("bool bytes complex dict float frozenset int list object set str tuple type"),
  fnDeclKeywords: words("def"),
};

const SH_SPEC: LangSpec = {
  lineComment: ["#"],
  blockComment: undefined,
  tripleQuotes: false,
  backtickString: true,
  singleQuoteString: true,
  hashDirective: false,
  decorators: false,
  shellVars: true,
  jsonKeys: false,
  yamlKeys: false,
  caseInsensitive: false,
  keywords: words(
    "break case continue do done elif else esac exit export fi for function if in local readonly return select set shift then trap unset until while",
  ),
  literals: words("true false"),
  types: new Set(),
  fnDeclKeywords: words("function"),
};

const RUST_SPEC: LangSpec = {
  lineComment: ["//"],
  blockComment: ["/*", "*/"],
  tripleQuotes: false,
  backtickString: false,
  singleQuoteString: false,
  hashDirective: false,
  decorators: false,
  shellVars: false,
  jsonKeys: false,
  yamlKeys: false,
  caseInsensitive: false,
  keywords: words(
    "as async await break const continue crate dyn else enum extern fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait type unsafe use where while",
  ),
  literals: words("true false Some None Ok Err"),
  types: words("bool char f32 f64 i8 i16 i32 i64 i128 isize str u8 u16 u32 u64 u128 usize String Vec Option Result Box"),
  fnDeclKeywords: words("fn"),
};

const GO_SPEC: LangSpec = {
  lineComment: ["//"],
  blockComment: ["/*", "*/"],
  tripleQuotes: false,
  backtickString: true,
  singleQuoteString: true,
  hashDirective: false,
  decorators: false,
  shellVars: false,
  jsonKeys: false,
  yamlKeys: false,
  caseInsensitive: false,
  keywords: words(
    "break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var",
  ),
  literals: words("true false nil iota"),
  types: words("any bool byte comparable complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr"),
  fnDeclKeywords: words("func"),
};

const C_SPEC: LangSpec = {
  lineComment: ["//"],
  blockComment: ["/*", "*/"],
  tripleQuotes: false,
  backtickString: false,
  singleQuoteString: true,
  hashDirective: true,
  decorators: true,
  shellVars: false,
  jsonKeys: false,
  yamlKeys: false,
  caseInsensitive: false,
  keywords: words(
    "abstract auto break case catch class const constexpr continue default do else enum explicit export extern final finally for friend goto if implements import inline instanceof interface namespace native new noexcept operator override private protected public return sizeof static struct switch template this throw throws try typedef typename using virtual volatile while",
  ),
  literals: words("true false null nullptr"),
  types: words("bool byte char double float int long short signed string unsigned var void"),
  fnDeclKeywords: new Set(),
};

const SQL_SPEC: LangSpec = {
  lineComment: ["--"],
  blockComment: ["/*", "*/"],
  tripleQuotes: false,
  backtickString: false,
  singleQuoteString: true,
  hashDirective: false,
  decorators: false,
  shellVars: false,
  jsonKeys: false,
  yamlKeys: false,
  caseInsensitive: true,
  keywords: words(
    "add all alter and as asc begin between by case cast commit create cross delete desc distinct drop else end exists from full group having in inner insert into is join left limit not on or order outer primary references returning right rollback select set table then union unique update using values when where with",
  ),
  literals: words("true false null"),
  types: words("bigint boolean char date decimal float int integer json jsonb numeric real serial text timestamp uuid varchar"),
  fnDeclKeywords: new Set(),
};

const JSON_SPEC: LangSpec = {
  lineComment: ["//"],
  blockComment: ["/*", "*/"],
  tripleQuotes: false,
  backtickString: false,
  singleQuoteString: false,
  hashDirective: false,
  decorators: false,
  shellVars: false,
  jsonKeys: true,
  yamlKeys: false,
  caseInsensitive: false,
  keywords: new Set(),
  literals: words("true false null"),
  types: new Set(),
  fnDeclKeywords: new Set(),
};

const YAML_SPEC: LangSpec = {
  lineComment: ["#"],
  blockComment: undefined,
  tripleQuotes: false,
  backtickString: false,
  singleQuoteString: true,
  hashDirective: false,
  decorators: false,
  shellVars: false,
  jsonKeys: false,
  yamlKeys: true,
  caseInsensitive: false,
  keywords: new Set(),
  literals: words("true false null True False None yes no"),
  types: new Set(),
  fnDeclKeywords: new Set(),
};

const LANG_MAP: Record<string, LangSpec> = {
  js: JS_SPEC,
  jsx: JS_SPEC,
  mjs: JS_SPEC,
  cjs: JS_SPEC,
  javascript: JS_SPEC,
  ts: JS_SPEC,
  tsx: JS_SPEC,
  mts: JS_SPEC,
  cts: JS_SPEC,
  typescript: JS_SPEC,
  py: PY_SPEC,
  python: PY_SPEC,
  python3: PY_SPEC,
  sh: SH_SPEC,
  bash: SH_SPEC,
  zsh: SH_SPEC,
  shell: SH_SPEC,
  fish: SH_SPEC,
  rs: RUST_SPEC,
  rust: RUST_SPEC,
  go: GO_SPEC,
  golang: GO_SPEC,
  c: C_SPEC,
  h: C_SPEC,
  cc: C_SPEC,
  cpp: C_SPEC,
  hpp: C_SPEC,
  java: C_SPEC,
  cs: C_SPEC,
  csharp: C_SPEC,
  sql: SQL_SPEC,
  postgres: SQL_SPEC,
  postgresql: SQL_SPEC,
  json: JSON_SPEC,
  jsonc: JSON_SPEC,
  yaml: YAML_SPEC,
  yml: YAML_SPEC,
  toml: YAML_SPEC,
};

export function languageForPath(filePath: string): string | undefined {
  const dot = filePath.lastIndexOf(".");
  if (dot < 0 || dot === filePath.length - 1) return undefined;
  const ext = filePath.slice(dot + 1).toLowerCase();
  return Object.hasOwn(LANG_MAP, ext) ? ext : undefined;
}

const TOKEN_COLORS: Record<CodeTokenKind, keyof ThemePalette | undefined> = {
  plain: "foreground",
  keyword: "codeKeyword",
  string: "codeString",
  number: "codeNumber",
  function: "codeFunction",
  type: "codeType",
  comment: "codeComment",
};

function langSpec(rawLang: string): LangSpec | undefined {
  const key = rawLang.trim().split(/[\s,{]/, 1)[0]?.toLowerCase() ?? "";
  return key ? LANG_MAP[key] : undefined;
}

const isIdentStart = (ch: string) => /[A-Za-z_$]/.test(ch);
const isIdentPart = (ch: string) => /[A-Za-z0-9_$]/.test(ch);
const isDigit = (ch: string) => ch >= "0" && ch <= "9";

export function createHighlightState(): HighlightState {
  return { inBlockComment: false, quote: undefined };
}

export function highlightCodeLine(line: string, rawLang: string, state: HighlightState): CodeToken[] {
  const spec = langSpec(rawLang);
  if (!spec || !line) return [{ text: line, color: "foreground" }];

  const tokens: CodeToken[] = [];
  const push = (kind: CodeTokenKind, text: string) => {
    if (!text) return;
    const color = TOKEN_COLORS[kind];
    const last = tokens.at(-1);
    if (last && last.color === color) last.text += text;
    else tokens.push({ text, color });
  };

  let i = 0;
  let afterFnDecl = false;
  let atLineStart = true;

  if (state.inBlockComment && spec.blockComment) {
    const end = line.indexOf(spec.blockComment[1]);
    if (end === -1) {
      push("comment", line);
      return tokens;
    }
    const stop = end + spec.blockComment[1].length;
    push("comment", line.slice(0, stop));
    i = stop;
    state.inBlockComment = false;
  }

  if (state.quote) {
    const quote = state.quote;
    let j = 0;
    while (j < line.length) {
      if (line[j] === "\\" && j + 1 < line.length) { j += 2; continue; }
      if (line.startsWith(quote, j)) {
        const stop = j + quote.length;
        push("string", line.slice(0, stop));
        i = stop;
        state.quote = undefined;
        break;
      }
      j += 1;
    }
    if (state.quote) {
      push("string", line);
      return tokens;
    }
  }

  while (i < line.length) {
    const ch = line[i]!;

    // Whitespace
    if (ch === " " || ch === "\t") {
      let j = i + 1;
      while (j < line.length && (line[j] === " " || line[j] === "\t")) j += 1;
      push("plain", line.slice(i, j));
      i = j;
      continue;
    }

    // YAML/TOML leading key: `foo: bar` or `foo = bar`
    if (spec.yamlKeys && atLineStart && isIdentStart(ch)) {
      let j = i + 1;
      while (j < line.length && /[A-Za-z0-9_.-]/.test(line[j]!)) j += 1;
      let k = j;
      while (k < line.length && line[k] === " ") k += 1;
      if (line[k] === ":" || line[k] === "=") {
        push("function", line.slice(i, j));
        i = j;
        atLineStart = false;
        continue;
      }
    }

    // Line comments
    const lineComment = spec.lineComment.find(marker => line.startsWith(marker, i));
    if (lineComment && !(lineComment === "#" && spec.hashDirective && atLineStart)) {
      // Avoid treating bash `${#var}` as a comment
      if (!(lineComment === "#" && i > 0 && line[i - 1] === "{")) {
        push("comment", line.slice(i));
        break;
      }
    }

    // Block comments
    if (spec.blockComment && line.startsWith(spec.blockComment[0], i)) {
      const end = line.indexOf(spec.blockComment[1], i + spec.blockComment[0].length);
      if (end === -1) {
        push("comment", line.slice(i));
        state.inBlockComment = true;
        break;
      }
      const stop = end + spec.blockComment[1].length;
      push("comment", line.slice(i, stop));
      i = stop;
      continue;
    }

    // C/C++ preprocessor directive
    if (spec.hashDirective && atLineStart && ch === "#") {
      let j = i + 1;
      while (j < line.length && /[A-Za-z_]/.test(line[j]!)) j += 1;
      push("keyword", line.slice(i, j));
      i = j;
      atLineStart = false;
      continue;
    }

    // Decorators (@dataclass, @Component)
    if (spec.decorators && ch === "@" && i + 1 < line.length && isIdentStart(line[i + 1]!)) {
      let j = i + 1;
      while (j < line.length && /[A-Za-z0-9_.]/.test(line[j]!)) j += 1;
      push("number", line.slice(i, j));
      i = j;
      atLineStart = false;
      continue;
    }

    // Shell variables ($VAR, ${VAR})
    if (spec.shellVars && ch === "$") {
      if (line[i + 1] === "{") {
        const end = line.indexOf("}", i + 2);
        const stop = end === -1 ? line.length : end + 1;
        push("type", line.slice(i, stop));
        i = stop;
        atLineStart = false;
        continue;
      }
      if (i + 1 < line.length && /[A-Za-z0-9_?@#*]/.test(line[i + 1]!)) {
        let j = i + 2;
        while (j < line.length && /[A-Za-z0-9_]/.test(line[j]!)) j += 1;
        push("type", line.slice(i, j));
        i = j;
        atLineStart = false;
        continue;
      }
    }

    // Python triple-quoted strings (optional f/r/b/u prefix)
    if (spec.tripleQuotes) {
      let prefixLen = 0;
      if (/[fFbBrRuU]/.test(ch) && (line.startsWith('"""', i + 1) || line.startsWith("'''", i + 1))) {
        prefixLen = 1;
      }
      const q = line.slice(i + prefixLen, i + prefixLen + 3);
      if (q === '"""' || q === "'''") {
        let j = i + prefixLen + 3;
        while (j < line.length) {
          if (line[j] === "\\" && j + 1 < line.length) { j += 2; continue; }
          if (line.startsWith(q, j)) { j += 3; break; }
          j += 1;
        }
        const closed = j >= i + prefixLen + 6 && line.endsWith(q, j);
        push("string", line.slice(i, j));
        if (!closed) state.quote = q;
        i = j;
        atLineStart = false;
        continue;
      }
    }

    // Quoted strings (including Python f/r/b/u single-char prefix)
    const isPyPrefixed = spec === PY_SPEC && /[fFbBrRuU]/.test(ch) && (line[i + 1] === '"' || line[i + 1] === "'");
    const quoteChar = isPyPrefixed ? line[i + 1]! : ch;
    const isQuote = quoteChar === '"'
      || (quoteChar === "'" && spec.singleQuoteString)
      || (quoteChar === "`" && spec.backtickString);
    if (isQuote) {
      const start = i + (isPyPrefixed ? 1 : 0);
      let j = start + 1;
      while (j < line.length) {
        if (line[j] === "\\" && j + 1 < line.length) { j += 2; continue; }
        if (line[j] === quoteChar) { j += 1; break; }
        j += 1;
      }
      const closed = j > start + 1 && line[j - 1] === quoteChar;
      const text = line.slice(i, j);
      if (spec.jsonKeys && closed) {
        let k = j;
        while (k < line.length && line[k] === " ") k += 1;
        push(line[k] === ":" ? "function" : "string", text);
      } else {
        push("string", text);
      }
      if (!closed && quoteChar === "`") state.quote = "`";
      i = j;
      atLineStart = false;
      continue;
    }

    // Shell CLI flags (--flag, -f) when preceded by whitespace
    if (spec.shellVars && ch === "-" && (i === 0 || line[i - 1] === " ") && i + 1 < line.length && /[A-Za-z-]/.test(line[i + 1]!)) {
      let j = i + 1;
      while (j < line.length && /[A-Za-z0-9_-]/.test(line[j]!)) j += 1;
      push("number", line.slice(i, j));
      i = j;
      atLineStart = false;
      continue;
    }

    // Numbers
    if (isDigit(ch) && (i === 0 || !isIdentPart(line[i - 1]!))) {
      let j = i + 1;
      while (j < line.length && /[0-9a-fA-FxXoObB_.]/.test(line[j]!)) j += 1;
      push("number", line.slice(i, j));
      i = j;
      atLineStart = false;
      continue;
    }

    // Identifiers, keywords, literals, types, function names/calls
    if (isIdentStart(ch)) {
      let j = i + 1;
      while (j < line.length && isIdentPart(line[j]!)) j += 1;
      const word = line.slice(i, j);
      const lookup = spec.caseInsensitive ? word.toLowerCase() : word;
      let k = j;
      while (k < line.length && line[k] === " ") k += 1;
      const isCall = line[k] === "(" || (spec === RUST_SPEC && line[j] === "!");

      if (afterFnDecl) {
        push("function", word);
        afterFnDecl = false;
      } else if (spec.literals.has(lookup)) {
        push("number", word);
      } else if (spec.keywords.has(lookup)) {
        push("keyword", word);
        if (spec.fnDeclKeywords.has(lookup)) afterFnDecl = true;
      } else if (spec.types.has(lookup)) {
        push("type", word);
      } else if (isCall) {
        push("function", word);
      } else {
        push("plain", word);
      }
      i = j;
      atLineStart = false;
      continue;
    }

    // Default punctuation / operator
    push("plain", ch);
    i += 1;
    atLineStart = false;
  }

  return tokens;
}
