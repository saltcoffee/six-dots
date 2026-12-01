import { BlockError, siblingBlocks } from './block';
import type { Block, Format, Plan, Reason, Snapshot } from './block';

export function isCalloutText(text: string): boolean {
  return /^\s*>\s*\[![^\]]+\]/.test(text);
}

export function splitSimpleCallout(text: string): { body: string; headerLength: number } | null {
  if (text.includes('\r')) return null;
  const nl = text.indexOf('\n');
  if (nl < 0) return null;
  const firstLine = text.slice(0, nl);
  // Only allow standard callout headers without custom title or +/- fold marker.
  if (!/^ {0,3}>[ \t]*\[![A-Za-z0-9_-]+\][ \t]*$/.test(firstLine)) return null;
  const body = text.slice(nl + 1);
  const lines = body.split('\n');
  if (!body.trim() || !lines.every(quotePrefixLength) || !lines[0]!.slice(quotePrefixLength(lines[0]!)).trim()) return null;
  return { body, headerLength: nl + 1 };
}

function supportedConversion(block: Block, format: Format): boolean {
  if (block.kind === 'paragraph' || block.kind === 'heading') return true;
  if (block.kind === 'quote') return format === 'paragraph' || format.startsWith('callout:');
  if (block.kind === 'callout') return format === 'paragraph' || format === 'quote' || format.startsWith('callout:');
  if (block.kind === 'list-item') {
    if (block.marker?.number !== null) return false;
    if (format === 'bullet' || format === 'task') return !!block.marker?.textRange;
    return format === 'paragraph';
  }
  return false;
}

function listItemParagraphReason(block: Block, snapshot?: Snapshot): Reason | null {
  const marker = block.marker;
  if (!marker || marker.number !== null) return 'unsupported';
  if (marker.task && ![' ', 'x', 'X'].includes(marker.task)) return 'customTask';
  if ((block.parentFrom ?? null) !== null) return 'nestedListItem';
  if (marker.contentShape === 'children') return 'listItemChildren';
  if (marker.contentShape !== 'single-text' || !marker.textRange) return 'listItemEmpty';
  if (marker.indent.includes('\t') || marker.spacing.includes('\t')) return 'listItemIndent';
  const lines = block.text.split('\n');
  const prefixLen = marker.indent.length + marker.marker.length + marker.spacing.length;
  let first = (lines[0] ?? '').slice(prefixLen);
  if (marker.task !== null) first = first.replace(/^\[[ xX]\][ \t]*/, '');
  if (!first.trim()) return 'listItemEmpty';
  const rest: string[] = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (!line.trim()) { rest.push(''); continue; }
    if (/^\s*\t/.test(line) || !line.startsWith(' '.repeat(marker.contentColumn))) return 'listItemIndent';
    rest.push(line.slice(marker.contentColumn));
  }
  if (![first, ...rest].join('\n').trim()) return 'listItemEmpty';
  if (!snapshot) return 'unsafe';
  const parentList = snapshot.roots.find(root => root.kind === 'list' && root.from <= block.from && block.to <= root.to);
  if (!parentList) return 'unsafe';
  if (parentList.ownId) return 'hasIds';
  return null;
}

export function conversionReason(block: Block, format: Format, snapshot?: Snapshot): Reason | null {
  if (!supportedConversion(block, format)) return 'unsupported';
  if (block.hasIds || block.ambiguousIds) return 'hasIds';
  if (block.kind === 'quote' && format === 'paragraph') {
    return block.flatQuote && !block.text.includes('\r') && block.text.split('\n').every(quotePrefixLength) ? null : 'simpleQuoteOnly';
  }
  if (block.kind === 'callout' && (format === 'quote' || format === 'paragraph')) {
    const split = splitSimpleCallout(block.text);
    if (!split) return 'calloutHeader';
    return isCalloutText(split.body) ? 'calloutBodyHeader' : null;
  }
  if (block.kind === 'list-item') {
    if (format === 'paragraph') return listItemParagraphReason(block, snapshot);
    if (block.marker?.task && ![' ', 'x', 'X'].includes(block.marker.task)) return 'customTask';
    return null;
  }
  return format.startsWith('h') && block.text.includes('\n') ? 'singleLine' : null;
}

