import { normalizeGuid } from "../guid.js";
import type { EnumDefinition, EnumKind, TypeRegistrationEntry } from "./types.js";

// ---------------------------------------------------------------------------
// C# Comment Stripping (string/char-literal safe)
// ---------------------------------------------------------------------------

export function stripCSharpComments(source: string): string {
  let out = "";
  let i = 0;
  const n = source.length;

  while (i < n) {
    const ch = source[i];
    const next = i + 1 < n ? source[i + 1] : "";

    // Raw string literal ("""...""" or $"""...""", etc.)
    if (ch === '"' && source[i + 1] === '"' && source[i + 2] === '"') {
      let quoteCount = 0;
      while (i + quoteCount < n && source[i + quoteCount] === '"') {
        quoteCount++;
      }
      const delim = '"'.repeat(quoteCount);
      out += delim;
      i += quoteCount;
      const closeIdx = source.indexOf(delim, i);
      if (closeIdx === -1) {
        out += source.slice(i);
        i = n;
      } else {
        // Preserve newlines, replace interior with safe spaces so braces inside shader strings don't confuse brace matching
        const interior = source.slice(i, closeIdx);
        out += interior.replace(/[^\n]/g, " ") + delim;
        i = closeIdx + quoteCount;
      }
      continue;
    }

    // Verbatim string @"..."
    if ((ch === "@" && next === '"') || (ch === "$" && next === "@" && source[i + 2] === '"') || (ch === "@" && next === "$" && source[i + 2] === '"')) {
      const startPrefixLen = ch === "@" && next === '"' ? 2 : 3;
      out += source.slice(i, i + startPrefixLen);
      i += startPrefixLen;
      while (i < n) {
        if (source[i] === '"' && source[i + 1] === '"') {
          out += '""';
          i += 2;
        } else if (source[i] === '"') {
          out += '"';
          i++;
          break;
        } else {
          out += source[i] === "\n" ? "\n" : " ";
          i++;
        }
      }
      continue;
    }

    // Normal string "..."
    if (ch === '"') {
      out += '"';
      i++;
      while (i < n) {
        if (source[i] === "\\" && i + 1 < n) {
          out += source[i] + source[i + 1];
          i += 2;
        } else if (source[i] === '"') {
          out += '"';
          i++;
          break;
        } else {
          out += source[i++];
        }
      }
      continue;
    }

    // Char literal '...'
    if (ch === "'") {
      out += "'";
      i++;
      while (i < n) {
        if (source[i] === "\\" && i + 1 < n) {
          out += source[i] + source[i + 1];
          i += 2;
        } else if (source[i] === "'") {
          out += "'";
          i++;
          break;
        } else {
          out += source[i++];
        }
      }
      continue;
    }

    // Line comment //
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && source[i] !== "\n") {
        i++;
      }
      continue;
    }

    // Block comment /* ... */
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n) {
        if (source[i] === "*" && source[i + 1] === "/") {
          i += 2;
          break;
        }
        if (source[i] === "\n") out += "\n";
        i++;
      }
      continue;
    }

    out += ch;
    i++;
  }

  return out;
}

// ---------------------------------------------------------------------------
// .t3 File Parser (token pass keeping /*Name*/ comments paired with input GUIDs
// and ignoring everything inside "Children")
// ---------------------------------------------------------------------------

export interface ParsedT3Input {
  id: string;
  commentName?: string;
  defaultValue?: unknown;
}

export interface ParsedT3File {
  symbolId: string;
  name: string;
  inputs: ParsedT3Input[];
}

type T3Token =
  | { kind: "comment"; value: string }
  | { kind: "string"; value: string; raw: string }
  | { kind: "punct"; value: string }
  | { kind: "literal"; raw: string };

function tokenizeT3(text: string): T3Token[] {
  const tokens: T3Token[] = [];
  let i = 0;
  const n = text.length;

  while (i < n) {
    const ch = text[i];

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++;
      continue;
    }

    // Block comment /* ... */
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      const start = i;
      while (i < n && !(text[i] === "*" && text[i + 1] === "/")) {
        i++;
      }
      const value = text.slice(start, i).trim();
      i += 2;
      tokens.push({ kind: "comment", value });
      continue;
    }

    // Line comment //
    if (ch === "/" && text[i + 1] === "/") {
      i += 2;
      const start = i;
      while (i < n && text[i] !== "\n") i++;
      tokens.push({ kind: "comment", value: text.slice(start, i).trim() });
      continue;
    }

    // Punctuation
    if (ch === "{" || ch === "}" || ch === "[" || ch === "]" || ch === ":" || ch === ",") {
      tokens.push({ kind: "punct", value: ch });
      i++;
      continue;
    }

    // JSON String
    if (ch === '"') {
      const start = i;
      i++;
      while (i < n) {
        if (text[i] === "\\") {
          i += 2;
        } else if (text[i] === '"') {
          i++;
          break;
        } else {
          i++;
        }
      }
      const raw = text.slice(start, i);
      let value = raw.slice(1, -1);
      try {
        value = JSON.parse(raw) as string;
      } catch {
        // Keep unescaped fallback
      }
      tokens.push({ kind: "string", value, raw });
      continue;
    }

    // Number / boolean / null / NaN / Infinity
    const start = i;
    while (
      i < n &&
      text[i] !== " " &&
      text[i] !== "\t" &&
      text[i] !== "\r" &&
      text[i] !== "\n" &&
      text[i] !== "," &&
      text[i] !== "}" &&
      text[i] !== "]" &&
      text[i] !== ":" &&
      text[i] !== "/"
    ) {
      i++;
    }
    tokens.push({ kind: "literal", raw: text.slice(start, i) });
  }

  return tokens;
}

