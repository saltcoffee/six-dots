import { describe, expect, it, vi } from 'vitest';
import { EditorState } from '@codemirror/state';
import type { Transaction } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { history, redo, undo } from '@codemirror/commands';
import { editorInfoField } from 'obsidian';
import { markdownParser, parseSnapshot } from '../src/editor/markdown';
import { deleteTargetReason, dispatchPlan } from '../src/editor/dispatch';
import { targetFor } from '../src/editor/context';
import { applyEdits, atPosition } from '../src/domain/block';
import { deleteBlock, deleteReason, duplicateBlock, duplicateReason } from '../src/domain/block-ops';
import type { Block } from '../src/domain/block';

vi.mock('obsidian', async () => {
  const { StateField } = await import('@codemirror/state');
  class MarkdownView {
    file = { path: 'Test.md' };
    getMode() { return 'source'; }
  }
  return { MarkdownView, editorInfoField: StateField.define({ create: () => new MarkdownView(), update: value => value }) };
});

function viewFor(doc: string, selection = 0) {
  const view = {
    state: EditorState.create({ doc, selection: { anchor: selection }, extensions: [editorInfoField, history()] }),
    dom: { isConnected: true, nodeType: 1, closest: vi.fn<() => Element | null>(() => null) },
    composing: false,
    focus: vi.fn(),
    dispatch(transaction: Transaction) { this.state = transaction.state; },
  };
  return view;
}

function findBlock(text: string, snippet: string, kind?: Block['kind']) {
  const snapshot = parseSnapshot(text);
  const block = snapshot.blocks
    .filter(item => (!kind || item.kind === kind) && item.text.includes(snippet))
    .sort((a, b) => (a.to - a.from) - (b.to - b.from))[0];
  if (!block) throw new Error(`Missing block for ${snippet}`);
  return { snapshot, block };
}