function inlineCodeSpans(text: string): readonly { from: number; to: number }[] {
  const spans: { from: number; to: number }[] = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] === '\\' && i + 1 < text.length) { i += 2; continue; }
    if (text[i] !== '`') { i++; continue; }
    let run = 0;
    while (i + run < text.length && text[i + run] === '`') run++;
    let scan = i + run, closed = -1;
    while (scan < text.length) {
      if (text[scan] !== '`') { scan++; continue; }
      let closeRun = 0;
      while (scan + closeRun < text.length && text[scan + closeRun] === '`') closeRun++;
      if (closeRun === run) { closed = scan + closeRun; break; }
      scan += closeRun;
    }
    if (closed >= 0) { spans.push({ from: i, to: closed }); i = closed; }
    else i += run;
  }
  return spans;
}

function isTableDelimiterRow(line: string): boolean {
  return line.includes('|')
    && (/^ {0,3}\|[ \t]*:?-+:?[ \t]*\|[ \t]*$/.test(line)
      || /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)+\|?[ \t]*$/.test(line));
}

function escapeTableDelimiter(lines: string[], quoteEscapes?: number[]): string {
  const codeSpans = inlineCodeSpans(lines.join('\n'));
  const inCode = (pos: number) => codeSpans.some(span => span.from <= pos && pos < span.to);
  let srcOffset = 0, outOffset = 0;
  return lines.map((line, i) => {
    const rawLength = line.length;
    // A literal delimiter row outside inline code can become a GFM table once prefixes disappear.
    if (i > 0 && lines[i - 1]!.includes('|') && isTableDelimiterRow(line)) {
      const pipe = line.indexOf('|');
      if (!inCode(srcOffset + pipe)) {
        quoteEscapes?.push(outOffset + pipe);
        line = line.slice(0, pipe) + '\\' + line.slice(pipe);
      }
    }
    srcOffset += rawLength + 1;
    outOffset += line.length + 1;
    return line;
  }).join('\n');
}

function unwrapQuoteLines(quoteText: string, quoteEscapes: number[]): string {
  const lines = quoteText.split('\n').map(line => line.slice(quotePrefixLength(line)));
  return escapeTableDelimiter(lines, quoteEscapes);
}

