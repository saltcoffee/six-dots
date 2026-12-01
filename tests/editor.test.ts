import { describe, expect, it, vi } from 'vitest';
import { EditorState } from '@codemirror/state';
import type { Transaction } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { history, undo, redo } from '@codemirror/commands';
import { editorInfoField } from 'obsidian';
import { parseSnapshot } from '../src/editor/markdown';
import { dispatchPlan } from '../src/editor/dispatch';
import { targetFor } from '../src/editor/context';
import { moveBy } from '../src/domain/move';
import { convert } from '../src/domain/convert';
import { addBlockId } from '../src/domain/block-link';
import { atPosition } from '../src/domain/block';

vi.mock('obsidian', async () => {
  const { StateField } = await import('@codemirror/state');
  class MarkdownView {
    file = { path: 'Test.md' };
    getMode() { return 'source'; }
  }
  return { MarkdownView, editorInfoField: StateField.define({ create: () => new MarkdownView(), update: value => value }) };
});

function setup(filter?: 'reject' | 'rewrite') {
  const effects = filter ? EditorState.transactionFilter.of(() => filter === 'reject' ? [] : { changes: { from: 0, to: 1, insert: 'Unexpected' } }) : [];
  const view = {
    state: EditorState.create({ doc: 'alpha\n\nbeta', extensions: [editorInfoField, history(), effects] }),
    dom: { isConnected: true, nodeType: 1, closest: vi.fn<() => Element | null>(() => null) }, composing: false, focus: vi.fn(),
    dispatch(transaction: Transaction) { this.state = transaction.state; },
  };
  const snapshot = parseSnapshot(view.state.doc.toString());
  const source = snapshot.roots[0]!;
  const target = targetFor(view as unknown as EditorView, source, snapshot)!;
  const plan = moveBy(snapshot, source, 1)!;
  return { view, target, plan };
}
describe('real CM transactions with a minimal host boundary', () => {
  it.each(['move', 'task', 'bullet', 'id'] as const)('keeps %s between separate keyboard edits and restores a nonzero caret', action => {
    const { view } = setup();
    view.dispatch(view.state.update({ changes: { from: 5, insert: '!' }, selection: { anchor: 3 } }));
    const before = view.state.doc.toString();
    const snapshot = parseSnapshot(before), source = snapshot.roots[0]!;
    const target = targetFor(view as unknown as EditorView, source, snapshot)!;
    const format = action === 'task' || action === 'bullet' ? action : undefined;
    const plan = action === 'move' ? moveBy(snapshot, source, 1) : format
      ? convert(source, format, snapshot, 3) : addBlockId(source, 'new-id');
    expect(dispatchPlan(view as unknown as EditorView, target, plan!, format)).toBe('applied');
    const after = view.state.doc.toString();
    view.dispatch(view.state.update({ changes: { from: view.state.doc.length, insert: '?' } }));
    undo({ state: view.state, dispatch: transaction => view.dispatch(transaction) });
    expect(view.state.doc.toString()).toBe(after);
    undo({ state: view.state, dispatch: transaction => view.dispatch(transaction) });
    expect(view.state.doc.toString()).toBe(before);
    expect(view.state.selection.main.head).toBe(3);
    undo({ state: view.state, dispatch: transaction => view.dispatch(transaction) });
    expect(view.state.doc.toString()).toBe('alpha\n\nbeta');
    redo({ state: view.state, dispatch: transaction => view.dispatch(transaction) });
    redo({ state: view.state, dispatch: transaction => view.dispatch(transaction) });
    expect(view.state.doc.toString()).toBe(after);
  });

  it.each(['replace', 'rename', 'read-only'] as const)('rejects a target after a %s without modifying its current document', change => {
    const { view, target, plan } = setup();
    if (change === 'replace') Object.assign(view.state.field(editorInfoField)!, { file: { path: target.path } });
    if (change === 'rename') target.file.path = 'Renamed.md';
    if (change === 'read-only') view.state = EditorState.create({ doc: view.state.doc, extensions: [editorInfoField, EditorState.readOnly.of(true)] });
    const before = view.state.doc.toString();
    expect(dispatchPlan(view as unknown as EditorView, target, plan)).toBe('rejected');
    expect(view.state.doc.toString()).toBe(before);
  });

  it.each(['\n', '\r\n'])('unwraps multiple quote paragraphs with %j input and one undo/redo', eol => {
    const { view } = setup();
    const original = ['Before ^before', '', '> 一段 😀 **bold**  ', '> Total: $5. Compare a == b.', '>', '> [link](Note.md) and `[[Note]]`', '> **more', '> bold**', '', 'After ^after'].join(eol);
    const expected = ['Before ^before', '', '一段 😀 **bold**  ', 'Total: $5. Compare a == b.', '', '[link](Note.md) and `[[Note]]`', '**more', 'bold**', '', 'After ^after'].join('\n');
    view.state = EditorState.create({ doc: original, selection: { anchor: 23 }, extensions: [editorInfoField, history()] });
    const before = view.state.doc.toString(), caret = view.state.selection.main.head;
    const snapshot = parseSnapshot(before), block = snapshot.roots.find(item => item.kind === 'quote')!;
    const target = targetFor(view as unknown as EditorView, block, snapshot)!;
    expect(dispatchPlan(view as unknown as EditorView, target, convert(block, 'paragraph', snapshot, caret)!, 'paragraph')).toBe('applied');
    expect(view.state.doc.toString()).toBe(expected);
    expect(view.state.selection.main.head).toBe(caret - 2);
    expect(undo({ state: view.state, dispatch: transaction => view.dispatch(transaction) })).toBe(true);
    expect(view.state.doc.toString()).toBe(before);
    expect(view.state.selection.main.head).toBe(caret);
    expect(undo({ state: view.state, dispatch: transaction => view.dispatch(transaction) })).toBe(false);
    expect(redo({ state: view.state, dispatch: transaction => view.dispatch(transaction) })).toBe(true);
    expect(view.state.doc.toString()).toBe(expected);
  });

  it('rejects a quote conversion that turns literal text into a new block ID', () => {
    const { view } = setup();
    const text = '> A literal marker ^ref\n> continues here.';
    view.state = EditorState.create({ doc: text, extensions: [editorInfoField, history()] });
    const snapshot = parseSnapshot(text), block = snapshot.roots[0]!;
    const target = targetFor(view as unknown as EditorView, block, snapshot)!;
    const edit = { from: block.from, to: block.to, insert: 'A literal marker continues here. ^ref' };
    expect(() => dispatchPlan(view as unknown as EditorView, target, { edits: [edit], cursor: 1 }, 'paragraph')).toThrow();
    expect(view.state.doc.toString()).toBe(text);
    expect(undo({ state: view.state, dispatch: transaction => view.dispatch(transaction) })).toBe(false);
  });

  it('escapes a literal line-start pipe before it can turn quoted text into a table', () => {
    const { view } = setup();
    const text = '> intro\n>| a |\n   > | - |';
    const caret = text.lastIndexOf('-');
    view.state = EditorState.create({ doc: text, selection: { anchor: caret }, extensions: [editorInfoField, history()] });
    const snapshot = parseSnapshot(text), block = snapshot.roots[0]!;
    const target = targetFor(view as unknown as EditorView, block, snapshot)!;
    expect(parseSnapshot('intro\n| a |\n| - |').roots.map(root => root.kind)).toEqual(['paragraph', 'protected']);
    expect(dispatchPlan(view as unknown as EditorView, target, convert(block, 'paragraph', snapshot, caret)!, 'paragraph')).toBe('applied');
    expect(view.state.doc.toString()).toBe('intro\n| a |\n\\| - |');
    expect(view.state.doc.toString()[view.state.selection.main.head]).toBe('-');
    expect(undo({ state: view.state, dispatch: transaction => view.dispatch(transaction) })).toBe(true);
    expect(view.state.doc.toString()).toBe(text);
  });

  it('does not merge a converted quote into neighboring paragraphs without a boundary', () => {
    const { view } = setup();
    const text = 'Before\n> body';
    view.state = EditorState.create({ doc: text, extensions: [editorInfoField, history()] });
    const snapshot = parseSnapshot(text), block = snapshot.roots[1]!;
    const target = targetFor(view as unknown as EditorView, block, snapshot)!;
    expect(() => dispatchPlan(view as unknown as EditorView, target, convert(block, 'paragraph')!, 'paragraph')).toThrow();
    expect(view.state.doc.toString()).toBe(text);
    expect(dispatchPlan(view as unknown as EditorView, target, convert(block, 'paragraph', snapshot)!, 'paragraph')).toBe('applied');
    expect(view.state.doc.toString()).toBe('Before\n\nbody');
  });

  it('creates an isolated, undoable move and restores selection', () => {
    const { view, target, plan } = setup();
    expect(dispatchPlan(view as unknown as EditorView, target, plan)).toBe('applied');
    expect(view.state.doc.toString()).toBe('beta\n\nalpha');
    expect(view.state.selection.main.head).toBe(6);
    expect(undo({ state: view.state, dispatch: transaction => view.dispatch(transaction) })).toBe(true);
    expect(view.state.doc.toString()).toBe('alpha\n\nbeta');
    expect(view.state.selection.main.head).toBe(0);
    expect(redo({ state: view.state, dispatch: transaction => view.dispatch(transaction) })).toBe(true);
    expect(view.state.doc.toString()).toBe('beta\n\nalpha');
  });
  it('keeps edits separate from following keyboard input', () => {
    const { view, target, plan } = setup();
    dispatchPlan(view as unknown as EditorView, target, plan);
    view.dispatch(view.state.update({ changes: { from: 11, insert: '!' } }));
    undo({ state: view.state, dispatch: transaction => view.dispatch(transaction) });
    expect(view.state.doc.toString()).toBe('beta\n\nalpha');
    undo({ state: view.state, dispatch: transaction => view.dispatch(transaction) });
    expect(view.state.doc.toString()).toBe('alpha\n\nbeta');
  });
  it.each(['reject', 'rewrite'] as const)('does not bypass a host filter that would %s the edit', filter => {
    const { view, target, plan } = setup(filter);
    expect(dispatchPlan(view as unknown as EditorView, target, plan)).toBe('rejected');
    expect(view.state.doc.toString()).toBe('alpha\n\nbeta');
  });
  it('rejects a stale single-block target once a non-empty selection exists', () => {
    const { view, target, plan } = setup();
    view.state = view.state.update({ selection: { anchor: 8, head: 11 } }).state;
    expect(dispatchPlan(view as unknown as EditorView, target, plan)).toBe('rejected');
    expect(view.state.doc.toString()).toBe('alpha\n\nbeta');
  });
  it('rejects stale documents and closed views', () => {
    const { view, target, plan } = setup();
    view.dispatch(view.state.update({ changes: { from: 0, insert: 'changed ' } }));
    expect(dispatchPlan(view as unknown as EditorView, target, plan)).toBe('rejected');
    view.dom.isConnected = false;
    expect(dispatchPlan(view as unknown as EditorView, target, plan)).toBe('rejected');
  });
  it('rejects cell-local targets and stale edits once an editor is attached inside a table', () => {
    const { view, target, plan } = setup();
    view.dom.closest.mockReturnValue({} as Element);
    expect(targetFor(view as unknown as EditorView, target.block, target.snapshot)).toBeNull();
    expect(dispatchPlan(view as unknown as EditorView, target, plan)).toBe('rejected');
    expect(view.state.doc.toString()).toBe('alpha\n\nbeta');
  });
  it('refuses a structural merge of adjacent list containers', () => {
    const { view } = setup();
    view.state = EditorState.create({ doc: '- a\n\nbreak\n\n- b', extensions: [editorInfoField, history()] });
    const snapshot = parseSnapshot(view.state.doc.toString());
    const source = snapshot.roots.find(block => block.kind === 'paragraph')!;
    const target = targetFor(view as unknown as EditorView, source, snapshot)!;
    expect(() => dispatchPlan(view as unknown as EditorView, target, moveBy(snapshot, source, 1)!)).toThrow();
    expect(view.state.doc.toString()).toBe('- a\n\nbreak\n\n- b');
  });
  it('refuses a format conversion that reattaches a neighboring whole-list ID', () => {
    const { view } = setup();
    const text = 'Intro\n\n- Existing\n\n^whole';
    view.state = EditorState.create({ doc: text, extensions: [editorInfoField, history()] });
    const snapshot = parseSnapshot(text), source = snapshot.roots[0]!;
    const target = targetFor(view as unknown as EditorView, source, snapshot)!;
    expect(() => dispatchPlan(view as unknown as EditorView, target, convert(source, 'task', snapshot)!, 'task')).toThrow();
    expect(view.state.doc.toString()).toBe(text);
  });
  it('rejects an ID plan whose ID does not actually bind to its target', () => {
    const { view } = setup();
    const text = '- parent\n  continuation\n- sibling';
    view.state = EditorState.create({ doc: text, extensions: [editorInfoField, history()] });
    const snapshot = parseSnapshot(text), source = atPosition(snapshot, 2)!;
    const target = targetFor(view as unknown as EditorView, source, snapshot)!;
    const badPlan = { edits: [{ from: 8, to: 8, insert: ' ^new' }], cursor: 8, createdId: 'new' };
    expect(() => dispatchPlan(view as unknown as EditorView, target, badPlan)).toThrow();
    expect(view.state.doc.toString()).toBe(text);
    expect(undo({ state: view.state, dispatch: transaction => view.dispatch(transaction) })).toBe(false);
  });
  it('creates an isolated, reusable multiline-list ID while retaining the child ID', () => {
    const { view } = setup();
    const text = '- parent\n  continuation\n  - child ^child\n- sibling';
    view.state = EditorState.create({ doc: text, extensions: [editorInfoField, history()] });
    const snapshot = parseSnapshot(text), source = atPosition(snapshot, 2)!;
    const target = targetFor(view as unknown as EditorView, source, snapshot)!;
    expect(dispatchPlan(view as unknown as EditorView, target, addBlockId(source, 'parent'))).toBe('applied');
    const next = parseSnapshot(view.state.doc.toString());
    expect(atPosition(next, 2)?.ownId?.value).toBe('parent');
    expect(next.blocks.find(block => block.ownId?.value === 'child')?.kind).toBe('list-item');
    expect(undo({ state: view.state, dispatch: transaction => view.dispatch(transaction) })).toBe(true);
    expect(view.state.doc.toString()).toBe(text);
  });
  it('rejects a forged task conversion that still contains an indented code block', () => {
    const { view } = setup();
    const text = '-     const code = 1;\n- sibling';
    view.state = EditorState.create({ doc: text, extensions: [editorInfoField, history()] });
    const snapshot = parseSnapshot(text), source = atPosition(snapshot, 8)!;
    const target = targetFor(view as unknown as EditorView, source, snapshot)!;
    expect(() => dispatchPlan(view as unknown as EditorView, target, { edits: [{ from: 6, to: 6, insert: '[ ] ' }], cursor: 10 }, 'task')).toThrow();
    expect(view.state.doc.toString()).toBe(text);
  });
  it('keeps compact descendants intact when a normal sibling moves around their parent', () => {
    const { view } = setup();
    const text = '- - child one\n  - child two\n- sibling';
    view.state = EditorState.create({ doc: text, extensions: [editorInfoField, history()] });
    const snapshot = parseSnapshot(text), source = atPosition(snapshot, text.indexOf('sibling'))!;
    const target = targetFor(view as unknown as EditorView, source, snapshot)!;
    expect(dispatchPlan(view as unknown as EditorView, target, moveBy(snapshot, source, -1)!)).toBe('applied');
    expect(view.state.doc.toString()).toBe('- sibling\n- - child one\n  - child two');
    expect(atPosition(parseSnapshot(view.state.doc.toString()), view.state.doc.toString().indexOf('child one'))).toBeNull();
  });

  it.each([
    { name: 'callout to quote', text: '> [!note]\n> body line', format: 'quote' as const, kind: 'callout' as const, caretIn: 'body', expected: '> body line' },
    { name: 'callout to paragraph', text: '> [!tip]\n> para **bold**', format: 'paragraph' as const, kind: 'callout' as const, caretIn: 'para', expected: 'para **bold**' },
    { name: 'sole list item to paragraph', text: '- only item', format: 'paragraph' as const, kind: 'list-item' as const, caretIn: 'only', expected: 'only item' },
    { name: 'first list item to paragraph', text: '- first\n- second', format: 'paragraph' as const, kind: 'list-item' as const, caretIn: 'first', expected: 'first\n\n- second' },
    { name: 'middle list item to paragraph', text: '- first\n- middle\n- last', format: 'paragraph' as const, kind: 'list-item' as const, caretIn: 'middle', expected: '- first\n\nmiddle\n\n- last' },
    { name: 'task with literal pipe table delimiter to paragraph', text: '- [ ] | Header |\n  | --- |', format: 'paragraph' as const, kind: 'list-item' as const, caretIn: 'Header', expected: '| Header |\n\\| --- |' },
    { name: 'task with multiline inline code containing table delimiter', text: '- [ ] `a | b\n  | --- |`', format: 'paragraph' as const, kind: 'list-item' as const, caretIn: 'a | b', expected: '`a | b\n| --- |`' },
    { name: 'task starting with fenced code info string', text: '- [ ] ```js', format: 'paragraph' as const, kind: 'list-item' as const, caretIn: 'js', expected: '\\```js' },
    { name: 'task starting with link reference definition', text: '- [ ] [name]: dest\n\n[name]: https://example.com', format: 'paragraph' as const, kind: 'list-item' as const, caretIn: 'name', expected: '[name]\\: dest\n\n[name]: https://example.com' },
    { name: 'list item when unrelated sibling has ambiguous ID', text: '- first\n- last ^dup\n\nOther ^dup', format: 'paragraph' as const, kind: 'list-item' as const, caretIn: 'first', expected: 'first\n\n- last ^dup\n\nOther ^dup' },
  ])('dispatches reverse conversion ($name) with 3-step isolated undo/redo', ({ text, format, kind, caretIn, expected }) => {
    const { view } = setup();
    view.state = EditorState.create({ doc: text, extensions: [editorInfoField, history()] });
    view.dispatch(view.state.update({ changes: { from: text.length, insert: '\n\nTail' }, selection: { anchor: text.indexOf(caretIn) } }));
    const before = view.state.doc.toString();
    const caret = view.state.selection.main.head;
    const snapshot = parseSnapshot(before);
    const block = snapshot.blocks.find(b => b.kind === kind && b.text.includes(caretIn))!;
    const target = targetFor(view as unknown as EditorView, block, snapshot)!;
    expect(dispatchPlan(view as unknown as EditorView, target, convert(block, format, snapshot, caret)!, format)).toBe('applied');
    const converted = expected + '\n\nTail';
    expect(view.state.doc.toString()).toBe(converted);
    view.dispatch(view.state.update({ changes: { from: view.state.doc.length, insert: '!' } }));

    expect(undo({ state: view.state, dispatch: tr => view.dispatch(tr) })).toBe(true);
    expect(view.state.doc.toString()).toBe(converted);
    expect(undo({ state: view.state, dispatch: tr => view.dispatch(tr) })).toBe(true);
    expect(view.state.doc.toString()).toBe(before);
    expect(view.state.selection.main.head).toBe(caret);
    expect(redo({ state: view.state, dispatch: tr => view.dispatch(tr) })).toBe(true);
    expect(view.state.doc.toString()).toBe(converted);
  });

  it('rejects a forged list-item to paragraph plan that alters inline code content', () => {
    const { view } = setup();
    const text = '- [ ] `a | b\n  | --- |`';
    view.state = EditorState.create({ doc: text, extensions: [editorInfoField, history()] });
    const snapshot = parseSnapshot(text);
    const block = snapshot.blocks.find(b => b.kind === 'list-item')!;
    const target = targetFor(view as unknown as EditorView, block, snapshot)!;
    const forged = { edits: [{ from: block.from, to: block.to, insert: '`a | b\n\\| --- |`' }], cursor: 2 };
    expect(() => dispatchPlan(view as unknown as EditorView, target, forged, 'paragraph')).toThrow('unsafe');
  });

  it('rejects converting a task whose multiline HTML attribute would be altered by table delimiter escaping', () => {
    const { view } = setup();
    const text = '- [ ] <span title="a | b\n  | --- |\n  ">text</span>';
    view.state = EditorState.create({ doc: text, extensions: [editorInfoField, history()] });
    const snapshot = parseSnapshot(text);
    const block = snapshot.blocks.find(b => b.kind === 'list-item')!;
    const target = targetFor(view as unknown as EditorView, block, snapshot)!;
    expect(() => dispatchPlan(view as unknown as EditorView, target, convert(block, 'paragraph', snapshot)!, 'paragraph')).toThrow('unsafe');
  });
});
