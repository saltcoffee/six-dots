import { ChangeSet, EditorSelection } from '@codemirror/state';
import { isolateHistory } from '@codemirror/commands';
import type { EditorView } from '@codemirror/view';
import { applyEdits, BlockError, siblingBlocks } from '../domain/block';
import type { Block, Format, Piece, Plan, Reason, Snapshot } from '../domain/block';
import { deleteBlock, deleteReason } from '../domain/block-ops';
import { descendantCount } from '../domain/block-range';
import { conversionReason, splitSimpleCallout } from '../domain/convert';
import type { CommitResult } from '../application/extraction';
import { hasFrontmatterOpening, listItemChildren, listItemVerbatimInlines, parseSnapshot, plainParagraphs, quoteSignatures, sameVerbatimInlines, verbatimInlineContents } from './markdown';
import { targetValid } from './context';
import type { Target } from './context';

function validateOtherRoots(snapshot: Snapshot, changes: ChangeSet, candidate: Snapshot, skipIndex: number, delta: number): void {
  for (const [i, original] of snapshot.roots.entries()) {
    if (i === skipIndex) continue;
    const root = candidate.roots[i < skipIndex ? i : i + delta];
    if (root?.kind !== original.kind || root.from !== changes.mapPos(original.from, 1) || root.to !== changes.mapPos(original.to, -1)
      || root.ownId?.value !== original.ownId?.value || root.ambiguousIds !== original.ambiguousIds) throw new BlockError('unsafe');
  }
}

function validateUnquote(target: Target, plan: Plan, changes: ChangeSet, candidate: Snapshot): void {
  const { block, snapshot } = target;
  const [edit] = plan.edits;
  const index = snapshot.roots.indexOf(block);
  if (index < 0 || plan.edits.length !== 1 || edit?.from !== block.from || edit.to !== block.to) throw new BlockError('unsafe');
  const reason = conversionReason(block, 'paragraph', snapshot);
  if (reason) throw new BlockError(reason);
  const quoteBody = block.kind === 'callout' ? splitSimpleCallout(block.text)?.body : block.text;
  if (!quoteBody) throw new BlockError('calloutHeader');
  const signatures = quoteSignatures(quoteBody);
  if (!signatures) throw new BlockError('simpleQuoteOnly');
  const paragraphs = plainParagraphs(edit.insert, plan.quoteEscapes);
  if (!paragraphs || paragraphs.length !== signatures.length || paragraphs.some((signature, i) => signature !== signatures[i])) throw new BlockError('unsafe');
  if (candidate.roots.length !== snapshot.roots.length - 1 + paragraphs.length) throw new BlockError('unsafe');
  if (candidate.roots.slice(index, index + paragraphs.length).some(root => root.kind !== 'paragraph' || root.from < edit.from || root.to > edit.from + edit.insert.length)) throw new BlockError('unsafe');
  validateOtherRoots(snapshot, changes, candidate, index, paragraphs.length - 1);
  if (candidate.ids.length !== snapshot.ids.length || snapshot.ids.some((id, i) => {
    const next = candidate.ids[i];
    return next?.value !== id.value || next.from !== changes.mapPos(id.from, 1) || next.to !== changes.mapPos(id.to, -1);
  })) throw new BlockError('unsafe');
}

function validateCalloutToQuote(target: Target, changes: ChangeSet, candidate: Snapshot, cursor: number): void {
  const { block, snapshot } = target;
  const reason = conversionReason(block, 'quote', snapshot);
  if (reason) throw new BlockError(reason);
  const index = snapshot.roots.indexOf(block);
  if (index < 0 || candidate.roots.length !== snapshot.roots.length) throw new BlockError('unsafe');
  const result = candidate.roots[index];
  if (result?.kind !== 'quote' || cursor < result.from || cursor > result.contentTo) throw new BlockError('unsafe');
  validateOtherRoots(snapshot, changes, candidate, index, 0);
}