export function convert(block: Block, format: Format, snapshot?: Snapshot, caret?: number): Plan | null {
  const reason = conversionReason(block, format, snapshot);
  if (reason) throw new BlockError(reason);
  let replacement: string;
  const quoteEscapes: number[] = [];
  if (block.kind === 'list-item' && block.marker && format === 'paragraph') {
    const { indent, marker, spacing, contentColumn, task } = block.marker;
    const lines = block.text.split('\n');
    const prefixLen = indent.length + marker.length + spacing.length;
    let first = (lines[0] ?? '').slice(prefixLen);
    if (task !== null) first = first.replace(/^\[[ xX]\][ \t]*/, '');
    first = escapeBlockStart(first);
    const rest = lines.slice(1).map(line => line.trim() ? line.slice(contentColumn) : '');
    replacement = escapeTableDelimiter([first, ...rest]);
  } else if (block.kind === 'list-item' && block.marker) {
    const { indent, marker, spacing, task } = block.marker;
    if (format === 'task' && task !== null || format === 'bullet' && task === null) return null;
    const prefix = indent + marker + spacing;
    const body = block.text.slice(prefix.length);
    replacement = prefix + (format === 'task' ? '[ ] ' + body : body.replace(/^\[[ xX]\][ \t]*/, ''));
  } else if (block.kind === 'callout') {
    if (format === 'quote') replacement = splitSimpleCallout(block.text)!.body;
    else if (format === 'paragraph') replacement = unwrapQuoteLines(splitSimpleCallout(block.text)!.body, quoteEscapes);
    else replacement = block.text.replace(/^(\s*>\s*\[!)[^\]]+(\])/, `$1${format.slice(8)}$2`);
  } else if (block.kind === 'quote' && format === 'paragraph') {
    replacement = unwrapQuoteLines(block.text, quoteEscapes);
  } else if (block.kind === 'quote') {
    replacement = `> [!${format.slice(8)}]\n${block.text}`;
  } else {
    let body = block.text;
    if (block.kind === 'heading') body = body.replace(/^ {0,3}#{1,6}(?:[ \t]+|$)/, '').replace(/^(?:#+[ \t]*)$|[ \t]+#+[ \t]*$/, '');
    if (format === 'paragraph') replacement = block.kind === 'paragraph' ? body : escapeBlockStart(body);
    else if (format.startsWith('h')) replacement = '#'.repeat(Number(format.slice(1))) + ' ' + body;
    else if (format === 'bullet' || format === 'task') {
      const lines = body.split('\n');
      replacement = (format === 'task' ? '- [ ] ' : '- ') + lines[0] + lines.slice(1).map(line => '\n  ' + line).join('');
    } else if (format === 'quote') replacement = body.split('\n').map(line => '> ' + line).join('\n');
    else replacement = `> [!${format.slice(8)}]\n` + body.split('\n').map(line => '> ' + line).join('\n');
  }
  if (replacement === block.text) return null;
  let before = '', after = '';
  if (snapshot && block.group === 'root' && !format.startsWith('h')) {
    const index = snapshot.roots.indexOf(block);
    if (index >= 0) {
      const previous = snapshot.roots[index - 1], next = snapshot.roots[index + 1];
      if (previous && (snapshot.text.slice(previous.to, block.from).match(/\n/g)?.length ?? 0) < 2) before = '\n';
      if (next && (snapshot.text.slice(block.to, next.from).match(/\n/g)?.length ?? 0) < 2) after = '\n';
    }
  } else if (snapshot && block.kind === 'list-item' && format === 'paragraph') {
    const parentList = snapshot.roots.find(root => root.kind === 'list' && root.from <= block.from && block.to <= root.to);
    const listIndex = parentList ? snapshot.roots.indexOf(parentList) : -1;
    const siblings = siblingBlocks(snapshot, block), itemIndex = siblings.indexOf(block);
    const prevSpan = itemIndex > 0 ? siblings[itemIndex - 1] : listIndex > 0 ? snapshot.roots[listIndex - 1] : undefined;
    const nextSpan = itemIndex >= 0 && itemIndex + 1 < siblings.length ? siblings[itemIndex + 1]
      : listIndex >= 0 ? snapshot.roots[listIndex + 1] : undefined;
    const pad = (gap: string) => {
      const count = gap.match(/\n/g)?.length ?? 0;
      return count < 2 ? '\n'.repeat(2 - count) : '';
    };
    if (prevSpan) before = pad(snapshot.text.slice(prevSpan.to, block.from));
    if (nextSpan) after = pad(snapshot.text.slice(block.to, nextSpan.from));
  }
  const cursor = caret !== undefined && block.from <= caret && caret <= block.contentTo
    ? mappedCaret(block, format, replacement, caret - block.from) : replacement.length;
  return { edits: [{ from: block.from, to: block.to, insert: before + replacement + after }], cursor: block.from + before.length + cursor,
    ...(quoteEscapes.length ? { quoteEscapes: quoteEscapes.map(offset => offset + before.length) } : {}) };
}