class T3Cursor {
  pos = 0;
  constructor(private readonly tokens: T3Token[]) {}

  peek(): T3Token | undefined {
    return this.tokens[this.pos];
  }

  next(): T3Token | undefined {
    return this.tokens[this.pos++];
  }

  skipComments(): string | undefined {
    let lastComment: string | undefined;
    while (this.pos < this.tokens.length && this.tokens[this.pos].kind === "comment") {
      lastComment = (this.tokens[this.pos] as { kind: "comment"; value: string }).value;
      this.pos++;
    }
    return lastComment;
  }

  parseValue(): unknown {
    this.skipComments();
    const tok = this.peek();
    if (!tok) return undefined;

    if (tok.kind === "string") {
      this.next();
      return tok.value;
    }
    if (tok.kind === "literal") {
      this.next();
      if (tok.raw === "true") return true;
      if (tok.raw === "false") return false;
      if (tok.raw === "null") return null;
      const num = Number(tok.raw);
      return Number.isNaN(num) ? tok.raw : num;
    }
    if (tok.kind === "punct" && tok.value === "{") {
      return this.parseObject();
    }
    if (tok.kind === "punct" && tok.value === "[") {
      return this.parseArray();
    }
    this.next();
    return undefined;
  }

  parseObject(): Record<string, unknown> {
    this.skipComments();
    const open = this.next();
    if (!open || open.kind !== "punct" || open.value !== "{") return {};

    const obj: Record<string, unknown> = {};
    while (this.pos < this.tokens.length) {
      this.skipComments();
      const tok = this.peek();
      if (!tok) break;
      if (tok.kind === "punct" && tok.value === "}") {
        this.next();
        break;
      }
      if (tok.kind === "punct" && tok.value === ",") {
        this.next();
        continue;
      }
      if (tok.kind !== "string") {
        this.next();
        continue;
      }
      const key = tok.value;
      this.next();
      this.skipComments();
      const colon = this.peek();
      if (colon && colon.kind === "punct" && colon.value === ":") {
        this.next();
      }
      obj[key] = this.parseValue();
    }
    return obj;
  }

  parseArray(): unknown[] {
    this.skipComments();
    const open = this.next();
    if (!open || open.kind !== "punct" || open.value !== "[") return [];

    const arr: unknown[] = [];
    while (this.pos < this.tokens.length) {
      this.skipComments();
      const tok = this.peek();
      if (!tok) break;
      if (tok.kind === "punct" && tok.value === "]") {
        this.next();
        break;
      }
      if (tok.kind === "punct" && tok.value === ",") {
        this.next();
        continue;
      }
      arr.push(this.parseValue());
    }
    return arr;
  }

  skipValue(): void {
    this.skipComments();
    const tok = this.peek();
    if (!tok) return;
    if (tok.kind === "punct" && (tok.value === "{" || tok.value === "[")) {
      const openChar = tok.value;
      const closeChar = openChar === "{" ? "}" : "]";
      let depth = 0;
      while (this.pos < this.tokens.length) {
        const t = this.next()!;
        if (t.kind === "punct" && t.value === openChar) depth++;
        else if (t.kind === "punct" && t.value === closeChar) {
          depth--;
          if (depth === 0) break;
        }
      }
      return;
    }
    this.next();
  }
}

