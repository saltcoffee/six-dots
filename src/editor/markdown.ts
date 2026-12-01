import { parser, GFM } from '@lezer/markdown';
import type { SyntaxNode, Tree } from '@lezer/common';
import type { Block, BlockId, BlockKind, ListMarker, Snapshot, Span } from '../domain/block';
import { convert, isCalloutText, quotePrefixLength } from '../domain/convert';
import type { Heading } from '../domain/section';
import { headingFact } from './heading-facts';

export const markdownParser = parser.configure(GFM);

function lineStart(text: string, at: number): number { return text.lastIndexOf('\n', at - 1) + 1; }
function lineEnd(text: string, at: number): number { const end = text.indexOf('\n', at); return end < 0 ? text.length : end; }
function contentEnd(text: string, span: Span): number {
  let end = span.to;
  while (end > span.from && /[\n\r]/.test(text[end - 1] ?? '')) end--;
  return end;
}
function children(node: SyntaxNode): SyntaxNode[] {
  const result: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) result.push(child);
  return result;
}

function quoteParagraphs(node: SyntaxNode): SyntaxNode[] | undefined {
  const paragraphs = children(node).filter(child => child.name !== 'QuoteMark');
  return paragraphs.length && paragraphs.every(child => child.name === 'Paragraph') ? paragraphs : undefined;
}

function withoutMarkers(source: string, markers: readonly Span[]) {
  let removed = 0, start = 0;
  const pieces: string[] = [];
  const prefixes = markers.map(({ from, to }) => {
    pieces.push(source.slice(start, from));
    start = to;
    removed += to - from;
    return { end: to, removed };
  });
  pieces.push(source.slice(start));
  const offset = (at: number) => {
    let low = 0, high = prefixes.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (prefixes[mid]!.end <= at) low = mid + 1;
      else high = mid;
    }
    return at - (prefixes[low - 1]?.removed ?? 0);
  };
  return { text: pieces.join(''), offset };
}

function hasInlineHighlight(text: string): boolean {
  let previous = text.indexOf('==');
  while (previous >= 0) {
    const next = text.indexOf('==', previous + 1);
    if (next < 0) return false;
    if (next > previous + 2 && !/\s/.test(text[previous + 2]!) && !/\s/.test(text[next - 1]!)) return true;
    previous = next;
  }
  return false;
}

