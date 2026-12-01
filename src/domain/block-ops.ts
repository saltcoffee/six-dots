import { actionable, BlockError, siblingBlocks } from './block';
import type { Block, Piece, Plan, Reason, Snapshot } from './block';
import { lineEdits, numberingStart, renumberBlock, sameNumbering } from './list-numbering';

/** Return the refusal reason for duplicating `block`, or null if eligible. */
export function duplicateReason(block: Block): Reason | null {
  if (!actionable(block)) return 'unsupported';
  if (block.hasIds || block.ambiguousIds) return 'duplicateHasIds';
  return null;
}

/** Plan an in-place duplication of `block` directly below the original. */
export function duplicateBlock(snapshot: Snapshot, block: Block): Plan {
  const reason = duplicateReason(block);
  if (reason) throw new BlockError(reason);
  if (block.group === 'root') {
    if (block.from < snapshot.frontmatterEnd) throw new BlockError('unsafe');
    return { edits: [{ from: block.to, to: block.to, insert: '\n\n' + block.text }], cursor: block.to + 2, op: 'duplicate' };
  }
  const siblings = siblingBlocks(snapshot, block);
  const index = siblings.indexOf(block);
  if (index < 0) throw new BlockError('unsafe');
  const gap = index + 1 < siblings.length ? snapshot.text.slice(block.to, siblings[index + 1]!.from)
    : index > 0 ? snapshot.text.slice(siblings[index - 1]!.to, block.from) : '\n';
  if (block.marker?.number == null) {
    return { edits: [{ from: block.to, to: block.to, insert: gap + block.text }], cursor: block.to + gap.length, op: 'duplicate' };
  }
  if (siblings.some(item => item.marker?.number == null)) throw new BlockError('unsafe');
  const start = numberingStart(siblings);
  const allSame = start !== null && sameNumbering(siblings, start);
  const entries = [
    ...siblings.slice(0, index + 1).map(item => ({ item, isCopy: false })),
    { item: block, isCopy: true },
    ...siblings.slice(index + 1).map(item => ({ item, isCopy: false })),
  ];
  const preservedItems: Piece[] = [];
  let replacement = '', offset = siblings[0]!.from, cursor = siblings[0]!.from;
  for (let i = 0; i < entries.length; i++) {
    if (i > 0) {
      const sep = i <= index ? snapshot.text.slice(siblings[i - 1]!.to, siblings[i]!.from)
        : i === index + 1 ? gap
        : snapshot.text.slice(siblings[i - 2]!.to, siblings[i - 1]!.from);
      replacement += sep;
      offset += sep.length;
    }
    const entry = entries[i]!;
    const number = start === null ? null : allSame ? start : start + i;
    const text = number === null ? entry.item.text : renumberBlock(entry.item, number);
    if (entry.isCopy) {
      cursor = offset;
    } else {
      const edits = number === null ? undefined : lineEdits(entry.item.text, text);
      preservedItems.push({ before: { from: entry.item.from, to: entry.item.to }, after: { from: offset, to: offset + text.length }, ...(edits ? { edits } : {}) });
    }
    replacement += text;
    offset += text.length;
  }
  return { edits: [{ from: siblings[0]!.from, to: siblings.at(-1)!.to, insert: replacement }], cursor, op: 'duplicate', preservedItems };
}

/** Return the refusal reason for deleting `block`, or null if eligible. */
export function deleteReason(block: Block, snapshot?: Snapshot): Reason | null {
  if (!actionable(block)) return 'unsupported';
  if (block.group !== 'root' && (block.parentFrom ?? null) === null && snapshot) {
    if (siblingBlocks(snapshot, block).length === 1) {
      const parentList = snapshot.roots.find(root => root.kind === 'list' && root.from <= block.from && block.to <= root.to);
      if (parentList?.ambiguousIds) return 'unsupported';
    }
  }
  return null;
}

function deleteRootSpan(snapshot: Snapshot, root: Block): Plan {
  const index = snapshot.roots.indexOf(root);
  if (index < 0) throw new BlockError('unsafe');
  const next = snapshot.roots[index + 1], prev = snapshot.roots[index - 1];
  let from: number, to: number, insert = '', cursor: number;
  if (next && prev) {
    const prevGap = snapshot.text.slice(prev.to, root.from);
    const nl = prevGap.match(/\n/g)?.length ?? 0;
    insert = nl < 2 ? '\n'.repeat(2 - nl) : '';
    from = root.from; to = next.from; cursor = root.from + insert.length;
  } else if (next) {
    from = root.from; to = next.from; cursor = root.from;
  } else if (prev) {
    from = prev.to; to = root.to; cursor = prev.to;
  } else {
    const beforeGap = snapshot.text.slice(snapshot.frontmatterEnd, root.from);
    const afterGap = snapshot.text.slice(root.to);
    if (/[^\s]/.test(beforeGap) || /[^\s]/.test(afterGap)) throw new BlockError('unsafe');
    from = snapshot.frontmatterEnd; to = snapshot.text.length; cursor = snapshot.frontmatterEnd;
  }
  if (from < snapshot.frontmatterEnd) throw new BlockError('unsafe');
  return { edits: [{ from, to, insert }], cursor, op: 'delete' };
}