export function parseT3File(text: string): ParsedT3File | null {
  const tokens = tokenizeT3(text);
  const cursor = new T3Cursor(tokens);
  cursor.skipComments();

  const open = cursor.next();
  if (!open || open.kind !== "punct" || open.value !== "{") {
    return null;
  }

  let symbolId = "";
  let name = "";
  const inputs: ParsedT3Input[] = [];

  while (cursor.pos < tokens.length) {
    cursor.skipComments();
    const tok = cursor.peek();
    if (!tok) break;
    if (tok.kind === "punct" && tok.value === "}") {
      cursor.next();
      break;
    }
    if (tok.kind === "punct" && tok.value === ",") {
      cursor.next();
      continue;
    }
    if (tok.kind !== "string") {
      cursor.next();
      continue;
    }

    const key = tok.value;
    cursor.next();
    cursor.skipComments();
    const colon = cursor.peek();
    if (colon && colon.kind === "punct" && colon.value === ":") {
      cursor.next();
    }

    if (key === "Id") {
      const v = cursor.parseValue();
      const idComment = cursor.skipComments();
      if (typeof v === "string") symbolId = normalizeGuid(v);
      if (!name && idComment) name = idComment;
    } else if (key === "Name") {
      const v = cursor.parseValue();
      if (typeof v === "string") name = v;
    } else if (key === "Inputs") {
      cursor.skipComments();
      const arrOpen = cursor.peek();
      if (arrOpen && arrOpen.kind === "punct" && arrOpen.value === "[") {
        cursor.next();
        while (cursor.pos < tokens.length) {
          const preComment = cursor.skipComments();
          const itemTok = cursor.peek();
          if (!itemTok) break;
          if (itemTok.kind === "punct" && itemTok.value === "]") {
            cursor.next();
            break;
          }
          if (itemTok.kind === "punct" && itemTok.value === ",") {
            cursor.next();
            continue;
          }
          if (itemTok.kind === "punct" && itemTok.value === "{") {
            cursor.next();
            let inputId = "";
            let defaultValue: unknown = undefined;
            let inlineComment = preComment;

            while (cursor.pos < tokens.length) {
              const c = cursor.skipComments();
              if (c && !inlineComment) inlineComment = c;
              const propTok = cursor.peek();
              if (!propTok) break;
              if (propTok.kind === "punct" && propTok.value === "}") {
                cursor.next();
                break;
              }
              if (propTok.kind === "punct" && propTok.value === ",") {
                cursor.next();
                continue;
              }
              if (propTok.kind !== "string") {
                cursor.next();
                continue;
              }
              const propKey = propTok.value;
              cursor.next();
              const cAfterKey = cursor.skipComments();
              if (cAfterKey && !inlineComment) inlineComment = cAfterKey;
              const propColon = cursor.peek();
              if (propColon && propColon.kind === "punct" && propColon.value === ":") {
                cursor.next();
              }
              const cBeforeVal = cursor.skipComments();
              if (cBeforeVal && !inlineComment) inlineComment = cBeforeVal;

              const propVal = cursor.parseValue();
              const cAfterVal = cursor.skipComments();
              if (propKey === "Id" && typeof propVal === "string") {
                inputId = normalizeGuid(propVal);
                if (cAfterVal) inlineComment = cAfterVal;
              } else if (propKey === "DefaultValue") {
                defaultValue = propVal;
              }
            }

            if (inputId) {
              inputs.push({
                id: inputId,
                commentName: inlineComment ? cleanT3CommentName(inlineComment) : undefined,
                defaultValue,
              });
            }
          } else {
            cursor.skipValue();
          }
        }
      } else {
        cursor.skipValue();
      }
    } else {
      // Explicitly skip Children, Connections, Outputs, etc. so composite child nodes never leak in.
      cursor.skipValue();
    }
  }

  if (!symbolId) return null;
  return { symbolId, name, inputs };
}

function cleanT3CommentName(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed;
}

// ---------------------------------------------------------------------------
// C# Enum Parser (supports explicit ints, hex, shifts, bitwise expressions, [Flags])
// ---------------------------------------------------------------------------

export function parseCSharpEnums(
  source: string,
  kind: EnumKind,
  sourceFile?: string
): EnumDefinition[] {
  const clean = stripCSharpComments(source);
  const results: EnumDefinition[] = [];

  const enumRe =
    /((?:\[[^\]]*\]\s*)*)(?:public|internal|private|protected)?\s*enum\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*:\s*[A-Za-z0-9_.]+)?\s*\{/g;

  let match: RegExpExecArray | null;
  while ((match = enumRe.exec(clean)) !== null) {
    const attrs = match[1] ?? "";
    const name = match[2];
    const isFlags = /\[\s*(?:System\.)?Flags(?:Attribute)?\s*\]/.test(attrs);
    const bodyStart = enumRe.lastIndex;

    // Find matching closing brace
    let depth = 1;
    let i = bodyStart;
    while (i < clean.length && depth > 0) {
      if (clean[i] === "{") depth++;
      else if (clean[i] === "}") depth--;
      i++;
    }
    const body = clean.slice(bodyStart, i - 1);
    const values = parseEnumMembers(body);
    results.push({
      name,
      kind,
      isFlags,
      values,
      sourceFile,
    });
  }

  return results;
}