function inspectParagraphs(nodes: SyntaxNode[], text: string, signatures?: string[], quoted = false, escapes: ReadonlySet<number> = new Set()): boolean {
  if (!nodes.length || nodes.some(node => node.name !== 'Paragraph')) return false;
  for (const paragraph of nodes) {
    const tokens: { name: string; from: number; to: number }[] = [], markers: Span[] = [];
    const outsideCode: string[] = [];
    let scanFrom = paragraph.from, safe = true;
    paragraph.cursor().iterate(node => {
      if (node.name === 'QuoteMark') return false;
      if (['InlineHTML', 'HTMLTag', 'Comment', 'ProcessingInstruction'].includes(node.name)) safe = false;
      if (node.name === 'Escape' && escapes.has(node.from) && text.slice(node.from, node.to) === '\\|') {
        markers.push({ from: node.from - paragraph.from, to: node.from - paragraph.from + 1 });
        return false;
      }
      if (signatures && node.name !== 'Paragraph') tokens.push({ name: node.name, from: node.from - paragraph.from, to: node.to - paragraph.from });
      if (node.name === 'InlineCode') {
        outsideCode.push(text.slice(scanFrom, node.from), 'x');
        scanFrom = node.to;
        return false;
      }
    });
    outsideCode.push(text.slice(scanFrom, paragraph.to));
    // These are conservative exclusions, not a parser for Obsidian extensions.
    const visible = outsideCode.join('');
    if (!safe || /%%|\[\[|\[\^|\\\(|\$\$|\$(?!\s)[^$]+(?<!\s)\$/.test(visible) || hasInlineHighlight(visible)) return false;
    if (signatures) {
      const source = text.slice(paragraph.from, paragraph.to);
      if (quoted) {
        let start = 0;
        for (const line of source.split('\n')) {
          const length = start ? quotePrefixLength(line) : 0;
          if (length) markers.push({ from: start, to: start + length });
          start += line.length + 1;
        }
      }
      const normalized = withoutMarkers(source, markers);
      signatures.push(JSON.stringify([normalized.text, tokens.map(token => [token.name, normalized.offset(token.from), normalized.offset(token.to)])]));
    }
  }
  return true;
}

function quoteBodyNodes(text: string): SyntaxNode[] {
  const root = markdownParser.parse(text).topNode.firstChild;
  return root?.name === 'Blockquote' && !root.nextSibling ? quoteParagraphs(root) ?? [] : [];
}

export function safePlainQuote(text: string): boolean {
  return inspectParagraphs(quoteBodyNodes(text), text);
}

export function quoteSignatures(text: string): readonly string[] | undefined {
  const signatures: string[] = [];
  return inspectParagraphs(quoteBodyNodes(text), text, signatures, true) ? signatures : undefined;
}

export function plainParagraphs(text: string, escapes?: readonly number[]): readonly string[] | undefined {
  const signatures: string[] = [];
  return inspectParagraphs(children(markdownParser.parse(text).topNode), text, signatures, false, new Set(escapes)) ? signatures : undefined;
}

export function hasFrontmatterOpening(text: string, from = 0): boolean {
  const opening = /(?:\uFEFF)?---[ \t]*\r?\n/y;
  opening.lastIndex = from;
  return opening.test(text);
}

export function frontmatterEnd(text: string): number {
  if (!hasFrontmatterOpening(text)) return 0;
  const end = /\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/g;
  end.lastIndex = text.indexOf('\n');
  const match = end.exec(text);
  return match ? match.index + match[0].length : text.length;
}

export function parseSnapshot(text: string, tree?: Tree): Snapshot {
  const steps = snapshotSteps(text, tree);
  let next = steps.next();
  while (!next.done) next = steps.next();
  return next.value;
}

export function* snapshotSteps(text: string, tree?: Tree): Generator<void, Snapshot> {
  const fmEnd = frontmatterEnd(text);
  const masked = fmEnd ? text.slice(0, fmEnd).replace(/[^\n\r]/g, ' ') + text.slice(fmEnd) : text;
  const syntax = tree ?? markdownParser.parse(masked);
  const blocks: Block[] = [], roots: Block[] = [];
  const ids: BlockId[] = [];
  const definitions: Span[] = [];
  const headingSpans: Span[] = [];
  const headings: Heading[] = [];
  const tableRanges: Span[] = [];
  const nodeIds = new Map<number, BlockId>();
  const idListOwners = new Map<BlockId, number>();
  const rootNodes = children(syntax.topNode);
  const protectedRanges: Span[] = [], opaqueRanges: Span[] = [];
  const codeAt = (at: number) => {
    for (let node: SyntaxNode | null = syntax.resolveInner(at, 1); node; node = node.parent) {
      if (['FencedCode', 'CodeBlock', 'InlineCode', 'HTMLBlock'].includes(node.name)) return true;
    }
    return false;
  };
  let delimiter: string | null = null, opening = 0, openingLine = 0, offset = 0;
  for (const line of text.split('\n')) {
    yield;
    const end = offset + line.length;
    if (offset < fmEnd) { offset = end + 1; continue; }
    let position = 0;
    if (delimiter) {
      const close = line.indexOf(delimiter);
      if (close < 0) { offset = end + 1; continue; }
      protectedRanges.push({ from: openingLine, to: end });
      opaqueRanges.push({ from: opening, to: offset + close + delimiter.length });
      position = close + delimiter.length; delimiter = null;
    }
    while (position < line.length) {
      const math = position === 0 && /^\s*\$\$/.test(line);
      const token = math ? '$$' : '%%', from = line.indexOf(token, position);
      if (from < 0) break;
      if (codeAt(offset + from)) { position = from + token.length; continue; }
      const close = line.indexOf(token, from + token.length);
      if (close < 0) { opening = offset + from; openingLine = offset; delimiter = token; break; }
      protectedRanges.push({ from: offset, to: end });
      opaqueRanges.push({ from: offset + from, to: offset + close + token.length });
      position = close + token.length;
    }
    offset = end + 1;
  }
  if (delimiter) { protectedRanges.push({ from: openingLine, to: text.length }); opaqueRanges.push({ from: opening, to: text.length }); }
  // The standard parser does not know Obsidian math/comments. Protect each enclosing root whole.
  const protectedRoots: Span[] = [];
  for (const span of protectedRanges) {
    yield;
    const overlap = rootNodes.filter(node => node.from < span.to && node.to > span.from);
    const expanded = { from: Math.min(span.from, overlap[0]?.from ?? span.from), to: Math.max(span.to, overlap.at(-1)?.to ?? span.to) };
    const previous = protectedRoots.at(-1);
    if (previous && previous.to >= expanded.from) protectedRoots[protectedRoots.length - 1] = { from: previous.from, to: Math.max(previous.to, expanded.to) };
    else protectedRoots.push(expanded);
  }
  const excluded = (from: number, to: number) => protectedRoots.some(span => span.from < to && span.to > from);
  function inspect(node: SyntaxNode): boolean {
    if (['FencedCode', 'CodeBlock', 'InlineCode', 'HTMLBlock'].includes(node.name)) return false;
    // Protect table source positions at every depth without disabling the enclosing block.
    if (node.name === 'Table') {
      if (!excluded(node.from, node.to)) tableRanges.push({ from: lineStart(text, node.from), to: contentEnd(text, node) });
      return false;
    }
    if (/^(ATX|Setext)Heading/.test(node.name)) {
      const mark = node.getChild('HeaderMark')?.from ?? node.from;
      if (!opaqueRanges.some(span => span.from <= node.from && node.from < span.to || span.from <= mark && mark < span.to)) {
        headingSpans.push({ from: node.from, to: node.to });
        headings.push(headingFact(text, node));
      }
    }
    // Protected edit roots can contain a real heading before an inline comment.
    // Keep its refusal facts while still excluding headings inside opaque content.
    if (node.name !== 'Document' && excluded(node.from, node.to)) return true;
    if (node.name === 'LinkReference' || /^\[\^[^\]]+\]:/.test(text.slice(node.from, lineEnd(text, node.from)))) definitions.push({ from: node.from, to: node.to });
    if (!['Paragraph', 'Task'].includes(node.name) && !/^ATXHeading[1-6]$/.test(node.name)) return true;
    const match = /(?:^|[ \t])\^([A-Za-z0-9-]+)[ \t]*$/.exec(text.slice(node.from, contentEnd(text, node)));
    if (!match) return true;
    const from = node.from + match.index + match[0].indexOf('^');
    for (let n: SyntaxNode | null = syntax.resolveInner(from, 1); n && n.from >= node.from; n = n.parent) {
      if (n.name === 'InlineCode') return true;
    }
    const id = { value: match[1] ?? '', from, to: from + (match[1]?.length ?? 0) + 1 };
    ids.push(id);
    nodeIds.set(node.from, id);
    for (let parent = node.parent; parent; parent = parent.parent) {
      if (parent.name === 'ListItem') { idListOwners.set(id, parent.from); break; }
    }
    return true;
  }
  const cursor = syntax.cursor();
  walk: for (;;) {
    const descend = inspect(cursor.node);
    yield;
    if (descend && cursor.firstChild()) continue;
    while (!cursor.nextSibling()) if (!cursor.parent()) break walk;
  }
  const counts = new Map<string, number>();
  ids.forEach(id => counts.set(id.value, (counts.get(id.value) ?? 0) + 1));
  const duplicates = new Set([...counts].filter(([, count]) => count > 1).map(([value]) => value));

  function make(node: SyntaxNode, group: string, kind: BlockKind, marker: ListMarker | null = null,
    extra: { owned?: readonly Span[]; parentFrom?: number | null } = {}): Block {
    const from = lineStart(text, node.from), to = contentEnd(text, node);
    const source = text.slice(from, to);
    const nestedIds = ids.filter(id => from <= id.from && id.to <= to);
    let ownId = kind === 'paragraph' ? nodeIds.get(node.from) ?? null : null;
    if (kind === 'list-item' && marker?.textRange) ownId = nodeIds.get(marker.textRange.from) ?? null;
    if (kind === 'quote' || kind === 'callout') {
      const last = children(node).at(-1);
      const id = last && ['Paragraph', 'Task'].includes(last.name) ? nodeIds.get(last.from) : undefined;
      if (id && nestedIds.length === 1) ownId = id;
    }
    const unclearListId = kind === 'list-item' && nestedIds.some(id => idListOwners.get(id) === node.from && id !== ownId);
    const unclearQuoteId = (kind === 'quote' || kind === 'callout') && nestedIds.length > 0 && !ownId;
    const block: Block = {
      from, to, contentTo: to, kind, group, marker, text: source, ownId,
      hasIds: nestedIds.length > 0,
      ambiguousIds: unclearListId || unclearQuoteId || nestedIds.some(id => duplicates.has(id.value)),
      hasHeadings: headingSpans.some(heading => from <= heading.from && heading.to <= to),
      hasChildren: children(node).some(child => ['BulletList', 'OrderedList', 'Blockquote', 'FencedCode', 'CodeBlock'].includes(child.name)) || children(node).filter(child => ['Paragraph', 'Task'].includes(child.name)).length > 1,
      owned: extra.owned ?? [{ from, to }],
      parentFrom: extra.parentFrom ?? null,
      ...(kind === 'quote' && quoteParagraphs(node) ? { flatQuote: true as const } : {}),
    };
    blocks.push(block);
    return block;
  }

  function* list(node: SyntaxNode, parentFrom: number | null = null): Generator<void> {
    for (const item of children(node).filter(child => child.name === 'ListItem')) {
      yield;
      const firstLine = text.slice(lineStart(text, item.from), lineEnd(text, item.from));
      const match = /^(\s*)([-+*]|\d{1,9}[.)])([ \t]+|$)(?:\[([^\]])\](?:[ \t]+|$))?/.exec(firstLine);
      if (!match) continue;
      const indent = match[1] ?? '', mark = match[2] ?? '', spacing = match[3] ?? '';
      const nonMarks = children(item).filter(child => child.name !== 'ListMark');
      const content = nonMarks[0];
      const textRange = content && ['Paragraph', 'Task'].includes(content.name) ? { from: content.from, to: contentEnd(text, content) } : null;
      const contentShape = nonMarks.length === 0 ? 'empty' : nonMarks.length === 1 && textRange ? 'single-text' : 'children';
      const marker: ListMarker = { indent, marker: mark, spacing, contentColumn: indent.length + mark.length + spacing.length, number: /^\d/.test(mark) ? Number.parseInt(mark) : null, task: match[4] ?? null, textRange, contentShape };
      // A child list on the same source line shares its parent's marker. Never expose a partial range.
      const compact = content && ['BulletList', 'OrderedList'].includes(content.name) && lineStart(text, content.from) === lineStart(text, item.from);
      // Owned content is direct text/markers; descendant lists and gaps are never part of it.
      const owned: Span[] = [];
      for (const child of children(item)) {
        if (['BulletList', 'OrderedList'].includes(child.name)) continue;
        const end = contentEnd(text, child);
        if (end > child.from) owned.push({ from: child.from, to: end });
      }
      owned.sort((a, b) => a.from - b.from);
      make(item, `list:${node.from}`, compact ? 'protected' : 'list-item', marker, { owned, parentFrom });
      if (compact) continue;
      for (const child of children(item)) if (['BulletList', 'OrderedList'].includes(child.name)) yield* list(child, item.from);
    }
  }

  for (const node of rootNodes) {
    yield;
    if (excluded(node.from, node.to)) continue;
    const source = text.slice(node.from, contentEnd(text, node));
    if (/^\^[A-Za-z0-9-]+[ \t]*$/.test(source)) {
      const previous = roots.at(-1), id = nodeIds.get(node.from);
      if (previous && id && /^\s*$/.test(text.slice(previous.to, node.from))) {
        const known = ['quote', 'callout', 'list', 'code'].includes(previous.kind);
        const to = contentEnd(text, node);
        const updated: Block = { ...previous, to, text: text.slice(previous.from, to), ownId: known ? id : null, hasIds: true, ambiguousIds: !known || previous.ambiguousIds || duplicates.has(id.value), owned: [{ from: previous.from, to }] };
        roots[roots.length - 1] = updated;
        const at = blocks.indexOf(previous);
        if (at >= 0) blocks[at] = updated;
        continue;
      }
    }
    let kind: BlockKind = 'protected';
    if (node.name === 'Paragraph') kind = 'paragraph';
    if (/^ATXHeading[1-6]$/.test(node.name)) kind = 'heading';
    if (node.name === 'Blockquote') kind = isCalloutText(source) ? 'callout' : 'quote';
    if (node.name === 'FencedCode' && node.getChildren('CodeMark').length === 2) kind = 'code';
    if (['BulletList', 'OrderedList'].includes(node.name)) kind = 'list';
    if (source.startsWith('$$') || /^\[\^[^\]]+\]:/.test(source) || /^\^[A-Za-z0-9-]+\s*$/.test(source) || definitions.some(span => span.from >= node.from && span.from < node.to) && kind !== 'list') kind = 'protected';
    const block = make(node, 'root', kind);
    roots.push(block);
    if (kind === 'list') yield* list(node);
  }
  for (const span of protectedRoots) {
    const block: Block = { ...span, contentTo: span.to, kind: 'protected', group: 'root', text: text.slice(span.from, span.to), ownId: null, hasIds: false, ambiguousIds: false, hasHeadings: false, hasChildren: false, marker: null };
    roots.push(block); blocks.push(block);
  }
  yield;
  roots.sort((a, b) => a.from - b.from);
  // Children precede parents for hit testing, without changing their actual source ranges.
  blocks.sort((a, b) => (a.to - a.from) - (b.to - b.from));
  return { text, blocks, roots, ids, tableRanges, frontmatterEnd: fmEnd, headings };
}