describe('duplicateBlock and deleteBlock domain rules', () => {
  it.each([
    ['paragraph', 'Alpha\n\nBeta', 'Alpha', 'Alpha\n\nAlpha\n\nBeta', 'Beta'],
    ['heading', '# Title\n\nBody', '# Title', '# Title\n\n# Title\n\nBody', 'Body'],
    ['quote', '> Quote\n> line\n\nAfter', '> Quote', '> Quote\n> line\n\n> Quote\n> line\n\nAfter', 'After'],
    ['callout', '> [!note]\n> Note\n\nAfter', '> [!note]', '> [!note]\n> Note\n\n> [!note]\n> Note\n\nAfter', 'After'],
    ['code', '```ts\nconst x = 1;\n```\n\nAfter', 'const x = 1', '```ts\nconst x = 1;\n```\n\n```ts\nconst x = 1;\n```\n\nAfter', 'After'],
  ] as const)('duplicates and deletes top-level %s cleanly', (_label, text, snippet, duplicated, deleted) => {
    const { snapshot, block } = findBlock(text, snippet);
    const dupPlan = duplicateBlock(snapshot, block);
    expect(applyEdits(text, dupPlan.edits)).toBe(duplicated);
    expect(dupPlan.cursor).toBe(block.to + 2);

    const delPlan = deleteBlock(snapshot, block);
    expect(applyEdits(text, delPlan.edits)).toBe(deleted);
    expect(delPlan.cursor).toBe(0);
  });

  it('duplicates and deletes middle and last root blocks and preserves frontmatter', () => {
    const text = '---\ntitle: Demo\n---\n\nFirst\n\nMiddle\n\nLast';
    const mid = findBlock(text, 'Middle');
    expect(applyEdits(text, duplicateBlock(mid.snapshot, mid.block).edits)).toBe('---\ntitle: Demo\n---\n\nFirst\n\nMiddle\n\nMiddle\n\nLast');
    expect(applyEdits(text, deleteBlock(mid.snapshot, mid.block).edits)).toBe('---\ntitle: Demo\n---\n\nFirst\n\nLast');

    const last = findBlock(text, 'Last');
    expect(applyEdits(text, duplicateBlock(last.snapshot, last.block).edits)).toBe('---\ntitle: Demo\n---\n\nFirst\n\nMiddle\n\nLast\n\nLast');
    const delLast = deleteBlock(last.snapshot, last.block);
    expect(applyEdits(text, delLast.edits)).toBe('---\ntitle: Demo\n---\n\nFirst\n\nMiddle');
    expect(delLast.cursor).toBe(text.indexOf('Middle') + 'Middle'.length);
  });

  it('deletes the sole body block and strips surrounding body whitespace while preserving frontmatter', () => {
    const plain = '\n\n  \nOnly\n\n';
    const plainTarget = findBlock(plain, 'Only');
    const plainPlan = deleteBlock(plainTarget.snapshot, plainTarget.block);
    expect(applyEdits(plain, plainPlan.edits)).toBe('');
    expect(plainPlan.cursor).toBe(0);

    const withFm = '---\ntitle: Test\n---\n\n\nOnly\n\n';
    const fmTarget = findBlock(withFm, 'Only');
    const fmPlan = deleteBlock(fmTarget.snapshot, fmTarget.block);
    expect(applyEdits(withFm, fmPlan.edits)).toBe('---\ntitle: Test\n---\n');
    expect(fmPlan.cursor).toBe(fmTarget.snapshot.frontmatterEnd);
  });

  it('duplicates and deletes unordered, task, and nested subtrees', () => {
    const text = '- [ ] parent\n  - child\n    - grandchild\n- sibling';
    const { snapshot, block } = findBlock(text, 'parent', 'list-item');
    expect(applyEdits(text, duplicateBlock(snapshot, block).edits)).toBe(
      '- [ ] parent\n  - child\n    - grandchild\n- [ ] parent\n  - child\n    - grandchild\n- sibling',
    );
    expect(applyEdits(text, deleteBlock(snapshot, block).edits)).toBe('- sibling');
  });

  it('deletes a single-item top-level list with its attached ^list-id cleanly', () => {
    const text = 'Before\n\n- only\n\n^list-id\n\nAfter';
    const { snapshot, block } = findBlock(text, '- only', 'list-item');
    const view = viewFor(text, block.from);
    const target = targetFor(view as unknown as EditorView, block, snapshot)!;
    const plan = deleteBlock(snapshot, block);
    expect(dispatchPlan(view as unknown as EditorView, target, plan)).toBe('applied');
    expect(view.state.doc.toString()).toBe('Before\n\nAfter');
    expect(parseSnapshot(view.state.doc.toString()).ids).toHaveLength(0);
  });

  it('deletes a single-item nested sublist without touching sibling child quotes or code blocks', () => {
    const quoteFirst = '- parent\n\n  > child quote\n  - only child';
    const qTarget = findBlock(quoteFirst, 'only child', 'list-item');
    expect(applyEdits(quoteFirst, deleteBlock(qTarget.snapshot, qTarget.block).edits)).toBe('- parent\n\n  > child quote');

    const codeFirst = '- parent\n  ```ts\n  const a = 1;\n  ```\n\n  - only child';
    const cTarget = findBlock(codeFirst, 'only child', 'list-item');
    expect(applyEdits(codeFirst, deleteBlock(cTarget.snapshot, cTarget.block).edits)).toBe('- parent\n  ```ts\n  const a = 1;\n  ```');

    // Sole nested list item sandwiched between two sibling callouts must not merge them.
    const betweenCallouts = '- parent\n\n  > [!note]\n  > first\n\n  - only child\n  > [!tip]\n  > second';
    const bView = viewFor(betweenCallouts, betweenCallouts.indexOf('only child'));
    const bSnap = parseSnapshot(betweenCallouts);
    const bItem = bSnap.blocks.find(b => b.kind === 'list-item' && b.text.includes('only child'))!;
    expect(dispatchPlan(bView as unknown as EditorView, targetFor(bView as unknown as EditorView, bItem, bSnap)!, deleteBlock(bSnap, bItem))).toBe('applied');
    expect(bView.state.doc.toString()).toBe('- parent\n\n  > [!note]\n  > first\n\n  > [!tip]\n  > second');

    // A forged plan that swallows the blank line and merges the two callouts is rejected.
    const badView = viewFor(betweenCallouts, betweenCallouts.indexOf('only child'));
    const forgedPlan = { edits: [{ from: betweenCallouts.indexOf('\n\n  - only child'), to: betweenCallouts.indexOf('\n  > [!tip]'), insert: '' }], cursor: 0, op: 'delete' as const };
    expect(() => dispatchPlan(badView as unknown as EditorView, targetFor(badView as unknown as EditorView, bItem, bSnap)!, forgedPlan)).toThrow('unsafe');
  });

  it('deletes the middle item of an ordered list and renumbers cleanly', () => {
    const text = '1. Alpha\n2. Bravo\n3. Charlie';
    const view = viewFor(text, text.indexOf('Bravo'));
    const snap = parseSnapshot(text);
    const middle = snap.blocks.find(b => b.kind === 'list-item' && b.text.includes('Bravo'))!;
    expect(dispatchPlan(view as unknown as EditorView, targetFor(view as unknown as EditorView, middle, snap)!, deleteBlock(snap, middle))).toBe('applied');
    expect(view.state.doc.toString()).toBe('1. Alpha\n2. Charlie');
    expect(view.state.selection.main.head).toBe('1. Alpha\n'.length);
  });

  it('deletes a root block directly adjacent to two paragraphs without merging them', () => {
    const headingBetween = 'Intro\n# Heading\nOutro';
    const hView = viewFor(headingBetween, headingBetween.indexOf('# Heading'));
    const hSnap = parseSnapshot(headingBetween);
    const heading = hSnap.roots[1]!;
    expect(dispatchPlan(hView as unknown as EditorView, targetFor(hView as unknown as EditorView, heading, hSnap)!, deleteBlock(hSnap, heading))).toBe('applied');
    expect(hView.state.doc.toString()).toBe('Intro\n\nOutro');

    const listBetween = 'Intro\n- only\n\nOutro';
    const lView = viewFor(listBetween, listBetween.indexOf('- only'));
    const lSnap = parseSnapshot(listBetween);
    const listItem = lSnap.blocks.find(b => b.kind === 'list-item')!;
    expect(dispatchPlan(lView as unknown as EditorView, targetFor(lView as unknown as EditorView, listItem, lSnap)!, deleteBlock(lSnap, listItem))).toBe('applied');
    expect(lView.state.doc.toString()).toBe('Intro\n\nOutro');
  });

  it('allows deleting after a thematic break in the middle of a note', () => {
    const text = 'Intro\n\n---\n\n# Target\n\nOutro';
    const { snapshot, block } = findBlock(text, '# Target');
    const view = viewFor(text, block.from);
    const target = targetFor(view as unknown as EditorView, block, snapshot)!;
    expect(deleteTargetReason(target)).toBeNull();
    expect(dispatchPlan(view as unknown as EditorView, target, deleteBlock(snapshot, block))).toBe('applied');
    expect(view.state.doc.toString()).toBe('Intro\n\n---\n\nOutro');
  });

  it.each(['---\nkey: value\n---\n\nOutro', '---\n\nOutro'])(
    'disables deleting the first block if the following thematic break would open frontmatter',
    suffix => {
      const text = '# Target\n\n' + suffix;
      const { snapshot, block } = findBlock(text, '# Target');
      const view = viewFor(text, block.from);
      const target = targetFor(view as unknown as EditorView, block, snapshot)!;
      expect(deleteTargetReason(target)).toBe('unsafe');
      expect(() => dispatchPlan(view as unknown as EditorView, target, deleteBlock(snapshot, block))).toThrow('unsafe');
      expect(view.state.doc.toString()).toBe(text);
    },
  );

  it('preflights a deep nested deletion without parsing unrelated items in its outer list', () => {
    const text = '1. outer\n   - intermediate\n\n     9) parent\n\n        > before\n        - only child\n        > after\n'
      + Array.from({ length: 400 }, (_, i) => `${i + 2}. unrelated item`).join('\n');
    const { snapshot, block } = findBlock(text, 'only child', 'list-item');
    expect(snapshot.roots).toHaveLength(1);
    const view = viewFor(text, block.from);
    const target = targetFor(view as unknown as EditorView, block, snapshot)!;
    const parse = vi.spyOn(markdownParser, 'parse');
    try {
      expect(deleteTargetReason(target)).toBeNull();
      expect(parse.mock.calls.every(([input]) => typeof input === 'string' && input.length < 200)).toBe(true);
    } finally { parse.mockRestore(); }
    expect(dispatchPlan(view as unknown as EditorView, target, deleteBlock(snapshot, block))).toBe('applied');
    expect(view.state.doc.toString()).toBe(text.replace('        - only child\n', '\n'));
  });

  it('refuses deleting a sole top-level list item when its parent list has an ambiguous list-level ID', () => {
    const text = 'Para ^shared\n\n- only\n\n^shared';
    const snap = parseSnapshot(text);
    const item = snap.blocks.find(b => b.kind === 'list-item')!;
    expect(deleteReason(item, snap)).toBe('unsupported');
    expect(() => deleteBlock(snap, item)).toThrow('unsupported');
  });

  it('uses candidate parsing to refuse list-merging deletes while allowing valid deletes after widened ordered lists', () => {
    const checkDelete = (text: string, block: Block, snap: ReturnType<typeof parseSnapshot>) => {
      const view = viewFor(text, block.from);
      return { view, target: targetFor(view as unknown as EditorView, block, snap)! };
    };

    const rootSame = '1. Before\n# Target\n1. After';
    const rSnap = parseSnapshot(rootSame);
    expect(deleteTargetReason(checkDelete(rootSame, rSnap.roots[1]!, rSnap).target)).toBe('unsafe');

    const nestedSame = '- parent\n  - sub A\n\n  1. only\n  - sub B';
    const nSnap = parseSnapshot(nestedSame);
    const only = nSnap.blocks.find(b => b.kind === 'list-item' && b.text.includes('only'))!;
    expect(deleteTargetReason(checkDelete(nestedSame, only, nSnap).target)).toBe('unsafe');

    const indentedDifferent = '- first\n# Target\n  + second';
    const iSnap = parseSnapshot(indentedDifferent);
    expect(deleteTargetReason(checkDelete(indentedDifferent, iSnap.roots[1]!, iSnap).target)).toBe('unsafe');

    const compactPeer = '- parent\n  - - sub A\n\n  1. only\n  - sub B';
    const cSnap = parseSnapshot(compactPeer);
    const cOnly = cSnap.blocks.find(b => b.kind === 'list-item' && b.text.includes('only'))!;
    expect(deleteTargetReason(checkDelete(compactPeer, cOnly, cSnap).target)).toBe('unsafe');

    // 10. Second requires 4 columns, so 3-space-indented ## Next remains a separate root heading.
    const widenedOrdered = '9. First\n10. Second\n# Target\n   ## Next';
    const wSnap = parseSnapshot(widenedOrdered);
    const wCtx = checkDelete(widenedOrdered, wSnap.roots[1]!, wSnap);
    expect(deleteTargetReason(wCtx.target)).toBeNull();
    expect(deleteTargetReason(wCtx.target)).toBeNull();
    expect(dispatchPlan(wCtx.view as unknown as EditorView, wCtx.target, deleteBlock(wSnap, wSnap.roots[1]!))).toBe('applied');
    expect(wCtx.view.state.doc.toString()).toBe('9. First\n10. Second\n\n   ## Next');

    const rootDiff = '- Before\n\n# Target\n\n* After';
    const dSnap = parseSnapshot(rootDiff);
    expect(deleteTargetReason(checkDelete(rootDiff, dSnap.roots[1]!, dSnap).target)).toBeNull();
    expect(applyEdits(rootDiff, deleteBlock(dSnap, dSnap.roots[1]!).edits)).toBe('- Before\n\n* After');
  });

  it('handles ordered list non-1 start, all-same numbering, and 9->10 / 10->9 renumbering', () => {
    const nonOne = '7) Alpha\n8) Beta';
    const a = findBlock(nonOne, 'Alpha', 'list-item');
    expect(applyEdits(nonOne, duplicateBlock(a.snapshot, a.block).edits)).toBe('7) Alpha\n8) Alpha\n9) Beta');
    expect(applyEdits(nonOne, deleteBlock(a.snapshot, a.block).edits)).toBe('7) Beta');

    const allSame = '1. Alpha\n1. Beta';
    const same = findBlock(allSame, 'Alpha', 'list-item');
    expect(applyEdits(allSame, duplicateBlock(same.snapshot, same.block).edits)).toBe('1. Alpha\n1. Alpha\n1. Beta');
    expect(applyEdits(allSame, deleteBlock(same.snapshot, same.block).edits)).toBe('1. Beta');
  });

  it('preserves sibling, child, and list-level IDs across ordered 9->10 carry and 10->9 borrow', () => {
    const carry = '8. first\n9. held ^keep\n10. last';
    const carryView = viewFor(carry, 3);
    const carrySnap = parseSnapshot(carry);
    const carryFirst = carrySnap.blocks.find(b => b.kind === 'list-item' && b.from === 0)!;
    const carryPlan = duplicateBlock(carrySnap, carryFirst);
    expect(dispatchPlan(carryView as unknown as EditorView, targetFor(carryView as unknown as EditorView, carryFirst, carrySnap)!, carryPlan)).toBe('applied');
    expect(carryView.state.doc.toString()).toBe('8. first\n9. first\n10. held ^keep\n11. last');
    const afterCarry = parseSnapshot(carryView.state.doc.toString());
    expect(afterCarry.blocks.find(b => b.ownId?.value === 'keep')?.text).toBe('10. held ^keep');

    const borrow = '9. first\n10. held ^keep\n11. last';
    const borrowView = viewFor(borrow, 3);
    const borrowSnap = parseSnapshot(borrow);
    const borrowFirst = borrowSnap.blocks.find(b => b.kind === 'list-item' && b.from === 0)!;
    const borrowPlan = deleteBlock(borrowSnap, borrowFirst);
    expect(dispatchPlan(borrowView as unknown as EditorView, targetFor(borrowView as unknown as EditorView, borrowFirst, borrowSnap)!, borrowPlan)).toBe('applied');
    expect(borrowView.state.doc.toString()).toBe('9. held ^keep\n10. last');
    const afterBorrow = parseSnapshot(borrowView.state.doc.toString());
    expect(afterBorrow.blocks.find(b => b.ownId?.value === 'keep')?.text).toBe('9. held ^keep');

    const nestedAndListId = '9. first ^gone\n10. parent\n    - child ^child\n\n^list-id';
    const nlView = viewFor(nestedAndListId, 3);
    const nlSnap = parseSnapshot(nestedAndListId);
    const nlFirst = nlSnap.blocks.find(b => b.kind === 'list-item' && b.from === 0)!;
    expect(dispatchPlan(nlView as unknown as EditorView, targetFor(nlView as unknown as EditorView, nlFirst, nlSnap)!, deleteBlock(nlSnap, nlFirst))).toBe('applied');
    expect(nlView.state.doc.toString()).toBe('9. parent\n   - child ^child\n\n^list-id');
    const afterNl = parseSnapshot(nlView.state.doc.toString());
    expect(afterNl.blocks.find(b => b.ownId?.value === 'child')?.kind).toBe('list-item');
    expect(afterNl.roots[0]?.ownId?.value).toBe('list-id');
  });

  it('refuses duplicating blocks with IDs and protects ambiguous/protected blocks', () => {
    const withId = findBlock('Alpha ^id', 'Alpha');
    expect(duplicateReason(withId.block)).toBe('duplicateHasIds');
    expect(() => duplicateBlock(withId.snapshot, withId.block)).toThrow('duplicateHasIds');
    expect(deleteReason(withId.block)).toBeNull();

    const dup = parseSnapshot('a ^same\n\nb ^same');
    expect(duplicateReason(dup.roots[0]!)).toBe('unsupported');
    expect(deleteReason(dup.roots[0]!)).toBe('unsupported');

    const table = parseSnapshot('| a | b |\n|---|---|\n| 1 | 2 |');
    expect(duplicateReason(table.roots[0]!)).toBe('unsupported');
    expect(deleteReason(table.roots[0]!)).toBe('unsupported');
    expect(atPosition(table, 2)).toBeNull();
  });

  it('isolates undo/redo between keyboard edits and preserves CRLF line endings', () => {
    const crlf = '---\r\ntitle: CRLF\r\n---\r\n\r\nAlpha\r\n\r\nBeta';
    const view = viewFor(crlf);
    const alphaEnd = view.state.doc.toString().indexOf('Alpha') + 'Alpha'.length;
    view.dispatch(view.state.update({ changes: { from: alphaEnd, insert: '!' }, selection: { anchor: alphaEnd - 5 } }));
    const before = view.state.doc.toString();
    const snap1 = parseSnapshot(before);
    const block1 = snap1.roots[0]!;
    expect(dispatchPlan(view as unknown as EditorView, targetFor(view as unknown as EditorView, block1, snap1)!, duplicateBlock(snap1, block1))).toBe('applied');
    const afterDup = view.state.doc.toString();
    expect(afterDup).toBe('---\ntitle: CRLF\n---\n\nAlpha!\n\nAlpha!\n\nBeta');
    view.dispatch(view.state.update({ changes: { from: view.state.doc.length, insert: '?' } }));

    expect(undo({ state: view.state, dispatch: tr => view.dispatch(tr) })).toBe(true);
    expect(view.state.doc.toString()).toBe(afterDup);
    expect(undo({ state: view.state, dispatch: tr => view.dispatch(tr) })).toBe(true);
    expect(view.state.doc.toString()).toBe(before);
    expect(redo({ state: view.state, dispatch: tr => view.dispatch(tr) })).toBe(true);
    expect(view.state.doc.toString()).toBe(afterDup);
  });
});