function validateListItemToParagraph(target: Target, changes: ChangeSet, candidate: Snapshot, cursor: number): void {
  const { block, snapshot } = target;
  const reason = conversionReason(block, 'paragraph', snapshot);
  if (reason) throw new BlockError(reason);
  const parentList = snapshot.roots.find(root => root.kind === 'list' && root.from <= block.from && block.to <= root.to);
  const listIndex = parentList ? snapshot.roots.indexOf(parentList) : -1;
  if (listIndex < 0) throw new BlockError('unsafe');
  const siblings = siblingBlocks(snapshot, block);
  const itemIndex = siblings.indexOf(block);
  if (itemIndex < 0) throw new BlockError('unsafe');
  const deltaRoots = siblings.length === 1 ? 0 : (itemIndex === 0 || itemIndex === siblings.length - 1) ? 1 : 2;
  if (candidate.roots.length !== snapshot.roots.length + deltaRoots) throw new BlockError('unsafe');
  const result = candidate.roots.find(root => root.kind === 'paragraph' && root.group === 'root' && root.from <= cursor && cursor <= root.contentTo);
  if (!result) throw new BlockError('unsafe');
  if (!sameVerbatimInlines(listItemVerbatimInlines(block), verbatimInlineContents(result.text))) throw new BlockError('unsafe');
  if (siblings.length === 1) {
    if (candidate.roots[listIndex] !== result) throw new BlockError('unsafe');
  } else if (itemIndex === 0) {
    if (candidate.roots[listIndex] !== result || candidate.roots[listIndex + 1]?.kind !== 'list') throw new BlockError('unsafe');
  } else if (itemIndex === siblings.length - 1) {
    if (candidate.roots[listIndex]?.kind !== 'list' || candidate.roots[listIndex + 1] !== result) throw new BlockError('unsafe');
  } else {
    if (candidate.roots[listIndex]?.kind !== 'list' || candidate.roots[listIndex + 1] !== result || candidate.roots[listIndex + 2]?.kind !== 'list') {
      throw new BlockError('unsafe');
    }
  }
  validateOtherRoots(snapshot, changes, candidate, listIndex, deltaRoots);
}

function buildMapper(plan: Plan, changes: ChangeSet) {
  const localCache = new Map<Piece, ChangeSet>();
  const [edit] = plan.edits;
  return (pos: number, assoc: -1 | 1, outer = false): number => {
    if (!plan.preservedItems) return changes.mapPos(pos, assoc);
    if (!edit || plan.edits.length !== 1) throw new BlockError('unsafe');
    if (outer || pos < edit.from || pos > edit.to) return changes.mapPos(pos, assoc);
    const piece = plan.preservedItems.find(item => item.before.from <= pos && pos <= item.before.to);
    if (!piece) throw new BlockError('unsafe');
    if (!piece.edits?.length) return piece.after.from + (pos - piece.before.from);
    let local = localCache.get(piece);
    if (!local) {
      local = ChangeSet.of([...piece.edits], piece.before.to - piece.before.from);
      localCache.set(piece, local);
    }
    return piece.after.from + local.mapPos(pos - piece.before.from, assoc);
  };
}

function listParent(snapshot: Snapshot, block: Block): Block | undefined {
  if (block.parentFrom == null) return undefined;
  const from = snapshot.text.lastIndexOf('\n', block.parentFrom - 1) + 1;
  return snapshot.blocks.find(item => item.kind === 'list-item' && item.from === from);
}