function parseEnumMembers(body: string): Record<string, number> {
  const values: Record<string, number> = {};
  // Strip any attributes inside enum body (e.g. [Description("...")])
  const cleaned = body.replace(/\[[^\]]*\]/g, "");
  const entries = cleaned.split(",");
  let nextVal = 0;

  for (const rawEntry of entries) {
    const entry = rawEntry.trim();
    if (!entry) continue;

    const eqIdx = entry.indexOf("=");
    if (eqIdx === -1) {
      const memberName = entry.trim();
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(memberName)) {
        values[memberName] = nextVal;
        nextVal = nextVal + 1;
      }
    } else {
      const memberName = entry.slice(0, eqIdx).trim();
      const expr = entry.slice(eqIdx + 1).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(memberName)) continue;

      const evaluated = evaluateEnumExpr(expr, values);
      if (evaluated !== null) {
        values[memberName] = evaluated;
        nextVal = evaluated + 1;
      }
    }
  }

  return values;
}

function evaluateEnumExpr(expr: string, known: Record<string, number>): number | null {
  // Replace casts like (int), (uint), (byte), unchecked(...)
  let s = expr
    .replace(/\bunchecked\s*\(/g, "(")
    .replace(/\(\s*(?:sbyte|byte|short|ushort|int|uint|long|ulong)\s*\)/g, "")
    .trim();

  // Replace known member references (including EnumName.Member or bare Member)
  s = s.replace(/\b(?:[A-Za-z_][A-Za-z0-9_]*\.)?([A-Za-z_][A-Za-z0-9_]*)\b/g, (full, ident) => {
    if (Object.prototype.hasOwnProperty.call(known, ident)) {
      return String(known[ident]);
    }
    // Keep hex/binary literals intact (0x... won't match because starts with digit)
    return full;
  });

  // Normalize C# numeric suffixes (u, U, l, L, ul, UL) and digit separators (_)
  s = s.replace(/\b(0x[0-9a-fA-F_]+|0b[01_]+|\d[\d_]*)(?:[uUlL]{1,2})?\b/g, (_, numRaw: string) => {
    const cleanNum = numRaw.replace(/_/g, "");
    if (cleanNum.startsWith("0x") || cleanNum.startsWith("0X")) {
      return String(parseInt(cleanNum.slice(2), 16));
    }
    if (cleanNum.startsWith("0b") || cleanNum.startsWith("0B")) {
      return String(parseInt(cleanNum.slice(2), 2));
    }
    return cleanNum;
  });

  // Strict allow-list before evaluation: digits, whitespace, parentheses, bitwise/arithmetic ops
  if (!/^[\d\s()+\-*|&^~<>]+$/.test(s)) {
    return null;
  }

  try {
    // Evaluate safe integer constant expression via recursive descent
    const val = evalIntConst(s);
    return Number.isFinite(val) ? val : null;
  } catch {
    return null;
  }
}

function evalIntConst(expr: string): number {
  const tokens: string[] = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if ((ch === "<" && expr[i + 1] === "<") || (ch === ">" && expr[i + 1] === ">")) {
      tokens.push(ch + ch);
      i += 2;
      continue;
    }
    if ("()+-*|&^~".includes(ch)) {
      tokens.push(ch);
      i++;
      continue;
    }
    if (/\d/.test(ch)) {
      const start = i;
      while (i < expr.length && /\d/.test(expr[i])) i++;
      tokens.push(expr.slice(start, i));
      continue;
    }
    throw new Error(`Unexpected char: ${ch}`);
  }

  let pos = 0;
  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];

  function parseOr(): number {
    let left = parseXor();
    while (peek() === "|") {
      consume();
      left = (left | parseXor()) >>> 0;
      if (left > 0x7fffffff) left = left | 0;
    }
    return left;
  }
  function parseXor(): number {
    let left = parseAnd();
    while (peek() === "^") {
      consume();
      left = left ^ parseAnd();
    }
    return left;
  }
  function parseAnd(): number {
    let left = parseShift();
    while (peek() === "&") {
      consume();
      left = left & parseShift();
    }
    return left;
  }
  function parseShift(): number {
    let left = parseAdd();
    while (peek() === "<<" || peek() === ">>") {
      const op = consume();
      const right = parseAdd();
      left = op === "<<" ? left << right : left >> right;
    }
    return left;
  }
  function parseAdd(): number {
    let left = parseMul();
    while (peek() === "+" || peek() === "-") {
      const op = consume();
      const right = parseMul();
      left = op === "+" ? left + right : left - right;
    }
    return left;
  }
  function parseMul(): number {
    let left = parseUnary();
    while (peek() === "*") {
      consume();
      left = left * parseUnary();
    }
    return left;
  }
  function parseUnary(): number {
    if (peek() === "-") {
      consume();
      return -parseUnary();
    }
    if (peek() === "+") {
      consume();
      return parseUnary();
    }
    if (peek() === "~") {
      consume();
      return ~parseUnary();
    }
    if (peek() === "(") {
      consume();
      const v = parseOr();
      if (consume() !== ")") throw new Error("Unmatched (");
      return v;
    }
    const tok = consume();
    if (!tok || !/^\d+$/.test(tok)) throw new Error(`Expected int, got ${tok}`);
    return parseInt(tok, 10);
  }

  const result = parseOr();
  if (pos !== tokens.length) throw new Error("Trailing tokens");
  return result;
}