export function listItemChildren(text: string, itemFrom: number): readonly { name: string; from: number; to: number }[] | null {
  const fmEnd = frontmatterEnd(text);
  const masked = fmEnd ? text.slice(0, fmEnd).replace(/[^\n\r]/g, ' ') + text.slice(fmEnd) : text;
  const syntax = markdownParser.parse(masked);
  let target: SyntaxNode | null = null;
  syntax.iterate({
    enter(node) {
      if (node.name === 'ListItem' && lineStart(text, node.from) === itemFrom) {
        target = node.node;
        return false;
      }
    },
  });
  if (!target) return null;
  return children(target)
    .filter(child => child.name !== 'ListMark')
    .map(child => ({ name: child.name, from: lineStart(text, child.from), to: contentEnd(text, child) }));
}

const VERBATIM_INLINE_NODES = new Set(['InlineCode', 'HTMLTag', 'InlineHTML', 'Comment', 'ProcessingInstruction']);

export function verbatimInlineContents(text: string): readonly string[] {
  const result: string[] = [];
  markdownParser.parse(text).iterate({
    enter(node) {
      if (VERBATIM_INLINE_NODES.has(node.name)) {
        result.push(`${node.name}:${text.slice(node.from, node.to)}`);
        return false;
      }
    },
  });
  return result;
}