function validateBlockOp(target: Target, plan: Plan, changes: ChangeSet, candidate: Snapshot, cursor: number): void {
  const { block, snapshot } = target;
  const mapPos = buildMapper(plan, changes);
  const [edit] = plan.edits;
  if (!edit || plan.edits.length !== 1) throw new BlockError('unsafe');
  if (plan.op === 'duplicate') {
    if (block.hasIds || block.ambiguousIds) throw new BlockError('duplicateHasIds');
    if (candidate.ids.length !== snapshot.ids.length || snapshot.ids.some((id, i) => {
      const next = candidate.ids[i];
      return !next || next.value !== id.value || next.from !== mapPos(id.from, 1) || next.to !== mapPos(id.to, -1);
    })) throw new BlockError('unsafe');
    for (const owner of snapshot.blocks.filter(item => item.ownId && !item.ambiguousIds)) {
      const outer = owner.kind === 'list' || owner.from < edit.from || owner.to > edit.to;
      const after = candidate.blocks.find(item => item.ownId?.value === owner.ownId?.value);
      if (!after || after.ambiguousIds || after.kind !== owner.kind || after.from !== mapPos(owner.from, -1, outer)) {
        throw new BlockError('unsafe');
      }
    }
    if (block.group === 'root') {
      const index = snapshot.roots.indexOf(block);
      if (index < 0 || candidate.roots.length !== snapshot.roots.length + 1) throw new BlockError('unsafe');
      const copy = candidate.roots[index + 1];
      if (candidate.roots[index]?.kind !== block.kind || copy?.kind !== block.kind || cursor < copy.from || cursor > copy.contentTo) {
        throw new BlockError('unsafe');
      }
    } else {
      if (candidate.roots.length !== snapshot.roots.length) throw new BlockError('unsafe');
      const desc = descendantCount(snapshot, block);
      const beforeItems = snapshot.blocks.filter(item => item.kind === 'list-item').length;
      const afterItems = candidate.blocks.filter(item => item.kind === 'list-item').length;
      if (afterItems !== beforeItems + 1 + desc) throw new BlockError('unsafe');
      if (!candidate.blocks.some(item => item.kind === 'list-item' && item.from <= cursor && cursor <= item.contentTo)) {
        throw new BlockError('unsafe');
      }
    }
    return;
  }
  const removedSpan = plan.preservedItems ? { from: block.from, to: block.to } : { from: edit.from, to: edit.to };
  const expectedIds = snapshot.ids.filter(id => !(removedSpan.from <= id.from && id.to <= removedSpan.to));
  if (candidate.ids.length !== expectedIds.length || expectedIds.some((id, i) => {
    const next = candidate.ids[i];
    return !next || next.value !== id.value || next.from !== mapPos(id.from, 1) || next.to !== mapPos(id.to, -1);
  })) throw new BlockError('unsafe');
  for (const owner of snapshot.blocks.filter(item => item.ownId && !item.ambiguousIds)) {
    if (removedSpan.from <= owner.ownId!.from && owner.ownId!.to <= removedSpan.to) continue;
    const outer = owner.kind === 'list' || owner.from < edit.from || owner.to > edit.to;
    const after = candidate.blocks.find(item => item.ownId?.value === owner.ownId?.value);
    if (!after || after.ambiguousIds || after.kind !== owner.kind || after.from !== mapPos(owner.from, -1, outer)) {
      throw new BlockError('unsafe');
    }
  }
  const siblings = block.group === 'root' ? [] : siblingBlocks(snapshot, block);
  const isRootDelete = block.group === 'root' || (siblings.length === 1 && (block.parentFrom ?? null) === null);
  if (isRootDelete) {
    if (block.group !== 'root') {
      const parentList = snapshot.roots.find(root => root.kind === 'list' && root.from <= block.from && block.to <= root.to);
      if (!parentList || parentList.ambiguousIds) throw new BlockError('unsafe');
    }
    if (candidate.roots.length !== snapshot.roots.length - 1) throw new BlockError('unsafe');
    if (snapshot.roots.length === 1 && (candidate.text !== snapshot.text.slice(0, snapshot.frontmatterEnd) || cursor !== snapshot.frontmatterEnd)) {
      throw new BlockError('unsafe');
    }
  } else {
    if (candidate.roots.length !== snapshot.roots.length) throw new BlockError('unsafe');
    const desc = descendantCount(snapshot, block);
    const beforeItems = snapshot.blocks.filter(item => item.kind === 'list-item').length;
    const afterItems = candidate.blocks.filter(item => item.kind === 'list-item').length;
    if (afterItems !== beforeItems - (1 + desc)) throw new BlockError('unsafe');
    if (block.parentFrom != null) {
      const parent = listParent(snapshot, block);
      const enclosing = snapshot.roots.find(root => root.from <= block.from && block.to <= root.to);
      if (!parent || !enclosing) throw new BlockError('unsafe');
      const rootIndex = snapshot.roots.indexOf(enclosing);
      const afterRoot = candidate.roots[rootIndex];
      if (!afterRoot) throw new BlockError('unsafe');
      const beforeChildren = listItemChildren(enclosing.text, parent.from - enclosing.from);
      const afterChildren = listItemChildren(afterRoot.text, mapPos(parent.from, -1, true) - afterRoot.from);
      if (!beforeChildren || !afterChildren) throw new BlockError('unsafe');
      const expected = siblings.length === 1
        ? beforeChildren.filter(child => !(child.from <= block.from - enclosing.from && block.to - enclosing.from <= child.to)).map(child => child.name)
        : beforeChildren.map(child => child.name);
      if (afterChildren.length !== expected.length || afterChildren.some((child, i) => child.name !== expected[i])) {
        throw new BlockError('unsafe');
      }
    }
  }
}