// ---------------------------------------------------------------------------
// Operator .cs File Parser (Inputs, Outputs, MappedType, local enums)
// ---------------------------------------------------------------------------

export interface ParsedCsInput {
  id: string;
  fieldName: string;
  type: string;
  isMultiInput: boolean;
  mappedType?: string;
}

export interface ParsedCsOutput {
  id: string;
  fieldName: string;
  type: string;
  slotKind: string;
}

export interface ParsedCsOperator {
  namespace?: string;
  className?: string;
  inputs: ParsedCsInput[];
  outputs: ParsedCsOutput[];
  localEnums: EnumDefinition[];
}

export function parseOperatorCsFile(
  source: string,
  expectedClassName?: string,
  sourceFile?: string
): ParsedCsOperator {
  const clean = stripCSharpComments(source);
  const localEnums = parseCSharpEnums(clean, "mapped-int", sourceFile);
  const nsMatch = /\bnamespace\s+([A-Za-z_][A-Za-z0-9_.]*)\s*[;{]/.exec(clean);
  const csNamespace = nsMatch ? nsMatch[1].trim() : undefined;

  // Locate the operator's own class body (the class inheriting from Instance<...> or matching expectedClassName)
  const classBody = extractOperatorClassBody(clean, expectedClassName);
  const searchRegion = classBody?.body ?? clean;

  // Strip nested class/struct bodies inside the operator class so nested helper fields aren't matched as operator slots
  const topLevelBody = stripNestedTypeBodies(searchRegion);

  const inputs: ParsedCsInput[] = [];
  const outputs: ParsedCsOutput[] = [];

  // Match [Input(...)] with balanced parentheses (handles MappedType = typeof(X))
  const inputAttrStartRe = /\[Input\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = inputAttrStartRe.exec(topLevelBody)) !== null) {
    const parenClose = findMatchingParen(topLevelBody, inputAttrStartRe.lastIndex);
    if (parenClose === -1) continue;
    const attrArgs = topLevelBody.slice(inputAttrStartRe.lastIndex, parenClose);
    const bracketClose = topLevelBody.indexOf("]", parenClose);
    if (bracketClose === -1) continue;

    const guidMatch = /Guid\s*=\s*"([^"]+)"/.exec(attrArgs);
    if (!guidMatch) continue;
    const id = normalizeGuid(guidMatch[1]);

    const mappedMatch = /MappedType\s*=\s*typeof\s*\(\s*([^)]+)\s*\)/.exec(attrArgs);
    const mappedType = mappedMatch ? mappedMatch[1].trim() : undefined;

    // Look ahead from end of [Input(...)] past any additional attributes [Foo(...)] and whitespace
    const afterAttr = skipAttributesAndWhitespace(topLevelBody, bracketClose + 1);
    const field = parseSlotFieldAt(topLevelBody, afterAttr);
    if (field && (field.slotKind === "InputSlot" || field.slotKind === "MultiInputSlot")) {
      inputs.push({
        id,
        fieldName: field.fieldName,
        type: normalizeTypeName(field.typeArg),
        isMultiInput: field.slotKind === "MultiInputSlot",
        mappedType,
      });
    }
  }

  // Match [Output(...)] with balanced parentheses
  const outputAttrStartRe = /\[Output\s*\(/g;
  while ((m = outputAttrStartRe.exec(topLevelBody)) !== null) {
    const parenClose = findMatchingParen(topLevelBody, outputAttrStartRe.lastIndex);
    if (parenClose === -1) continue;
    const attrArgs = topLevelBody.slice(outputAttrStartRe.lastIndex, parenClose);
    const bracketClose = topLevelBody.indexOf("]", parenClose);
    if (bracketClose === -1) continue;

    const guidMatch = /Guid\s*=\s*"([^"]+)"/.exec(attrArgs);
    if (!guidMatch) continue;
    const id = normalizeGuid(guidMatch[1]);

    const afterAttr = skipAttributesAndWhitespace(topLevelBody, bracketClose + 1);
    const field = parseSlotFieldAt(topLevelBody, afterAttr);
    if (field) {
      outputs.push({
        id,
        fieldName: field.fieldName,
        type: normalizeTypeName(field.typeArg),
        slotKind: field.slotKind,
      });
    }
  }

  return {
    namespace: csNamespace,
    className: classBody?.name,
    inputs,
    outputs,
    localEnums,
  };
}

