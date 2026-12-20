export interface HtmlScanHandlers {
  onOpen?: (
    tag: string,
    attrsStart: number,
    attrsEnd: number,
    classStart: number,
    classEnd: number,
    depth: number,
    selfClosing: boolean,
  ) => boolean | undefined;
  onClose?: (tag: string, depth: number) => boolean | undefined;
  wantText?: () => boolean;
  onText?: (text: string) => boolean | undefined;
}

const VOID_ELEMENTS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: "\u00A0",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  trade: "™",
  reg: "®",
  copy: "©",
};

const ENTITY_REGEX = /&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g;

export function decodeHtmlEntities(input: string): string {
  if (input.indexOf("&") === -1) return input;

  return input.replace(ENTITY_REGEX, (match, entity: string) => {
    const first = entity.charCodeAt(0);
    if (first === 35 /* '#' */) {
      const second = entity.charCodeAt(1);
      const isHex = second === 120 /* 'x' */ || second === 88 /* 'X' */;
      const codePoint = Number.parseInt(entity.slice(isHex ? 2 : 1), isHex ? 16 : 10);
      if (Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff) {
        return String.fromCodePoint(codePoint);
      }
      return match;
    }

    return NAMED_ENTITIES[entity.toLowerCase()] ?? match;
  });
}

function isWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

function isTagNameChar(code: number): boolean {
  return (
    (code >= 97 && code <= 122) || // a-z
    (code >= 65 && code <= 90) || // A-Z
    (code >= 48 && code <= 57) || // 0-9
    code === 45 || // -
    code === 95 || // _
    code === 58 // :
  );
}

function skipWhitespace(html: string, start: number, end: number): number {
  let i = start;
  while (i < end && isWhitespace(html.charCodeAt(i))) {
    i += 1;
  }
  return i;
}

function toLowerAsciiCode(code: number): number {
  return code >= 65 && code <= 90 ? code + 32 : code;
}

function equalsLowerAscii(html: string, start: number, end: number, lowerTarget: string): boolean {
  const len = lowerTarget.length;
  if (end - start !== len) return false;
  for (let i = 0; i < len; i += 1) {
    if (toLowerAsciiCode(html.charCodeAt(start + i)) !== lowerTarget.charCodeAt(i)) {
      return false;
    }
  }
  return true;
}

function sliceLowerAscii(html: string, start: number, end: number): string {
  for (let i = start; i < end; i += 1) {
    const code = html.charCodeAt(i);
    if (code >= 65 && code <= 90) {
      return html.slice(start, end).toLowerCase();
    }
  }
  return html.slice(start, end);
}

/**
 * Zero-allocation class token matcher over the raw attribute value slice [start, end).
 */
export function hasClass(html: string, start: number, end: number, target: string): boolean {
  if (start < 0 || start >= end) return false;
  const targetLen = target.length;
  let i = start;

  while (i < end) {
    i = skipWhitespace(html, i, end);
    if (i >= end) return false;
    const tokenStart = i;
    while (i < end && !isWhitespace(html.charCodeAt(i))) {
      i += 1;
    }
    if (i - tokenStart === targetLen) {
      let matched = true;
      for (let j = 0; j < targetLen; j += 1) {
        if (html.charCodeAt(tokenStart + j) !== target.charCodeAt(j)) {
          matched = false;
          break;
        }
      }
      if (matched) return true;
    }
  }
  return false;
}

/**
 * Lazy attribute lookup over [attrsStart, attrsEnd).
 * Only allocates and entity-decodes for the first attribute matching lowercase targetName.
 */