export function validateCandidate(target: Target, plan: Plan, changes: ChangeSet, candidate: Snapshot, format?: Format): void {
    const text = candidate.text;
    if (candidate.frontmatterEnd !== target.snapshot.frontmatterEnd
      || text.slice(0, candidate.frontmatterEnd) !== target.snapshot.text.slice(0, target.snapshot.frontmatterEnd)) throw new BlockError('unsafe');
    const cursor = Math.min(plan.cursor, text.length);
    if (plan.op === 'duplicate' || plan.op === 'delete') {
      validateBlockOp(target, plan, changes, candidate, cursor);
      return;
    }
    if (format === 'paragraph' && (target.block.kind === 'quote' || target.block.kind === 'callout')) {
      validateUnquote(target, plan, changes, candidate);
    } else if (format === 'quote' && target.block.kind === 'callout') {
      validateCalloutToQuote(target, changes, candidate, cursor);
    } else if (format === 'paragraph' && target.block.kind === 'list-item') {
      validateListItemToParagraph(target, changes, candidate, cursor);
    } else if (format) {
      const kind = format.startsWith('h') ? 'heading' : format.startsWith('callout:') ? 'callout' : format === 'bullet' || format === 'task' ? 'list-item' : format;
      // A single-item list and its item can have identical spans. Validate the expected family.
      const result = candidate.blocks.find(block => block.kind === kind && block.from <= cursor && cursor <= block.contentTo);
      if (result?.kind !== kind) throw new BlockError('unsafe');
      if ((format === 'task' || format === 'bullet') && (!result.marker?.textRange || (format === 'task') !== (result.marker.task !== null))) throw new BlockError('unsafe');
    } else {
      // Reordering cannot change root structure or silently merge adjacent containers.
      const sorted = (values: readonly string[]) => [...values].sort().join('|');
      if (sorted(candidate.roots.map(block => block.kind)) !== sorted(target.snapshot.roots.map(block => block.kind))) {
        // Creating an ID may add a separately parsed native ID line, which the resolver attaches.
        if (!plan.edits.every(edit => edit.from === edit.to && /^\s*\^[A-Za-z0-9-]+$/.test(edit.insert))) throw new BlockError('unsafe');
      }
    }
    if (plan.createdId) {
      const owner = candidate.blocks.find(block => block.ownId?.value === plan.createdId && block.kind === target.block.kind && block.from === changes.mapPos(target.block.from, -1));
      if (!owner || owner.ambiguousIds) throw new BlockError('unsafe');
    }
    if (format || plan.createdId) {
      for (const owner of target.snapshot.blocks.filter(block => block.ownId && !block.ambiguousIds)) {
        const after = candidate.blocks.find(block => block.ownId?.value === owner.ownId?.value);
        if (!after || after.kind !== owner.kind || after.from !== changes.mapPos(owner.from, -1)) throw new BlockError('unsafe');
      }
    }
}

const deleteReasonCache = new WeakMap<Snapshot, Map<Block, Reason | null>>();

function listAncestorPrefix(snapshot: Snapshot, block: Block): string | null {
  let prefix = '';
  for (let item = block; item.parentFrom != null;) {
    const parent = listParent(snapshot, item);
    if (!parent?.marker) return null;
    const { indent, marker, spacing } = parent.marker;
    // Recreate the ancestor indentation and list kinds without their contents.
    prefix = `${indent}${marker}${spacing || ' '}item\n\n${prefix}`;
    item = parent;
  }
  return prefix;
}

