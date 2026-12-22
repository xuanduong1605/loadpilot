export type InlineNode =
  | { kind: 'text'; value: string }
  | { kind: 'code'; value: string }
  | { kind: 'strong'; children: InlineNode[] }
  | { kind: 'em'; children: InlineNode[] }
  | { kind: 'del'; children: InlineNode[] }
  | { kind: 'link'; label: InlineNode[]; href: string; external: boolean };

export type ListItem = {
  text: string;
  children: ListBlock[];
};

export type ListBlock = {
  kind: 'list';
  ordered: boolean;
  start: number;
  items: ListItem[];
};

export type TableAlignment = 'left' | 'center' | 'right' | null;

export type MarkdownBlock =
  | { kind: 'heading'; level: 1 | 2 | 3 | 4; text: string }
  | { kind: 'code'; lang: string; content: string }
  | { kind: 'blockquote'; blocks: MarkdownBlock[] }
  | { kind: 'table'; headers: string[]; alignments: TableAlignment[]; rows: string[][] }
  | { kind: 'hr' }
  | ListBlock
  | { kind: 'paragraph'; text: string };

const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;
const HR_RE = /^\s{0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/;
const FENCE_OPEN_RE = /^(\s*)(`{3,}|~{3,})\s*([^\n`]*?)\s*$/;
const BLOCKQUOTE_RE = /^\s{0,3}>\s?(.*)$/;
const UL_RE = /^(\s*)([-*+•])\s+(.*)$/;
const OL_RE = /^(\s*)(\d+)[.)]\s+(.*)$/;
const WORD_CHAR_RE = /[A-Za-z0-9]/;

function countIndent(ws: string): number {
  let width = 0;
  for (const ch of ws) width += ch === '\t' ? 2 : 1;
  return width;
}

function parseFenceOpen(line: string): { indent: number; char: string; len: number; lang: string } | null {
  const match = line.match(FENCE_OPEN_RE);
  if (!match) return null;
  const marker = match[2];
  const info = match[3].trim();
  // Opening backtick fences cannot contain backticks in the info string.
  if (marker[0] === '`' && info.includes('`')) return null;
  const lang = info ? info.split(/\s+/)[0] : '';
  return { indent: countIndent(match[1]), char: marker[0], len: marker.length, lang };
}

function isFenceClose(line: string, char: string, len: number): boolean {
  const trimmed = line.trim();
  if (trimmed.length < len) return false;
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] !== char) return false;
  }
  return true;
}

