import { describe, expect, it } from 'vitest';
import { parseSnapshot, quoteSignatures, safePlainQuote } from '../src/editor/markdown';
import { actionable, applyEdits, atPosition } from '../src/domain/block';
import { move, moveBy } from '../src/domain/move';
import { convert, conversionReason } from '../src/domain/convert';
import { addBlockId, canonicalBlockLink } from '../src/domain/block-link';
import { extractedText, extractionPlan, extractionReason, targetPath } from '../src/domain/extract';
import type { Block, Format } from '../src/domain/block';

function block(text: string, kind: Block['kind'] = 'paragraph'): Block {
  const value = parseSnapshot(text).blocks.filter(item => item.kind === kind).sort((a, b) => a.from - b.from)[0];
  if (!value) throw new Error(`Missing ${kind} in ${text}`);
  return value;
}
function formatted(text: string, format: Format, kind: Block['kind'] = 'paragraph'): string {
  const plan = convert(block(text, kind), format);
  return plan ? applyEdits(text, plan.edits) : text;
}
describe('semantic boundaries', () => {
  it('treats source line breaks as one paragraph', () => {
    const snapshot = parseSnapshot('first line\nsecond line  \nhard break\n\nnext');
    expect(snapshot.roots).toHaveLength(2);
    expect(atPosition(snapshot, 12)?.text).toBe('first line\nsecond line  \nhard break');
  });
  it('includes a complete nested list subtree', () => {
    const text = '- parent\n  continuation\n  - child\n    - grandchild\n- sibling';
    const snapshot = parseSnapshot(text);
    const parent = snapshot.blocks.find(item => item.from === 0 && item.kind === 'list-item')!;
    expect(parent.text).toContain('grandchild');
    expect(parent.hasChildren).toBe(true);
    const plan = moveBy(snapshot, parent, 1)!;
    expect(applyEdits(text, plan.edits)).toBe('- sibling\n- parent\n  continuation\n  - child\n    - grandchild');
    expect(atPosition(snapshot, text.indexOf('grandchild'))?.text).toBe('    - grandchild');
  });
  it('does not penetrate quotes or callouts', () => {
    const text = '> [!note]\n> - nested\n>   - child';
    expect(parseSnapshot(text).blocks.map(item => item.kind)).toEqual(['callout']);
  });
  it('protects frontmatter, tables, definitions, setext, math and comments', () => {
    for (const text of ['---\ntitle: Test\n---\n', '| a | b |\n|---|---|\n|x|y|', '[key]: target.md', 'heading\n===', '$$\n# not heading\n\nx+y\n$$', '%%\n# hidden\n\n- hidden\n%%']) {
      expect(parseSnapshot(text).blocks.some(actionable), text).toBe(false);
    }
    expect(parseSnapshot('---\nunclosed').blocks).toHaveLength(0);
  });
  it('protects incomplete or mismatched fenced code', () => {
    expect(actionable(block('```js\ntext', 'protected'))).toBe(false);
    expect(actionable(block('```js\ntext\n~~~', 'protected'))).toBe(false);
    expect(block('```js\n# text\n```', 'code').text).toContain('# text');
  });
  it('does not confuse math and comments inside code with containers', () => {
    expect(parseSnapshot('```text\n$$\n%%\n```').roots.map(item => item.kind)).toEqual(['code']);
  });
});
describe('moves', () => {
  it('moves paragraphs without a final newline', () => {
    const text = 'alpha\n\nbeta', snapshot = parseSnapshot(text);
    expect(applyEdits(text, moveBy(snapshot, snapshot.roots[0]!, 1)!.edits)).toBe('beta\n\nalpha');
  });
  it('makes self and same-position drops no-ops', () => {
    const snapshot = parseSnapshot('a\n\nb');
    expect(move(snapshot, snapshot.roots[0]!, snapshot.roots[0]!, true)).toBeNull();
    expect(move(snapshot, snapshot.roots[0]!, snapshot.roots[1]!, false)).toBeNull();
  });
  it('rejects another sibling group', () => {
    const snapshot = parseSnapshot('- parent\n  - child\n- sibling');
    const child = snapshot.blocks.find(item => item.text === '  - child')!;
    expect(() => move(snapshot, child, snapshot.roots[0]!, false)).toThrow();
  });
  it.each([
    ['1. A\n2. B', '1. B\n2. A'],
    ['1. A\n1. B', '1. B\n1. A'],
    ['7) A\n8) B', '7) B\n8) A'],
    ['9. A\n   continuation\n10. B\n    continuation', '9. B\n   continuation\n10. A\n    continuation'],
  ])('preserves ordered starts and structural indentation: %s', (text, expected) => {
    const snapshot = parseSnapshot(text), first = snapshot.blocks.find(item => item.from === 0 && item.kind === 'list-item')!;
    expect(applyEdits(text, moveBy(snapshot, first, 1)!.edits)).toBe(expected);
  });
});
describe('conversions', () => {
  it('round-trips a simple paragraph through a quote without touching Markdown or hard breaks', () => {
    const text = '中文 😀 **bold**\\\n[link](Note.md) and `code`';
    expect(formatted(formatted(text, 'quote'), 'paragraph', 'quote')).toBe(text);
  });
  it.each(['Total: $5.', 'Compare a == b.', 'Example: `[[Note]] $x$ ==marked==`'])('keeps literal syntax in a simple quote: %s', text => {
    expect(safePlainQuote(`> ${text}`)).toBe(true);
    expect(formatted(`> ${text}`, 'paragraph', 'quote')).toBe(text);
  });
  it('treats a long uninterrupted run of equals signs as literal text', () => {
    expect(safePlainQuote('> literal ' + '='.repeat(100000))).toBe(true);
  });
  it('does not duplicate quoted text for every nested inline node', () => {
    const markers = '*'.repeat(128), text = `> ${markers}${'x'.repeat(150000)}${markers}`;
    expect(block(text, 'quote')).toMatchObject({ flatQuote: true });
    expect(block(text, 'quote')).not.toHaveProperty('plainQuote');
    const signatures = quoteSignatures(text)!;
    expect(signatures.join('').length).toBeLessThan(text.length * 2);
  });
  it.each([
    '>', '> one\nlazy continuation', '> > nested', '> - item', '> # heading', '> ---',
    '> \tcode', '> ```\n> code\n> ```', '> text <b>HTML</b>', '> %%hidden%%', '> [[Unverified syntax]]',
    '> math $x$ here', '> ==highlight==',
  ])('does not unwrap an empty, nested or ambiguous quote: %s', text => {
    const source = parseSnapshot(text).roots[0]!;
    const reason = conversionReason(source, 'paragraph');
    if (reason) expect(() => convert(source, 'paragraph')).toThrow();
    else expect(safePlainQuote(source.text)).toBe(false);
  });
  it('keeps quotes with block IDs ineligible', () => {
    expect(conversionReason(block('> one ^ref', 'quote'), 'paragraph')).toBe('hasIds');
  });
  it.each(['h1', 'h2', 'h3', 'h4', 'h5', 'h6'] as const)('creates %s and is idempotent', format => {
    const text = formatted('Hello **world** [[Link]]', format);
    expect(text).toBe('#'.repeat(Number(format.slice(1))) + ' Hello **world** [[Link]]');
    expect(convert(block(text, 'heading'), format)).toBeNull();
  });
  it('keeps multiline paragraphs in one task', () => {
    const text = formatted('first\nsecond', 'task');
    expect(text).toBe('- [ ] first\n  second');
    expect(parseSnapshot(text).blocks.filter(item => item.kind === 'list-item')).toHaveLength(1);
  });
  it('preserves descendant task state', () => {
    expect(formatted('- parent\n  - [x] child', 'task', 'list-item')).toBe('- [ ] parent\n  - [x] child');
    expect(conversionReason(block('- [-] custom', 'list-item'), 'task')).toBe('customTask');
  });
  it('does not activate a list when removing a heading', () => {
    const text = formatted('# - literal', 'paragraph', 'heading');
    expect(text).toBe('\\- literal'); expect(parseSnapshot(text).roots[0]?.kind).toBe('paragraph');
  });
  it('preserves a paragraph boundary when removing a heading before body text', () => {
    const text = '# Title\nBody text', snapshot = parseSnapshot(text);
    const plan = convert(snapshot.roots[0]!, 'paragraph', snapshot)!;
    const next = applyEdits(text, plan.edits);
    expect(next).toBe('Title\n\nBody text'); expect(parseSnapshot(next).roots).toHaveLength(2);
  });
  it('preserves callout title, folding flag and body', () => {
    expect(formatted('> [!custom]- Title\n> body', 'callout:tip', 'callout')).toBe('> [!tip]- Title\n> body');
  });
  it('unwraps standard callouts to quotes and plain text while rejecting unsafe headers or nested callout bodies', () => {
    const simple = '> [!note]\n> First **bold**\n>\n> Second | col\n> | --- |';
    const snapshot = parseSnapshot(simple);
    const callout = snapshot.roots[0]!;
    const asQuote = applyEdits(simple, convert(callout, 'quote', snapshot)!.edits);
    expect(asQuote).toBe('> First **bold**\n>\n> Second | col\n> | --- |');
    const asPara = applyEdits(simple, convert(callout, 'paragraph', snapshot)!.edits);
    expect(asPara).toBe('First **bold**\n\nSecond | col\n\\| --- |');

    expect(conversionReason(block('> [!note] Title\n> body', 'callout'), 'quote')).toBe('calloutHeader');
    expect(conversionReason(block('> [!note]-\n> body', 'callout'), 'paragraph')).toBe('calloutHeader');
    expect(conversionReason(block('> [!note]\n>\n> body', 'callout'), 'quote')).toBe('calloutHeader');
    expect(conversionReason(block('> [!note]\r\n> body', 'callout'), 'quote')).toBe('calloutHeader');

    const nestedCallout = block('> [!note]\n> [!tip]\n> body', 'callout');
    expect(conversionReason(nestedCallout, 'quote')).toBe('calloutBodyHeader');
    expect(conversionReason(nestedCallout, 'paragraph')).toBe('calloutBodyHeader');
  });
  it('returns unsupported for fenced code blocks even when an ID is attached', () => {
    const code = block('```js\nconst a = 1;\n```\n\n^code-id', 'code');
    expect(code.hasIds).toBe(true);
    expect(conversionReason(code, 'paragraph')).toBe('unsupported');
    expect(conversionReason(code, 'quote')).toBe('unsupported');
  });
  it('converts eligible top-level bullet and task items to plain text with proper deindentation, escaping and gaps', () => {
    const unique = '- [x] # Escaped\n  second line\n  third line';
    const uSnap = parseSnapshot(unique);
    const uItem = uSnap.blocks.find(b => b.kind === 'list-item')!;
    expect(applyEdits(unique, convert(uItem, 'paragraph', uSnap)!.edits)).toBe('\\# Escaped\nsecond line\nthird line');

    const tight = '- first\n- [ ] # middle\n- last';
    const firstSnap = parseSnapshot(tight);
    expect(applyEdits(tight, convert(firstSnap.blocks.find(b => b.text === '- first')!, 'paragraph', firstSnap)!.edits)).toBe('first\n\n- [ ] # middle\n- last');
    expect(applyEdits(tight, convert(firstSnap.blocks.find(b => b.text === '- [ ] # middle')!, 'paragraph', firstSnap)!.edits)).toBe('- first\n\n\\# middle\n\n- last');
    expect(applyEdits(tight, convert(firstSnap.blocks.find(b => b.text === '- last')!, 'paragraph', firstSnap)!.edits)).toBe('- first\n- [ ] # middle\n\nlast');

    const loose = '- first\n\n- second';
    const looseSnap = parseSnapshot(loose);
    expect(applyEdits(loose, convert(looseSnap.blocks.find(b => b.text === '- first')!, 'paragraph', looseSnap)!.edits)).toBe('first\n\n- second');
  });
  it('rejects ineligible list items from converting to plain text with specific reasons', () => {
    const check = (text: string, snippet?: string) => {
      const snapshot = parseSnapshot(text);
      const item = snapshot.blocks.find(b => b.kind === 'list-item' && (!snippet || b.text.includes(snippet)))!;
      return conversionReason(item, 'paragraph', snapshot);
    };
    expect(check('- # Child heading')).toBe('listItemChildren');
    expect(check('- | a | b |\n  |---|---|\n  | 1 | 2 |')).toBe('listItemChildren');
    expect(check('- parent\n  - child', 'parent')).toBe('listItemChildren');
    expect(check('- p1\n\n  p2')).toBe('listItemChildren');
    expect(check('- parent\n  - child', 'child')).toBe('nestedListItem');
    expect(check('- ')).toBe('listItemEmpty');
    expect(check('- [ ] ')).toBe('listItemEmpty');
    expect(check('-\n  hello')).toBe('listItemEmpty');
    expect(check('- [ ] \n  hello')).toBe('listItemEmpty');
    expect(check('-\titem')).toBe('listItemIndent');
    expect(check('- item\n\tcont')).toBe('listItemIndent');
    expect(check('-   item\n  cont')).toBe('listItemIndent');
    expect(check('- [-] custom')).toBe('customTask');
    expect(check('- only\n\n^list-id')).toBe('hasIds');
    expect(check('- first\n- second\n\n^list-id', 'first')).toBe('hasIds');
    expect(check('- first\n- second\n\n^list-id', 'second')).toBe('hasIds');
    expect(check('- first\n- second ^item-id', 'first')).toBeNull();
    expect(check('- first\n- last ^dup\n\nOther ^dup', 'first')).toBeNull();
    const ordered = parseSnapshot('1. ordered').blocks.find(b => b.kind === 'list-item')!;
    expect(conversionReason(ordered, 'paragraph', parseSnapshot('1. ordered'))).toBe('unsupported');
    const validSnap = parseSnapshot('- ok');
    expect(conversionReason(validSnap.blocks.find(b => b.kind === 'list-item')!, 'paragraph')).toBe('unsafe');
  });
  it.each([
    ['Hello world', 'h2', 'paragraph', 5, 8],
    ['## Hello world', 'paragraph', 'heading', 8, 5],
    ['first\nsecond', 'task', 'paragraph', 9, 17],
    ['Hello world', 'callout:note', 'paragraph', 5, 17],
    ['- [x] Hello world', 'bullet', 'list-item', 11, 7],
    ['- first\n  second', 'paragraph', 'list-item', 12, 8],
    ['- [x] # Title', 'paragraph', 'list-item', 10, 5],
    ['> [!note]\n> body', 'quote', 'callout', 4, 0],
    ['> [!note]\n> body', 'quote', 'callout', 14, 4],
    ['> [!note]\n> body', 'paragraph', 'callout', 4, 0],
    ['> [!note]\n> body', 'paragraph', 'callout', 14, 2],
  ] as const)('keeps the caret attached to body text when converting %s', (text, format, kind, caret, expected) => {
    const snapshot = parseSnapshot(text), source = block(text, kind);
    expect(convert(source, format, snapshot, caret)?.cursor).toBe(expected);
  });
  it('rejects headings with source line breaks or existing IDs', () => {
    expect(() => formatted('first\nsecond', 'h2')).toThrow();
    expect(() => formatted('body ^id', 'h2')).toThrow();
  });
});
describe('native IDs', () => {
  it.each(['- [ ] task ^id', '- [x] task ^id', '- [X] task ^id'])('recognizes native IDs on GFM tasks: %s', text => {
    const item = block(text, 'list-item');
    expect(item.ownId?.value).toBe('id'); expect(item.hasIds).toBe(true);
    expect(conversionReason(item, 'bullet')).toBe('hasIds');
  });
  it('distinguishes child IDs from the parent ID', () => {
    const text = '- parent\n  - child ^child', snapshot = parseSnapshot(text);
    const parent = snapshot.blocks.find(item => item.from === 0 && item.kind === 'list-item')!;
    expect(parent.ownId).toBeNull(); expect(parent.hasIds).toBe(true);
    expect(applyEdits(text, addBlockId(parent, 'parent').edits)).toBe('- parent ^parent\n  - child ^child');
  });
  it('attaches a whole-list ID without assigning it to the last item', () => {
    const snapshot = parseSnapshot('- a\n- b\n\n^whole');
    expect(snapshot.roots[0]?.ownId?.value).toBe('whole');
    expect(snapshot.blocks.filter(item => item.kind === 'list-item').every(item => item.ownId === null)).toBe(true);
  });
  it('attaches a callout ID and preserves it during move', () => {
    const text = '> [!note]\n> body\n\n^callout\n\nnext', snapshot = parseSnapshot(text);
    expect(snapshot.roots[0]?.ownId?.value).toBe('callout');
    expect(applyEdits(text, moveBy(snapshot, snapshot.roots[0]!, 1)!.edits)).toBe('next\n\n> [!note]\n> body\n\n^callout');
  });
  it('does not treat inline or fenced code as IDs', () => {
    expect(block('`example ^literal`').hasIds).toBe(false);
    expect(block('```\nexample ^literal\n```', 'code').hasIds).toBe(false);
  });
  it('marks duplicates ambiguous', () => {
    expect(parseSnapshot('a ^same\n\nb ^same').blocks.every(item => item.ambiguousIds)).toBe(true);
  });
  it('protects IDs in headings and recognizes an ID at the end of a list paragraph', () => {
    expect(block('## Title ^id', 'heading').hasIds).toBe(true);
    const item = block('- item\n  continuation ^id', 'list-item');
    expect(item.ownId?.value).toBe('id'); expect(item.ambiguousIds).toBe(false);
  });
  it('copies a full vault path and rejects unrepresentable targets', () => {
    expect(canonicalBlockLink('文件夹/Note.md', 'abc')).toBe('[[文件夹/Note#^abc]]');
    expect(() => canonicalBlockLink('bad#path.md', 'abc')).toThrow();
  });
});
describe('extraction', () => {
  it('deindents a subtree and leaves a list link with task state', () => {
    const text = '- parent\n  - [x] child\n    - grandchild', snapshot = parseSnapshot(text);
    const child = snapshot.blocks.find(item => item.text.startsWith('  - [x]'))!;
    expect(extractedText(child)).toBe('- [x] child\n  - grandchild\n');
    expect(applyEdits(text, extractionPlan(child, '[[New]]').edits)).toBe('- parent\n  - [x] [[New]]');
  });
  it('protects headings and IDs in subtrees', () => {
    expect(extractionReason(block('- item\n  ## Heading', 'list-item'))).toBe('hasAnchors');
    expect(extractionReason(block('- item\n  - child ^id', 'list-item'))).toBe('hasIds');
  });
  it.each(['../bad', '/bad', 'bad/name', 'CON', 'nul.md', 'bad.', 'bad#name', 'bad|name'])('rejects unsafe filenames: %s', name => {
    expect(() => targetPath('', name)).toThrow();
  });
  it('handles names and vault-relative directories', () => {
    expect(targetPath('Notes', '你好.md')).toBe('Notes/你好.md');
    expect(() => targetPath('../outside', 'good')).toThrow();
  });
});