function computeDeleteTargetReason(target: Target): Reason | null {
  const { block, snapshot } = target;
  const reason = deleteReason(block, snapshot);
  if (reason) return reason;
  let plan: Plan;
  try { plan = deleteBlock(snapshot, block); }
  catch (error) { return error instanceof BlockError ? error.reason : 'unsafe'; }
  const [edit] = plan.edits;
  if (!edit || plan.edits.length !== 1) return 'unsafe';
  const siblings = block.group === 'root' ? [] : siblingBlocks(snapshot, block);
  const isRootDelete = block.group === 'root' || (siblings.length === 1 && (block.parentFrom ?? null) === null);
  if (isRootDelete) {
    const root = block.group === 'root' ? block : snapshot.roots.find(r => r.kind === 'list' && r.from <= block.from && block.to <= r.to);
    if (!root) return 'unsafe';
    const index = snapshot.roots.indexOf(root);
    if (index < 0) return 'unsafe';
    if (index === 0) return edit.from === 0 && hasFrontmatterOpening(snapshot.text, edit.to) ? 'unsafe' : null;
    if (index + 1 >= snapshot.roots.length) return null;
    const prev = snapshot.roots[index - 1]!, next = snapshot.roots[index + 1]!;
    const localEdit = { from: edit.from - prev.from, to: edit.to - prev.from, insert: edit.insert };
    // A thematic break inside the document cannot be a frontmatter opener.
    const localAfter = '\n' + applyEdits(snapshot.text.slice(prev.from, next.to), [localEdit]);
    const parsed = parseSnapshot(localAfter);
    if (parsed.roots.length !== 2 || parsed.roots[0]?.kind !== prev.kind || parsed.roots[1]?.kind !== next.kind
      || parsed.roots[0].from !== 1 || parsed.roots[0].to !== prev.text.length + 1 || parsed.roots[1].to !== localAfter.length) {
      return 'unsafe';
    }
    return null;
  }
  if (block.parentFrom != null && siblings.length === 1) {
    const parent = listParent(snapshot, block);
    if (!parent) return 'unsafe';
    const prefix = listAncestorPrefix(snapshot, parent);
    if (prefix === null) return 'unsafe';
    const offset = parent.from - prefix.length;
    const localEdit = { from: edit.from - offset, to: edit.to - offset, insert: edit.insert };
    const before = prefix + parent.text;
    const after = applyEdits(before, [localEdit]);
    const beforeChildren = listItemChildren(before, prefix.length);
    const afterChildren = listItemChildren(after, prefix.length);
    if (!beforeChildren || !afterChildren) return 'unsafe';
    const expected = beforeChildren
      .filter(child => !(child.from <= block.from - offset && block.to - offset <= child.to))
      .map(child => child.name);
    if (afterChildren.length !== expected.length || afterChildren.some((child, i) => child.name !== expected[i])) {
      return 'unsafe';
    }
  }
  return null;
}

/** Check delete eligibility on a local boundary window, cached per (snapshot, block). */
export function deleteTargetReason(target: Target): Reason | null {
  let byBlock = deleteReasonCache.get(target.snapshot);
  if (!byBlock) {
    byBlock = new Map();
    deleteReasonCache.set(target.snapshot, byBlock);
  }
  if (byBlock.has(target.block)) return byBlock.get(target.block)!;
  const result = computeDeleteTargetReason(target);
  byBlock.set(target.block, result);
  return result;
}

export function dispatchPlan(view: EditorView, target: Target, plan: Plan, format?: Format): CommitResult {
  if (!targetValid(view, target)) return 'rejected';
  const before = view.state.doc;
  try {
    const changes = ChangeSet.of([...plan.edits], before.length);
    const expected = changes.apply(before);
    const candidate = parseSnapshot(expected.toString());
    validateCandidate(target, plan, changes, candidate, format);
    const transaction = view.state.update({ changes, selection: EditorSelection.cursor(Math.min(plan.cursor, expected.length)), annotations: isolateHistory.of('full'), scrollIntoView: true });
    if (!transaction.newDoc.eq(expected) || transaction.startState !== view.state) return 'rejected';
    view.dispatch(transaction);
    if (!view.state.doc.eq(expected)) return view.state.doc.eq(before) ? 'rejected' : 'diverged';
    view.focus();
    return 'applied';
  } catch (error) {
    if (!view.state.doc.eq(before)) return 'diverged';
    if (error instanceof BlockError) throw error;
    return 'rejected';
  }
}