export function getAttr(
  html: string,
  attrsStart: number,
  attrsEnd: number,
  targetName: string,
): string | null {
  let i = attrsStart;

  while (i < attrsEnd) {
    i = skipWhitespace(html, i, attrsEnd);
    if (i >= attrsEnd) break;

    const code = html.charCodeAt(i);
    if (code === 62 /* '>' */ || (code === 47 /* '/' */ && html.charCodeAt(i + 1) === 62)) {
      break;
    }

    const nameStart = i;
    while (i < attrsEnd) {
      const c = html.charCodeAt(i);
      if (isWhitespace(c) || c === 61 /* '=' */ || c === 62 /* '>' */ || c === 47 /* '/' */) {
        break;
      }
      i += 1;
    }
    const nameEnd = i;
    if (nameEnd === nameStart) {
      i += 1;
      continue;
    }

    const matched = equalsLowerAscii(html, nameStart, nameEnd, targetName);
    i = skipWhitespace(html, i, attrsEnd);

    let valStart = i;
    let valEnd = i;
    if (i < attrsEnd && html.charCodeAt(i) === 61 /* '=' */) {
      i = skipWhitespace(html, i + 1, attrsEnd);
      const quote = html.charCodeAt(i);
      if (quote === 34 /* '"' */ || quote === 39 /* "'" */) {
        valStart = i + 1;
        const closeQuote = html.indexOf(quote === 34 ? '"' : "'", valStart);
        if (closeQuote === -1 || closeQuote > attrsEnd) {
          valEnd = attrsEnd;
          i = attrsEnd;
        } else {
          valEnd = closeQuote;
          i = closeQuote + 1;
        }
      } else {
        valStart = i;
        while (i < attrsEnd) {
          const c = html.charCodeAt(i);
          if (isWhitespace(c) || c === 62 /* '>' */) break;
          i += 1;
        }
        valEnd = i;
      }
    }

    if (matched) {
      return decodeHtmlEntities(html.slice(valStart, valEnd));
    }
  }

  return null;
}

function skipRawText(html: string, start: number, tag: string): number {
  const len = html.length;
  const tagLen = tag.length;
  let pos = start;

  while (pos < len) {
    const closeIdx = html.indexOf("</", pos);
    if (closeIdx === -1) return len;

    const nameStart = closeIdx + 2;
    const nameEnd = nameStart + tagLen;
    if (nameEnd <= len && equalsLowerAscii(html, nameStart, nameEnd, tag)) {
      const after = nameEnd < len ? html.charCodeAt(nameEnd) : 62;
      if (after === 62 /* '>' */ || isWhitespace(after) || after === 47 /* '/' */) {
        const gt = html.indexOf(">", nameEnd);
        return gt === -1 ? len : gt + 1;
      }
    }
    pos = nameStart;
  }

  return len;
}

/**
 * Zero-DOM single-pass streaming HTML scanner tailored for Steam Community markup.
 */
