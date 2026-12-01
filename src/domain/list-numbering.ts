import { BlockError } from './block';
import type { Block, Edit } from './block';

/**
 * Character edits between two equal-line-count renderings of one item. Renumbering only changes the
 * marker on the first line and leading indentation on continuations, so a per-line prefix/suffix
 * diff yields exact local position mapping. Unequal line counts fall back to one whole replacement.
 */
export function lineEdits(before: string, after: string): readonly Edit[] | undefined {
  if (before === after) return undefined;
  const left = before.split('\n'), right = after.split('\n');
  if (left.length !== right.length) return [{ from: 0, to: before.length, insert: after }];
  const edits: Edit[] = [];
  let offset = 0;
  for (let index = 0; index < left.length; index++) {
    const a = left[index]!, b = right[index]!;
    let prefix = 0;
    while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
    let suffix = 0;
    while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
    if (a.slice(prefix, a.length - suffix) !== b.slice(prefix, b.length - suffix)) {
      edits.push({ from: offset + prefix, to: offset + a.length - suffix, insert: b.slice(prefix, b.length - suffix) });
    }
    offset += a.length + 1;
  }
  return edits.length ? edits : undefined;
}

/** Ordered numbering is positional: keep the group start and its `.`/`)` form. */
export function numberingStart(original: readonly Block[]): number | null {
  const first = original[0]?.marker?.number;
  return first == null ? null : first;
}

export function sameNumbering(original: readonly Block[], start: number): boolean {
  return original.every(item => item.marker?.number === start);
}

/**
 * Rewrite one ordered item's marker. Digits may widen or narrow, so continuation lines and the
 * subtree shift by the same column delta. Tab indentation is rejected rather than guessed.
 */
export function renumberBlock(block: Block, number: number): string {
  const marker = block.marker;
  if (!marker || number > 999999999) throw new BlockError('unsafe');
  const nextMarker = `${number}${marker.marker.at(-1)}`;
  const delta = nextMarker.length - marker.marker.length;
  if (delta === 0 && marker.marker === nextMarker) return block.text;
  const lines = block.text.split('\n');
  lines[0] = marker.indent + nextMarker + marker.spacing + (lines[0] ?? '').slice(marker.indent.length + marker.marker.length + marker.spacing.length);
  for (let index = 1; index < lines.length; index++) {
    const line = lines[index] ?? '';
    if (!line.trim()) continue;
    // Tab columns cannot be shifted by a character count; reject rather than corrupt code indentation.
    if (/^\s*\t/.test(line) || !line.startsWith(' '.repeat(marker.contentColumn))) throw new BlockError('unsafe');
    lines[index] = delta >= 0 ? ' '.repeat(delta) + line : line.slice(-delta);
  }
  return lines.join('\n');
}