function extractOperatorClassBody(
  clean: string,
  expectedClassName?: string
): { name: string; body: string } | null {
  const classRe =
    /\b(?:public|internal|private|protected)?\s*(?:sealed|abstract|static|partial)?\s*(?:sealed|abstract|static|partial)?\s*class\s+([A-Za-z_][A-Za-z0-9_]*)[^{]*\{/g;
  const candidates: Array<{ name: string; header: string; body: string }> = [];

  let m: RegExpExecArray | null;
  while ((m = classRe.exec(clean)) !== null) {
    const name = m[1];
    const header = m[0];
    const start = classRe.lastIndex;
    let depth = 1;
    let i = start;
    while (i < clean.length && depth > 0) {
      if (clean[i] === "{") depth++;
      else if (clean[i] === "}") depth--;
      i++;
    }
    const body = clean.slice(start, i - 1);
    candidates.push({ name, header, body });
  }

  if (candidates.length === 0) return null;
  if (expectedClassName) {
    const exact = candidates.find((c) => c.name === expectedClassName);
    if (exact) return { name: exact.name, body: exact.body };
  }
  const instanceDerived = candidates.find((c) => /:\s*[^{]*\bInstance\s*</.test(c.header));
  if (instanceDerived) return { name: instanceDerived.name, body: instanceDerived.body };
  return { name: candidates[0].name, body: candidates[0].body };
}

function stripNestedTypeBodies(body: string): string {
  // Replace bodies of nested class/struct/record/interface/enum declarations with empty braces {}
  // so only the operator's own member declarations remain.
  const nestedRe = /\b(?:class|struct|record|interface|enum)\s+[A-Za-z_][A-Za-z0-9_]*[^{;]*\{/g;
  let result = "";
  let lastIndex = 0;
  let m: RegExpExecArray | null;

  while ((m = nestedRe.exec(body)) !== null) {
    result += body.slice(lastIndex, m.index);
    const openEnd = nestedRe.lastIndex;
    let depth = 1;
    let i = openEnd;
    while (i < body.length && depth > 0) {
      if (body[i] === "{") depth++;
      else if (body[i] === "}") depth--;
      i++;
    }
    result += "{}";
    lastIndex = i;
    nestedRe.lastIndex = i;
  }

  result += body.slice(lastIndex);
  return result;
}

function skipAttributesAndWhitespace(src: string, start: number): number {
  let i = start;
  while (i < src.length) {
    while (i < src.length && /\s/.test(src[i])) i++;
    if (src[i] === "[") {
      let depth = 1;
      i++;
      while (i < src.length && depth > 0) {
        if (src[i] === "[") depth++;
        else if (src[i] === "]") depth--;
        i++;
      }
      continue;
    }
    break;
  }
  return i;
}

function parseSlotFieldAt(
  src: string,
  start: number
): { slotKind: string; typeArg: string; fieldName: string } | null {
  const slice = src.slice(start, start + 350);
  // Match modifiers then SlotKind<...> FieldName
  const prefixRe =
    /^(?:(?:public|internal|private|protected|readonly|static|new|override|virtual)\s+)*([A-Za-z_][A-Za-z0-9_.]*)\s*</;
  const pm = prefixRe.exec(slice);
  if (!pm) return null;

  const fullSlotKind = pm[1];
  const slotKind = fullSlotKind.includes(".")
    ? fullSlotKind.slice(fullSlotKind.lastIndexOf(".") + 1)
    : fullSlotKind;

  // Balance angle brackets for generic type argument (e.g. List<Vector4>, Dictionary<string, float>)
  const angleStart = pm[0].length - 1;
  let depth = 1;
  let i = angleStart + 1;
  while (i < slice.length && depth > 0) {
    if (slice[i] === "<") depth++;
    else if (slice[i] === ">") depth--;
    i++;
  }
  if (depth !== 0) return null;

  const typeArg = slice.slice(angleStart + 1, i - 1).trim();
  const rest = slice.slice(i);
  const nameMatch = /^\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(rest);
  if (!nameMatch) return null;

  return { slotKind, typeArg, fieldName: nameMatch[1] };
}

export function normalizeTypeName(raw: string): string {
  // Collapse whitespace around commas/generics and simplify common C# aliases to canonical names if needed
  return raw.replace(/\s+/g, " ").replace(/\s*,\s*/g, ", ").replace(/\s*<\s*/g, "<").replace(/\s*>\s*/g, ">").trim();
}

// ---------------------------------------------------------------------------
// RegisterType Parser (SymbolPackage.TypeRegistration.cs + package .cs files)
// ---------------------------------------------------------------------------

export function parseTypeRegistrations(
  source: string,
  sourceFile?: string
): TypeRegistrationEntry[] {
  const clean = stripCSharpComments(source);
  const entries: TypeRegistrationEntry[] = [];

  const callRe = /\bRegisterType\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = callRe.exec(clean)) !== null) {
    const argsStart = callRe.lastIndex;
    const argsEnd = findMatchingParen(clean, argsStart);
    if (argsEnd === -1) continue;

    const argsStr = clean.slice(argsStart, argsEnd);
    const args = splitTopLevelArgs(argsStr);
    if (args.length < 2) continue;

    const typeofMatch = /typeof\s*\(\s*([^)]+)\s*\)/.exec(args[0]);
    if (!typeofMatch) continue;

    const rawType = normalizeTypeName(typeofMatch[1]);
    // 5-arg RegisterType has JSON reader/writer; 3-arg RegisterType has NO JSON converter.
    // Also detect JsonToEnumValue<...> anywhere in the arguments.
    const hasJsonConverter = args.length >= 5;
    const isNativeEnum = args.some((a) => /\bJsonToEnumValue\b/.test(a));

    entries.push({
      typeName: rawType,
      hasJsonConverter,
      isNativeEnum,
      sourceFile,
    });
  }

  return entries;
}

function findMatchingParen(src: string, startAfterOpen: number): number {
  let depth = 1;
  let i = startAfterOpen;
  while (i < src.length && depth > 0) {
    const ch = src[i];
    if (ch === '"') {
      i++;
      while (i < src.length) {
        if (src[i] === "\\") i += 2;
        else if (src[i] === '"') {
          i++;
          break;
        } else i++;
      }
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    i++;
  }
  return depth === 0 ? i - 1 : -1;
}

function splitTopLevelArgs(argsStr: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let paren = 0;
  let angle = 0;
  let brace = 0;
  let bracket = 0;

  for (let i = 0; i < argsStr.length; i++) {
    const ch = argsStr[i];
    if (ch === '"') {
      cur += ch;
      i++;
      while (i < argsStr.length) {
        cur += argsStr[i];
        if (argsStr[i] === "\\" && i + 1 < argsStr.length) {
          i++;
          cur += argsStr[i];
        } else if (argsStr[i] === '"') {
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "(") paren++;
    else if (ch === ")") paren--;
    else if (ch === "<") angle++;
    else if (ch === ">" && argsStr[i - 1] !== "=") angle--;
    else if (ch === "{") brace++;
    else if (ch === "}") brace--;
    else if (ch === "[") bracket++;
    else if (ch === "]") bracket--;

    if (ch === "," && paren === 0 && angle === 0 && brace === 0 && bracket === 0) {
      parts.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

// ---------------------------------------------------------------------------
// Operator .md Docs Parser (inputs table, outputs table, AKA aliases, help text)
// ---------------------------------------------------------------------------

export interface ParsedMdInput {
  name: string;
  type: string;
  relevancy?: string;
  description?: string;
}

export interface ParsedMdOutput {
  name: string;
  type: string;
}

export interface ParsedMdDoc {
  summary?: string;
  helpText?: string;
  aliases: string[];
  inputs: ParsedMdInput[];
  outputs: ParsedMdOutput[];
}

export function parseOperatorMd(markdown: string): ParsedMdDoc {
  const lines = markdown.split(/\r?\n/);
  const aliases: string[] = [];
  const inputs: ParsedMdInput[] = [];
  const outputs: ParsedMdOutput[] = [];
  const proseLines: string[] = [];

  let section: "top" | "inputs" | "outputs" | "other" = "top";
  let tableHeaderCols: string[] | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    // Detect AKA: line
    const akaMatch = /^(?:\*\*)?AKA:?(?:\*\*)?\s*(.+)$/i.exec(trimmed);
    if (akaMatch) {
      const items = akaMatch[1]
        .split(/[,;]/)
        .map((s) => s.replace(/[`*_]/g, "").trim())
        .filter(Boolean);
      aliases.push(...items);
      continue;
    }

    // Section headers
    const headingMatch = /^#{1,4}\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const h = headingMatch[1].trim().toLowerCase();
      tableHeaderCols = null;
      if (h === "inputs" || h === "input parameters" || h === "parameters") {
        section = "inputs";
      } else if (h === "outputs" || h === "output") {
        section = "outputs";
      } else if (i > 0) {
        section = "other";
      }
      continue;
    }

    // Markdown table rows
    if (trimmed.startsWith("|") && trimmed.endsWith("|")) {
      const cells = trimmed
        .slice(1, -1)
        .split("|")
        .map((c) => c.trim());

      // Separator row |---|---|
      if (cells.every((c) => /^:?-+:?$/.test(c))) {
        continue;
      }

      if (!tableHeaderCols) {
        tableHeaderCols = cells.map((c) => c.toLowerCase());
        continue;
      }

      if (section === "inputs") {
        // Handle TiXL's ExportWikiDocumentation 2-column format:
        // | **Name** (Type Relevancy) | Description |
        if (tableHeaderCols.length === 2 && tableHeaderCols[0].includes("relevancy")) {
          const left = stripMdFormatting(cells[0] ?? "");
          const desc = stripMdFormatting(cells[1] ?? "");
          const lm = /^([^\s(]+)\s*\(([^)]+)\)/.exec(left);
          if (lm) {
            const rawName = lm[1].trim();
            const parts = lm[2].trim().split(/\s+/);
            const rawType = parts[0] ?? "";
            const relevancy = parts.slice(1).join(" ") || undefined;
            inputs.push({
              name: rawName,
              type: rawType,
              relevancy,
              description: desc && desc !== "—" ? desc : undefined,
            });
          }
          continue;
        }

        const nameIdx = findCol(tableHeaderCols, ["name", "input", "parameter"]);
        const typeIdx = findCol(tableHeaderCols, ["type"]);
        const relIdx = findCol(tableHeaderCols, ["relevancy", "relevance"]);
        const descIdx = findCol(tableHeaderCols, ["description", "help", "notes"]);
        const rawName = stripMdFormatting(cells[nameIdx >= 0 ? nameIdx : 0] ?? "");
        const rawType = stripMdFormatting(cells[typeIdx >= 0 ? typeIdx : 1] ?? "");
        if (rawName) {
          inputs.push({
            name: rawName,
            type: rawType,
            relevancy: relIdx >= 0 ? stripMdFormatting(cells[relIdx] ?? "") : undefined,
            description: descIdx >= 0 ? stripMdFormatting(cells[descIdx] ?? "") : undefined,
          });
        }
      } else if (section === "outputs") {
        const nameIdx = findCol(tableHeaderCols, ["name", "output"]);
        const typeIdx = findCol(tableHeaderCols, ["type"]);
        const rawName = stripMdFormatting(cells[nameIdx >= 0 ? nameIdx : 0] ?? "");
        const rawType = stripMdFormatting(cells[typeIdx >= 0 ? typeIdx : 1] ?? "");
        if (rawName) {
          outputs.push({ name: rawName, type: rawType });
        }
      }
      continue;
    }

    tableHeaderCols = null;
    if (section === "top" && trimmed && !trimmed.startsWith("---")) {
      proseLines.push(trimmed);
    }
  }

  const helpText = proseLines.join("\n").trim() || undefined;
  const summary = proseLines[0] || undefined;

  return { summary, helpText, aliases, inputs, outputs };
}

function findCol(headers: string[], names: string[]): number {
  for (const name of names) {
    const idx = headers.findIndex((h) => h.includes(name));
    if (idx !== -1) return idx;
  }
  return -1;
}

function stripMdFormatting(s: string): string {
  return s
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\*\*([^*]*)\*\*/g, "$1")
    .replace(/\*([^*]*)\*/g, "$1")
    .replace(/<br\s*\/?>/gi, " ")
    .trim();
}

// ---------------------------------------------------------------------------
// .t3ui File Parser (Description, AKA aliases, InputUis relevancy/description, OutputUis)
// ---------------------------------------------------------------------------

export interface ParsedT3UiInput {
  id: string;
  relevancy?: string;
  description?: string;
}

export interface ParsedT3UiFile {
  symbolId: string;
  description?: string;
  summary?: string;
  aliases: string[];
  inputsById: Record<string, ParsedT3UiInput>;
}

export function extractAkaAliases(text: string): string[] {
  const aliases: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:\*\*)?AKA:?(?:\*\*)?\s*(.+)$/i.exec(line);
    if (m) {
      const items = m[1]
        .split(/[,;]/)
        .map((s) => s.replace(/[`*_]/g, "").trim())
        .filter(Boolean);
      aliases.push(...items);
    }
  }
  return aliases;
}

export function parseT3UiFile(text: string): ParsedT3UiFile | null {
  const tokens = tokenizeT3(text);
  const cursor = new T3Cursor(tokens);
  const root = cursor.parseValue();
  if (!root || typeof root !== "object" || Array.isArray(root)) return null;
  const obj = root as Record<string, unknown>;
  const rawId = typeof obj.Id === "string" ? obj.Id : "";
  if (!rawId) return null;

  const description = typeof obj.Description === "string" ? obj.Description.trim() : undefined;
  const summary = description ? description.split(/\r?\n/)[0].trim() : undefined;
  const aliases = description ? extractAkaAliases(description) : [];
  const inputsById: Record<string, ParsedT3UiInput> = {};

  if (Array.isArray(obj.InputUis)) {
    for (const entry of obj.InputUis) {
      if (!entry || typeof entry !== "object") continue;
      const e = entry as Record<string, unknown>;
      if (typeof e.InputId !== "string") continue;
      const id = normalizeGuid(e.InputId);
      inputsById[id] = {
        id,
        relevancy: typeof e.Relevancy === "string" ? e.Relevancy : undefined,
        description: typeof e.Description === "string" ? e.Description.trim() : undefined,
      };
    }
  }

  return {
    symbolId: normalizeGuid(rawId),
    description,
    summary,
    aliases,
    inputsById,
  };
}