function splitTableRow(line: string): string[] {
  let raw = line.trim();
  if (raw.startsWith('|')) raw = raw.slice(1);
  if (raw.endsWith('|') && !raw.endsWith('\\|')) raw = raw.slice(0, -1);

  const cells: string[] = [];
  let current = '';
  let inCode = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\\' && i + 1 < raw.length && raw[i + 1] === '|') {
      current += '|';
      i++;
      continue;
    }
    if (ch === '`') {
      inCode = !inCode;
      current += ch;
      continue;
    }
    if (ch === '|' && !inCode) {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function parseTableAlignments(line: string): TableAlignment[] | null {
  if (!line.includes('-')) return null;
  if (!line.includes('|') && !/^\s*:?-{3,}:?\s*$/.test(line)) return null;
  const cells = splitTableRow(line);
  if (cells.length === 0) return null;
  const alignments: TableAlignment[] = [];
  for (const cell of cells) {
    if (!/^:?-{3,}:?$/.test(cell)) return null;
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    if (left && right) alignments.push('center');
    else if (right) alignments.push('right');
    else if (left) alignments.push('left');
    else alignments.push(null);
  }
  return alignments;
}

function isTableStart(lines: string[], index: number): boolean {
  if (index + 1 >= lines.length) return false;
  const header = lines[index];
  const sep = lines[index + 1];
  if (!header.includes('|')) return false;
  const alignments = parseTableAlignments(sep);
  if (!alignments) return false;
  const headers = splitTableRow(header);
  return headers.length === alignments.length && headers.some(cell => cell.length > 0);
}

function matchListMarker(line: string): { indent: number; ordered: boolean; start: number; text: string } | null {
  if (HR_RE.test(line)) return null;
  const ul = line.match(UL_RE);
  if (ul) return { indent: countIndent(ul[1]), ordered: false, start: 1, text: ul[3].trimEnd() };
  const ol = line.match(OL_RE);
  if (ol) return { indent: countIndent(ol[1]), ordered: true, start: Number.parseInt(ol[2], 10) || 1, text: ol[3].trimEnd() };
  return null;
}

function isBlockStart(lines: string[], index: number): boolean {
  const line = lines[index];
  if (parseFenceOpen(line)) return true;
  if (HEADING_RE.test(line)) return true;
  if (HR_RE.test(line)) return true;
  if (BLOCKQUOTE_RE.test(line)) return true;
  if (matchListMarker(line)) return true;
  if (isTableStart(lines, index)) return true;
  return false;
}

function parseList(lines: string[], startIndex: number, baseIndent: number, ordered: boolean): { block: ListBlock; nextIndex: number } {
  const firstMarker = matchListMarker(lines[startIndex]);
  const start = firstMarker?.ordered ? firstMarker.start : 1;
  const items: ListItem[] = [];
  let i = startIndex;

  while (i < lines.length) {
    const line = lines[i];

    // Loose list support: skip blank lines only if followed by a matching list item or nested list.
    if (!line.trim()) {
      let lookahead = i;
      while (lookahead < lines.length && !lines[lookahead].trim()) lookahead++;
      if (lookahead >= lines.length) {
        i = lookahead;
        break;
      }
      const nextMarker = matchListMarker(lines[lookahead]);
      if (nextMarker && nextMarker.indent >= baseIndent) {
        if (nextMarker.indent <= baseIndent + 1 && nextMarker.ordered === ordered) {
          i = lookahead;
          continue;
        }
        if (nextMarker.indent > baseIndent + 1 && items.length > 0) {
          i = lookahead;
          continue;
        }
      }
      break;
    }

    const marker = matchListMarker(line);
    if (marker) {
      if (marker.indent < baseIndent) break;
      if (marker.indent <= baseIndent + 1) {
        if (marker.ordered !== ordered) break;
        items.push({ text: marker.text.trim(), children: [] });
        i++;
        continue;
      }
      // Nested list under the current item
      if (items.length === 0) break;
      const nested = parseList(lines, i, marker.indent, marker.ordered);
      items[items.length - 1].children.push(nested.block);
      i = nested.nextIndex;
      continue;
    }

    // Indented continuation line inside the current list item
    const lineIndent = countIndent(line.match(/^(\s*)/)?.[1] ?? '');
    if (items.length > 0 && lineIndent > baseIndent && !isBlockStart(lines, i)) {
      const current = items[items.length - 1];
      current.text = current.text ? `${current.text}\n${line.trim()}` : line.trim();
      i++;
      continue;
    }

    break;
  }

  return { block: { kind: 'list', ordered, start, items }, nextIndex: i };
}

export function parseMarkdownBlocks(raw: string): MarkdownBlock[] {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim()) {
      i++;
      continue;
    }

    const fence = parseFenceOpen(line);
    if (fence) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !isFenceClose(lines[i], fence.char, fence.len)) {
        const rawCodeLine = lines[i];
        if (fence.indent > 0 && rawCodeLine.startsWith(' '.repeat(fence.indent))) {
          codeLines.push(rawCodeLine.slice(fence.indent));
        } else {
          codeLines.push(rawCodeLine);
        }
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ kind: 'code', lang: fence.lang, content: codeLines.join('\n') });
      continue;
    }

    const heading = line.match(HEADING_RE);
    if (heading) {
      const clamped = Math.min(4, heading[1].length) as 1 | 2 | 3 | 4;
      blocks.push({ kind: 'heading', level: clamped, text: heading[2].trim() });
      i++;
      continue;
    }

    if (HR_RE.test(line)) {
      blocks.push({ kind: 'hr' });
      i++;
      continue;
    }

    if (BLOCKQUOTE_RE.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length) {
        const qm = lines[i].match(BLOCKQUOTE_RE);
        if (qm) {
          quoteLines.push(qm[1]);
          i++;
          continue;
        }
        break;
      }
      blocks.push({ kind: 'blockquote', blocks: parseMarkdownBlocks(quoteLines.join('\n')) });
      continue;
    }

    if (isTableStart(lines, i)) {
      const headers = splitTableRow(lines[i]);
      const alignments = parseTableAlignments(lines[i + 1])!;
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|') && !parseFenceOpen(lines[i]) && !HEADING_RE.test(lines[i]) && !HR_RE.test(lines[i]) && !BLOCKQUOTE_RE.test(lines[i])) {
        const parsed = splitTableRow(lines[i]);
        const normalized = headers.map((_, col) => parsed[col] ?? '');
        rows.push(normalized);
        i++;
      }
      blocks.push({ kind: 'table', headers, alignments, rows });
      continue;
    }

    const listMarker = matchListMarker(line);
    if (listMarker) {
      const parsed = parseList(lines, i, listMarker.indent, listMarker.ordered);
      blocks.push(parsed.block);
      i = parsed.nextIndex;
      continue;
    }

    const paraLines: string[] = [line];
    i++;
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines, i)) {
      paraLines.push(lines[i]);
      i++;
    }
    blocks.push({ kind: 'paragraph', text: paraLines.join('\n') });
  }

  return blocks;
}