export function scanHtml(html: string, handlers: HtmlScanHandlers): void {
  const { onOpen, onClose, wantText, onText } = handlers;
  const stack: string[] = [];
  const len = html.length;
  let i = 0;

  while (i < len) {
    const nextLt = html.indexOf("<", i);
    if (nextLt === -1) {
      if (onText && (!wantText || wantText())) {
        onText(decodeHtmlEntities(html.slice(i)));
      }
      break;
    }

    if (nextLt > i && onText && (!wantText || wantText())) {
      if (onText(decodeHtmlEntities(html.slice(i, nextLt))) === false) {
        return;
      }
    }
    i = nextLt;

    const nextCode = html.charCodeAt(i + 1);

    // Comment <!-- ... --> or declaration <!...>
    if (nextCode === 33 /* '!' */) {
      if (html.charCodeAt(i + 2) === 45 /* '-' */ && html.charCodeAt(i + 3) === 45 /* '-' */) {
        const endComment = html.indexOf("-->", i + 4);
        i = endComment === -1 ? len : endComment + 3;
      } else {
        const endDecl = html.indexOf(">", i + 2);
        i = endDecl === -1 ? len : endDecl + 1;
      }
      continue;
    }

    // Processing instruction <?...>
    if (nextCode === 63 /* '?' */) {
      const endDecl = html.indexOf(">", i + 2);
      i = endDecl === -1 ? len : endDecl + 1;
      continue;
    }

    // Closing tag </tag>
    if (nextCode === 47 /* '/' */) {
      const nameStart = skipWhitespace(html, i + 2, len);
      let nameEnd = nameStart;
      while (nameEnd < len && isTagNameChar(html.charCodeAt(nameEnd))) {
        nameEnd += 1;
      }
      const gt = html.indexOf(">", nameEnd);
      i = gt === -1 ? len : gt + 1;

      if (nameEnd > nameStart) {
        for (let s = stack.length - 1; s >= 0; s -= 1) {
          const openTag = stack[s];
          if (openTag !== undefined && equalsLowerAscii(html, nameStart, nameEnd, openTag)) {
            if (onClose) {
              for (let k = stack.length - 1; k >= s; k -= 1) {
                const popped = stack[k];
                stack.length = k;
                if (popped !== undefined && onClose(popped, k + 1) === false) {
                  return;
                }
              }
            } else {
              stack.length = s;
            }
            break;
          }
        }
      }
      continue;
    }

    // Opening tag <tag ...>
    if (isTagNameChar(nextCode)) {
      let nameEnd = i + 1;
      while (nameEnd < len && isTagNameChar(html.charCodeAt(nameEnd))) {
        nameEnd += 1;
      }
      const tag = sliceLowerAscii(html, i + 1, nameEnd);
      const attrsStart = nameEnd;

      // Single pass over tag attributes to find '>' and record first class value bounds.
      let attrsEnd = len;
      let selfClosing = false;
      let classStart = -1;
      let classEnd = -1;
      let p = nameEnd;

      while (p < len) {
        p = skipWhitespace(html, p, len);
        if (p >= len) break;

        const c = html.charCodeAt(p);
        if (c === 62 /* '>' */) {
          attrsEnd = p;
          p += 1;
          break;
        }
        if (c === 47 /* '/' */ && html.charCodeAt(p + 1) === 62 /* '>' */) {
          attrsEnd = p;
          selfClosing = true;
          p += 2;
          break;
        }

        const attrNameStart = p;
        while (p < len) {
          const nc = html.charCodeAt(p);
          if (isWhitespace(nc) || nc === 61 || nc === 62 || nc === 47) break;
          p += 1;
        }
        const attrNameEnd = p;
        if (attrNameEnd === attrNameStart) {
          p += 1;
          continue;
        }

        const isClassAttr =
          classStart === -1 && equalsLowerAscii(html, attrNameStart, attrNameEnd, "class");

        p = skipWhitespace(html, p, len);
        if (p < len && html.charCodeAt(p) === 61 /* '=' */) {
          p = skipWhitespace(html, p + 1, len);
          const quote = html.charCodeAt(p);
          if (quote === 34 /* '"' */ || quote === 39 /* "'" */) {
            const valStart = p + 1;
            const closeQuote = html.indexOf(quote === 34 ? '"' : "'", valStart);
            if (closeQuote === -1) {
              if (isClassAttr) {
                classStart = valStart;
                classEnd = len;
              }
              attrsEnd = len;
              p = len;
              break;
            }
            if (isClassAttr) {
              classStart = valStart;
              classEnd = closeQuote;
            }
            p = closeQuote + 1;
          } else {
            const valStart = p;
            while (p < len) {
              const vc = html.charCodeAt(p);
              if (isWhitespace(vc) || vc === 62 /* '>' */) break;
              p += 1;
            }
            if (isClassAttr) {
              classStart = valStart;
              classEnd = p;
            }
          }
        }
      }

      i = p;
      const depth = stack.length + 1;
      const isRawText = tag === "script" || tag === "style";
      const isVoid = selfClosing || VOID_ELEMENTS.has(tag);

      if (isRawText && !selfClosing) {
        i = skipRawText(html, i, tag);
        if (onOpen?.(tag, attrsStart, attrsEnd, classStart, classEnd, depth, true) === false) {
          return;
        }
        continue;
      }

      if (onOpen?.(tag, attrsStart, attrsEnd, classStart, classEnd, depth, isVoid) === false) {
        return;
      }

      if (!isVoid) {
        stack.push(tag);
      }
      continue;
    }

    // Literal '<' not starting a tag
    if (onText && (!wantText || wantText())) {
      if (onText("<") === false) {
        return;
      }
    }
    i += 1;
  }

  // Unwind any unclosed tags at EOF
  if (onClose) {
    for (let k = stack.length - 1; k >= 0; k -= 1) {
      const popped = stack[k];
      if (popped !== undefined && onClose(popped, k + 1) === false) {
        return;
      }
    }
  }
}