/** Plan deletion of `block`, cleaning separator gaps and renumbering ordered siblings. */
export function deleteBlock(snapshot: Snapshot, block: Block): Plan {
  const reason = deleteReason(block, snapshot);
  if (reason) throw new BlockError(reason);
  if (block.group === 'root') return deleteRootSpan(snapshot, block);
  const siblings = siblingBlocks(snapshot, block);
  const index = siblings.indexOf(block);
  if (index < 0) throw new BlockError('unsafe');
  if (siblings.length === 1) {
    if ((block.parentFrom ?? null) === null) {
      const parentList = snapshot.roots.find(root => root.kind === 'list' && root.from <= block.from && block.to <= root.to);
      if (!parentList || parentList.ambiguousIds) throw new BlockError('unsafe');
      return deleteRootSpan(snapshot, parentList);
    }
    const parent = snapshot.blocks.find(item => item.kind === 'list-item' && item.from <= block.parentFrom! && block.parentFrom! <= item.to);
    let minCut = block.parentFrom!;
    while (minCut < block.from && /\s/.test(snapshot.text[minCut] ?? '')) minCut++;
    if (minCut < block.from) minCut++;
    let cutFrom = block.from;
    while (cutFrom > minCut) {
      const lineBreak = snapshot.text[cutFrom - 1] === '\n' ? (cutFrom >= 2 && snapshot.text[cutFrom - 2] === '\r' ? 2 : 1) : 0;
      if (!lineBreak) break;
      const prevLineEnd = cutFrom - lineBreak;
      const prevLineStart = Math.max(minCut, snapshot.text.lastIndexOf('\n', prevLineEnd - 1) + 1);
      cutFrom = prevLineEnd;
      if (/[^\s]/.test(snapshot.text.slice(prevLineStart, prevLineEnd))) break;
    }
    if (parent && block.to < parent.to) {
      let scan = block.to;
      while (scan < parent.to && /[ \t\r\n]/.test(snapshot.text[scan] ?? '')) scan++;
      const afterLineStart = snapshot.text.lastIndexOf('\n', scan - 1) + 1;
      if (afterLineStart >= block.to) {
        return { edits: [{ from: cutFrom, to: afterLineStart, insert: '\n\n' }], cursor: cutFrom + 2, op: 'delete' };
      }
    }
    return { edits: [{ from: cutFrom, to: block.to, insert: '' }], cursor: cutFrom, op: 'delete' };
  }
  if (block.marker?.number == null) {
    if (index + 1 < siblings.length) {
      return { edits: [{ from: block.from, to: siblings[index + 1]!.from, insert: '' }], cursor: block.from, op: 'delete' };
    }
    const prev = siblings[index - 1]!;
    return { edits: [{ from: prev.to, to: block.to, insert: '' }], cursor: prev.to, op: 'delete' };
  }
  if (siblings.some(item => item.marker?.number == null)) throw new BlockError('unsafe');
  const start = numberingStart(siblings);
  const allSame = start !== null && sameNumbering(siblings, start);
  const remaining = siblings.filter((_, i) => i !== index);
  const preservedItems: Piece[] = [];
  let replacement = '', offset = siblings[0]!.from, cursor = siblings[0]!.from;
  for (let j = 0; j < remaining.length; j++) {
    if (j > 0) {
      const sep = j <= index
        ? snapshot.text.slice(siblings[j - 1]!.to, siblings[j]!.from)
        : snapshot.text.slice(siblings[j]!.to, siblings[j + 1]!.from);
      replacement += sep;
      offset += sep.length;
    }
    const item = remaining[j]!;
    const number = start === null ? null : allSame ? start : start + j;
    const text = number === null ? item.text : renumberBlock(item, number);
    const edits = number === null ? undefined : lineEdits(item.text, text);
    preservedItems.push({ before: { from: item.from, to: item.to }, after: { from: offset, to: offset + text.length }, ...(edits ? { edits } : {}) });
    if (index < siblings.length - 1 && j === index) cursor = offset;
    replacement += text;
    offset += text.length;
    if (index === siblings.length - 1 && j === remaining.length - 1) cursor = offset;
  }
  return { edits: [{ from: siblings[0]!.from, to: siblings.at(-1)!.to, insert: replacement }], cursor, op: 'delete', preservedItems };
}