export function sanitizeMarkdownHref(raw: string): { href: string; external: boolean } | null {
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f\s]/.test(trimmed)) return null;
  if (trimmed.startsWith('#')) return { href: trimmed, external: false };
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return { href: trimmed, external: false };
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return { href: parsed.toString(), external: true };
    }
  } catch {
    return null;
  }
  return null;
}

function findClosingDelimiter(text: string, start: number, delimiter: string, requireWordBoundary: boolean): number {
  let cursor = start;
  while (cursor <= text.length - delimiter.length) {
    if (text[cursor] === '\\') {
      cursor += 2;
      continue;
    }
    if (text[cursor] === '`') {
      // Skip inline code spans so delimiters inside `code` don't close outer emphasis prematurely.
      let ticks = 1;
      while (cursor + ticks < text.length && text[cursor + ticks] === '`') ticks++;
      const closeTick = text.indexOf('`'.repeat(ticks), cursor + ticks);
      if (closeTick !== -1) {
        cursor = closeTick + ticks;
        continue;
      }
    }
    if (text.startsWith(delimiter, cursor)) {
      const prev = cursor > 0 ? text[cursor - 1] : '';
      const next = cursor + delimiter.length < text.length ? text[cursor + delimiter.length] : '';
      const notLeadingSpace = !/\s/.test(prev);
      const boundaryOk = !requireWordBoundary || !next || !WORD_CHAR_RE.test(next);
      // For single `*` or `_`, avoid matching inside `**` or `__`
      const notDoubled = delimiter.length > 1 || (next !== delimiter && prev !== delimiter);
      if (cursor > start && notLeadingSpace && boundaryOk && notDoubled) {
        return cursor;
      }
    }
    cursor++;
  }
  return -1;
}

function parseLinkAt(text: string, start: number): { labelText: string; hrefRaw: string; endIndex: number } | null {
  let depth = 0;
  let i = start;
  let closeBracket = -1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '`') {
      const nextTick = text.indexOf('`', i + 1);
      if (nextTick !== -1) {
        i = nextTick + 1;
        continue;
      }
    }
    if (ch === '[') depth++;
    else if (ch === ']') {
      depth--;
      if (depth === 0) {
        closeBracket = i;
        break;
      }
    }
    i++;
  }
  if (closeBracket === -1 || text[closeBracket + 1] !== '(') return null;

  let parenDepth = 0;
  let j = closeBracket + 1;
  let closeParen = -1;
  while (j < text.length) {
    const ch = text[j];
    if (ch === '\\') {
      j += 2;
      continue;
    }
    if (ch === '(') parenDepth++;
    else if (ch === ')') {
      parenDepth--;
      if (parenDepth === 0) {
        closeParen = j;
        break;
      }
    } else if (ch === '\n') {
      return null;
    }
    j++;
  }
  if (closeParen === -1) return null;
  const labelText = text.slice(start + 1, closeBracket);
  const hrefRaw = text.slice(closeBracket + 2, closeParen).trim();
  if (!labelText.trim() || !hrefRaw) return null;
  return { labelText, hrefRaw, endIndex: closeParen + 1 };
}

