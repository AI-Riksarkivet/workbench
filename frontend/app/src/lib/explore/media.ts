/**
 * A row's media, as the renderers ask for it: its thumbnail, its chunk's frame, its document's media.
 * Each is a signed link from the batched loader (`#lib/api/media.api.ts`), in the dataset the row's own
 * view names; `undefined` until the viewer answered, and when it named no link (the answer then says why,
 * through `mediaLink`).
 */
import { viewForHit } from '@workbench/explorer-api';
import type { Row } from '@workbench/arrow/rows';
import { mediaLinks } from '#lib/api/media.api.ts';
import type { MediaItem, MediaLink } from '#lib/api/media-links.svelte.ts';

/** The frame item of a row, or its frame's thumbnail as `role` says; null where the row lacks a value of its key, which no
 *  frame is found without. */
function frameItem(row: Row, role: 'frame' | 'frame_thumbnail' = 'frame'): MediaItem | null {
	const view = viewForHit(row);
	const keys = view.keyFields.filter((field) => field !== view.docKeyField);
	if (keys.some((field) => row[field] === null || row[field] === undefined)) return null;
	return {
		role,
		doc_id: view.docId(row),
		keys: keys.map((field) => String(row[field])),
		frame_idx: 0,
	};
}

const urlOf = (link: MediaLink | undefined): string | undefined => link?.url ?? undefined;

function thumbnailUrl(row: Row): string | undefined {
	const view = viewForHit(row);
	if (!view.hasThumbnail) return undefined;
	return urlOf(mediaLinks.link(view.id, { role: 'thumbnail', doc_id: view.docId(row) }));
}

/**
 * What a list shows for a row of a dataset that has pictures (`DatasetView.hasPreview`): its thumbnail when the dataset
 * declares one, else its chunk's frame, small where it can be ({@link chunkTileUrl}; when the dataset declares frames and
 * the row names one), else, for a still-image
 * dataset, its document's image. `undefined` while that link is being signed or when the viewer named none; `null` when
 * there is none for the row, where a renderer shows the media kind instead of an empty box.
 */
export function previewUrl(row: Row): string | undefined | null {
	const view = viewForHit(row);
	if (view.hasThumbnail) return thumbnailUrl(row);
	const frame = frameItem(row, view.frameTileRole);
	if (frame !== null && view.hasCapability('frames')) return urlOf(mediaLinks.link(view.id, frame));
	if (view.mediaKind === 'image') return urlOf(mediaLink(row));
	return null;
}

/** A row's frame as a tile draws it: its thumbnail where the dataset declares one (`DatasetView.frameTileRole`). */
export function chunkTileUrl(row: Row): string | undefined {
	const view = viewForHit(row);
	const item = frameItem(row, view.frameTileRole);
	return item === null ? undefined : urlOf(mediaLinks.link(view.id, item));
}

/** The document's media link, or why there is none (`undefined` while it is being signed). */
export function mediaLink(row: Row): MediaLink | undefined {
	const view = viewForHit(row);
	return mediaLinks.link(view.id, { role: 'media', doc_id: view.docId(row) });
}

/** The row's frame link, or why there is none. */
export function frameLink(row: Row): MediaLink | undefined {
	const item = frameItem(row);
	return item === null
		? { url: null, detail: 'the row names no frame' }
		: mediaLinks.link(viewForHit(row).id, item);
}

/** The document's media link once signed, for a player that sets its `src` itself; `fresh` signs a
 *  new one (the element's source stopped serving). */
export function resolveMedia(row: Row, fresh = false): Promise<MediaLink> {
	const view = viewForHit(row);
	return mediaLinks.resolve(view.id, { role: 'media', doc_id: view.docId(row) }, fresh);
}

/** The row's frame link once signed; `fresh` signs a new one (a reader asking again after a failure). */
export function resolveFrame(row: Row, fresh = false): Promise<MediaLink> {
	const item = frameItem(row);
	if (item === null) return Promise.resolve({ url: null, detail: 'the row names no frame' });
	return mediaLinks.resolve(viewForHit(row).id, item, fresh);
}
