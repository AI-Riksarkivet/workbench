import { maskBytes } from '../engine/pixi/mask-residency.ts';
import type { MaskBits } from './compare.ts';

/**
 * A mask's picture (the base64 `data:` URL its row holds, read by the canvas's own `maskBytes`) as the pixels it
 * covers: a pixel is covered where its alpha is not zero, as a published mask is read (`docs/PUBLISHED-LABELS.md`).
 * Decoded by the browser into a canvas no one sees. Null where the cell is not such a picture or cannot be read.
 */
export async function decodeMask(cell: string): Promise<MaskBits | null> {
	const bytes = maskBytes(cell);
	if (bytes === null) return null;
	try {
		const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
		const { width: cols, height: rows } = bitmap;
		const surface = cols > 0 && rows > 0 ? new OffscreenCanvas(cols, rows).getContext('2d') : null;
		if (surface === null) {
			bitmap.close();
			return null;
		}
		surface.drawImage(bitmap, 0, 0);
		bitmap.close();
		const rgba = surface.getImageData(0, 0, cols, rows).data;
		const covered = new Uint8Array(cols * rows);
		for (let i = 0; i < covered.length; i += 1) covered[i] = rgba[i * 4 + 3]! > 0 ? 1 : 0;
		return { cols, rows, covered };
	} catch {
		return null;
	}
}