function pushText(nodes: InlineNode[], value: string) {
  if (!value) return;
  const last = nodes[nodes.length - 1];
  if (last && last.kind === 'text') {
    last.value += value;
  } else {
    nodes.push({ kind: 'text', value });
  }
}

export function parseInlineMarkdown(text: string, depth = 0): InlineNode[] {
  if (depth > 6) return [{ kind: 'text', value: text }];
  const nodes: InlineNode[] = [];
  let i = 0;

  while (i < text.length) {
    const ch = text[i];

    // Escaped markdown punctuation
    if (ch === '\\' && i + 1 < text.length && /[\\`*_{}[\]()#+\-.!|~]/.test(text[i + 1])) {
      pushText(nodes, text[i + 1]);
      i += 2;
      continue;
    }

    // Inline code span (`code` or ``code``)
    if (ch === '`') {
      let ticks = 1;
      while (i + ticks < text.length && text[i + ticks] === '`') ticks++;
      const marker = '`'.repeat(ticks);
      const close = text.indexOf(marker, i + ticks);
      if (close !== -1) {
        let content = text.slice(i + ticks, close);
        if (ticks > 1 && content.startsWith(' ') && content.endsWith(' ') && content.trim().length > 0) {
          content = content.slice(1, -1);
        }
        nodes.push({ kind: 'code', value: content });
        i = close + ticks;
        continue;
      }
      pushText(nodes, marker);
      i += ticks;
      continue;
    }

    // Markdown link [label](url)
    if (ch === '[') {
      const link = parseLinkAt(text, i);
      if (link) {
        const safe = sanitizeMarkdownHref(link.hrefRaw);
        if (safe) {
          nodes.push({
            kind: 'link',
            label: parseInlineMarkdown(link.labelText, depth + 1),
            href: safe.href,
            external: safe.external,
          });
        } else {
          // Unsafe protocol (e.g. javascript:, data:) renders safely as inert text
          pushText(nodes, link.labelText);
        }
        i = link.endIndex;
        continue;
      }
    }

    // Strikethrough ~~text~~
    if (ch === '~' && text[i + 1] === '~' && text[i + 2] && !/\s/.test(text[i + 2])) {
      const close = findClosingDelimiter(text, i + 2, '~~', false);
      if (close !== -1) {
        nodes.push({ kind: 'del', children: parseInlineMarkdown(text.slice(i + 2, close), depth + 1) });
        i = close + 2;
        continue;
      }
    }

    // Bold **text** or __text__
    if ((ch === '*' && text[i + 1] === '*') || (ch === '_' && text[i + 1] === '_')) {
      const delimiter = ch + ch;
      const prev = i > 0 ? text[i - 1] : '';
      const next = text[i + 2] ?? '';
      const boundaryOk = ch === '*' || !prev || !WORD_CHAR_RE.test(prev);
      if (boundaryOk && next && !/\s/.test(next)) {
        const close = findClosingDelimiter(text, i + 2, delimiter, ch === '_');
        if (close !== -1) {
          nodes.push({ kind: 'strong', children: parseInlineMarkdown(text.slice(i + 2, close), depth + 1) });
          i = close + 2;
          continue;
        }
      }
    }

    // Italic *text* or _text_
    if ((ch === '*' && text[i + 1] !== '*') || (ch === '_' && text[i + 1] !== '_')) {
      const prev = i > 0 ? text[i - 1] : '';
      const next = text[i + 1] ?? '';
      const boundaryOk = ch === '*' || !prev || !WORD_CHAR_RE.test(prev);
      if (boundaryOk && next && !/\s/.test(next)) {
        const close = findClosingDelimiter(text, i + 1, ch, ch === '_');
        if (close !== -1) {
          nodes.push({ kind: 'em', children: parseInlineMarkdown(text.slice(i + 1, close), depth + 1) });
          i = close + 1;
          continue;
        }
      }
    }

    pushText(nodes, ch);
    i++;
  }

  return nodes;
}