function mappedCaret(block: Block, format: Format, next: string, position: number): number {
  const oldLines = block.text.split('\n'), nextLines = next.split('\n');
  const preceding = block.text.slice(0, position).split('\n');
  const row = preceding.length - 1, column = preceding.at(-1)?.length ?? 0;
  const unwrappingCallout = block.kind === 'callout' && (format === 'quote' || format === 'paragraph');
  if (unwrappingCallout && row === 0) return 0;
  const shift = format.startsWith('callout:') && block.kind !== 'callout' ? 1 : unwrappingCallout ? -1 : 0;
  const nextRow = Math.min(Math.max(0, row + shift), nextLines.length - 1);
  const oldLine = oldLines[row] ?? '', nextLine = nextLines[nextRow] ?? '';
  let mapped = column;
  if ((block.kind === 'quote' || block.kind === 'callout') && format === 'paragraph') {
    const prefix = quotePrefixLength(oldLine);
    mapped -= prefix;
    const escape = nextLine.indexOf('\\|');
    if (nextLine.length === oldLine.length - prefix + 1 && escape >= 0 && mapped >= escape) mapped++;
    if (/[\uDC00-\uDFFF]/.test(nextLine[mapped] ?? '') && /[\uD800-\uDBFF]/.test(nextLine[mapped - 1] ?? '')) mapped--;
  } else if (block.kind === 'callout' && format !== 'quote') {
    let suffix = 0;
    while (suffix < oldLine.length && suffix < nextLine.length && oldLine.at(-suffix - 1) === nextLine.at(-suffix - 1)) suffix++;
    if (column >= oldLine.length - suffix) mapped += nextLine.length - oldLine.length;
  } else if (block.kind !== 'quote' && block.kind !== 'callout') {
    let oldPrefix = 0, nextPrefix = 0;
    if (row === 0 && block.kind === 'heading') oldPrefix = /^ {0,3}#{1,6}(?:[ \t]+|$)/.exec(oldLine)?.[0].length ?? 0;
    if (block.marker) {
      if (row === 0) {
        const markLen = block.marker.indent.length + block.marker.marker.length + block.marker.spacing.length;
        oldPrefix = markLen + (block.marker.task === null ? 0 : /^\[[ xX]\][ \t]*/.exec(oldLine.slice(markLen))?.[0].length ?? 0);
      } else if (format === 'paragraph') {
        oldPrefix = block.marker.contentColumn;
      }
    }
    if (format.startsWith('h')) nextPrefix = Number(format.slice(1)) + 1;
    else if (format === 'task' || format === 'bullet') nextPrefix = row === 0 ? (block.marker?.indent.length ?? 0) + (block.marker?.marker.length ?? 1) + (block.marker?.spacing.length ?? 1) + (format === 'task' ? 4 : 0) : block.kind === 'paragraph' ? 2 : 0;
    else if (format === 'quote' || format.startsWith('callout:')) nextPrefix = 2;
    else if (format === 'paragraph' && block.kind === 'heading' && nextLine.startsWith('\\')) nextPrefix = 1;
    else if (format === 'paragraph' && block.kind === 'list-item' && row === 0) {
      const rawBody = oldLine.slice(oldPrefix);
      if (nextLine !== rawBody) {
        let diff = 0;
        while (diff < rawBody.length && rawBody[diff] === nextLine[diff]) diff++;
        if (Math.max(0, column - oldPrefix) >= diff) nextPrefix = 1;
      }
    } else if (format === 'paragraph' && block.kind === 'list-item' && row > 0) {
      const rawBody = oldLine.trim() ? oldLine.slice(oldPrefix) : '';
      const escape = nextLine.indexOf('\\|');
      if (nextLine.length === rawBody.length + 1 && escape >= 0 && Math.max(0, column - oldPrefix) >= escape) nextPrefix = 1;
    }
    mapped = Math.max(0, column - oldPrefix) + nextPrefix;
  }
  const start = nextLines.slice(0, nextRow).reduce((length, line) => length + line.length + 1, 0);
  return start + Math.min(nextLine.length, Math.max(0, mapped));
}

export function quotePrefixLength(line: string): number {
  return /^ {0,3}>(?! *\t) ?/.exec(line)?.[0].length ?? 0;
}

function escapeBlockStart(text: string): string {
  return text
    .replace(/^( {0,3})(?:(#{1,6})(?=\s|$)|([>+*-])(?=\s|$)|(\d{1,9})([.)])(?=\s|$))/, (_all, indent: string, hashes: string, mark: string, digits: string, delimiter: string) => {
      if (digits) return `${indent}${digits}\\${delimiter}`;
      return `${indent}\\${hashes || mark}`;
    })
    .replace(/^( {0,3})(`{3,}(?=[^`]*$)|~{3,}|(?:[-*_][ \t]*){3,}$)/, '$1\\$2')
    .replace(/^( {0,3}\[[^\]]+\]):/, '$1\\:');
}
