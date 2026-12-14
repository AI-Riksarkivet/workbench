import { countsBytes, decodeCounts, maskCoverage } from '#lib/gpu/labels/mask-rle.ts';
import type { MaskBits } from './compare.ts';

/** A compared mask's cells: its run lengths and the rows and columns of the picture they cover. */
export interface MaskCell {
	counts: string;
	height: number;
	width: number;
}

/** The key a mask's decoded pixels are kept under: two rows with the same run lengths and size cover the same pixels. */
export function maskKey(cell: MaskCell): string {
	return `${cell.height}x${cell.width}:${cell.counts}`;
}

/**
 * A mask's run lengths (COCO's compressed counts, `#lib/gpu/labels/mask-rle.ts`) as the pixels it covers, as a published
 * mask is read (`docs/PUBLISHED-LABELS.md` § Masks). Null where the counts are not a mask of the size the row states.
 */
export function decodeMask(cell: MaskCell): MaskBits | null {
	const counts = decodeCounts(countsBytes(cell.counts));
	const covered = counts === null ? null : maskCoverage(counts, cell.height, cell.width);
	return covered === null ? null : { cols: cell.width, rows: cell.height, covered };
}
