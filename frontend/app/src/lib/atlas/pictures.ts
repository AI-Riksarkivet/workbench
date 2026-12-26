/**
 * Which picture each point of a dataset's map is drawn with, if any (`@workbench/atlas`'s `pictures`), and where a link
 * or a saved view says they are drawn.
 */
import type { Identity, ThumbPlacement } from '@workbench/atlas';
import type { MediaItem } from '#lib/api/media-links.svelte.ts';
import { asSentence } from '#lib/words.ts';

/** What a dataset's points are drawn with: a chunk's frame or that frame's thumbnail, a document's thumbnail, or nothing, and why. */
export type ThumbSource =
	| { role: 'frame' | 'frame_thumbnail' | 'thumbnail' }
	| { role: null; reason: string };

/** The parts of a dataset's view the choice reads. */
export interface ThumbView {
	readonly keyFields: string[];
	readonly docKeyField: string;
	readonly hasThumbnail: boolean;
	readonly frameTileRole: 'frame' | 'frame_thumbnail';
	hasCapability(name: string): boolean;
	/** Why a part of the description its tables do not hold is not used; null where it stands, or none is made. */
	whyWithout(role: string): string | null;
}

/**
 * A point's picture is its own item's: a point that is a chunk is drawn with that chunk's frame where the dataset
 * declares frames (the frame's thumbnail where it declares those: a tile holds 128 texels a side), and never with its document's thumbnail, which would repeat one picture for every chunk; a point
 * that is a document (its identity is the document key alone) is drawn with the document's thumbnail.
 */
export function thumbSource(view: ThumbView): ThumbSource {
	const pointIsDocument = view.keyFields.length === 1 && view.keyFields[0] === view.docKeyField;
	if (pointIsDocument ? view.hasThumbnail : view.hasCapability('frames'))
		return { role: pointIsDocument ? 'thumbnail' : view.frameTileRole };
	const lost = view.whyWithout(pointIsDocument ? 'document.thumbnail' : 'frames');
	if (lost !== null) return { role: null, reason: asSentence(lost) };
	if (pointIsDocument)
		return { role: null, reason: 'This dataset declares no thumbnails for its documents.' };
	return {
		role: null,
		reason: view.hasThumbnail
			? 'This dataset declares no frames for its chunks, and its documents’ thumbnails would show one picture for every chunk.'
			: 'This dataset declares no frames or thumbnails.',
	};
}

/** The signed-media item of the point whose key's values are `identity`, in the order of the view's key, so no row is
 *  read to find it; null where the point names no picture. */
export function pointItem(
	source: ThumbSource,
	identity: Identity,
	view: Pick<ThumbView, 'keyFields' | 'docKeyField'>,
): MediaItem | null {
	if (source.role === null) return null;
	const at = view.keyFields.indexOf(view.docKeyField);
	const doc_id = String(identity[at]);
	if (source.role === 'thumbnail') return { role: 'thumbnail', doc_id };
	const keys = identity.filter((_, i) => i !== at);
	if (keys.some((value) => value === '' || Number.isNaN(value))) return null;
	return { role: source.role, doc_id, keys: keys.map(String), frame_idx: 0 };
}

/** The placement a link or a saved view names: anything but `points` is the grid. */
export function readPlacement(value: unknown): ThumbPlacement {
	return value === 'points' ? 'points' : 'grid';
}