export function listItemVerbatimInlines(block: Block): readonly string[] {
  const col = block.marker?.contentColumn ?? 0;
  const pad = ' '.repeat(col);
  return verbatimInlineContents(block.text).map(token =>
    token.split('\n').map((line, i) => i > 0 && line.startsWith(pad) ? line.slice(col) : line).join('\n'),
  );
}

export function sameVerbatimInlines(expected: readonly string[], actual: readonly string[]): boolean {
  return expected.length === actual.length && expected.every((value, i) => value === actual[i]);
}

export function safeListItemToParagraph(block: Block, snapshot: Snapshot): boolean {
  let plan;
  try { plan = convert(block, 'paragraph', snapshot); }
  catch { return false; }
  if (!plan || plan.edits.length !== 1) return false;
  const parsed = parseSnapshot(plan.edits[0]!.insert.trim());
  if (parsed.roots.length !== 1 || parsed.roots[0]?.kind !== 'paragraph') return false;
  return sameVerbatimInlines(listItemVerbatimInlines(block), verbatimInlineContents(parsed.roots[0].text));
}

export function excludedInlineRanges(text: string): readonly Span[] {
  const result: Span[] = [];
  markdownParser.parse(text).iterate({ enter(node) {
    if (['InlineCode', 'FencedCode', 'CodeBlock'].includes(node.name)) { result.push({ from: node.from, to: node.to }); return false; }
  } });
  return result;
}
