/**
 * An item's own text as the Label grid edits it in a cell: the transcription of a page, a letter's text, whatever its
 * dataset row says as its body. It is the canvas's own text (`controller.ensureDocument`, `TextCanvas`): the row of the
 * item's work that holds it (`shape_type: text`, no parent, `source: dataset`) once one does, else its dataset row's
 * body, which a first correction writes as that row. A correction is one save of the item's work on the revision the
 * grid read it at, with the spans in that text re-anchored to the words they marked, as the canvas re-anchors them
 * (`span-remap.ts`): a span whose words are gone is removed.
 */
import { makeInsertRow, type SavePayload } from '@workbench/labeling/annotations-client';
import { layerNow } from '#lib/api/annotations.api.ts';
import type { ApiResult } from '#lib/api/client.ts';
import { remapSpans } from '#lib/canvas/span-remap.ts';

/** A row of an item's work, as far as its own text reads it. */
export interface TextRow {
	id: string;
	shape_type: string;
	parent_id?: string | null;
	source?: string | null;
	text?: string | null;
	char_start?: number | null;
	char_end?: number | null;
}

/** The row holding an item's own text, and the spans that range into it. */
export interface OwnText {
	id: string;
	text: string;
	spans: { id: string; start: number; end: number }[];
}

/** An item's text as a cell's editor opens on it: the revision of its work it was read at, the row that holds it (null
 *  while its dataset row's body is all there is), and the text. */
export interface Transcription {
	revision: number;
	own: OwnText | null;
	text: string;
}

/** The row of ``rows`` holding the item's own text, with the spans in it; null when no row holds it yet. */
function ownText(rows: readonly TextRow[]): OwnText | null {
	const own = rows.find((r) => r.shape_type === 'text' && !r.parent_id && r.source === 'dataset');
	if (!own) return null;
	const spans = rows
		.filter(
			(r) =>
				r.parent_id === own.id &&
				typeof r.char_start === 'number' &&
				typeof r.char_end === 'number' &&
				r.char_start >= 0,
		)
		.map((r) => ({ id: r.id, start: r.char_start ?? 0, end: r.char_end ?? 0 }));
	return { id: own.id, text: own.text ?? '', spans };
}

/** The row of the work of the unit at ``url`` (its annotations door) that holds the item's own text (null: none does
 *  yet, so its dataset row's body is all there is), and the revision the work was read at. */
export async function ownTextOf(
	url: string,
): Promise<ApiResult<{ revision: number; own: OwnText | null }>> {
	const now = await layerNow(url);
	if (!now.ok) return now;
	const rows = now.data.table.toArray().map((row: { toJSON(): TextRow }) => row.toJSON());
	return { ok: true, data: { revision: now.data.version, own: ownText(rows) } };
}

/** The save that makes ``read``'s text ``text``, built on the revision it was read at: the row that holds it changed
 *  and its spans re-anchored, or that row written where none holds it yet. */
export function textSave(read: Transcription, text: string): SavePayload {
	const empty: SavePayload = {
		edits: [],
		inserts: [],
		geometry: [],
		temporal: [],
		spans: [],
		deletes: [],
		base_version: read.revision,
	};
	if (read.own === null)
		return {
			...empty,
			inserts: [makeInsertRow({ shape_type: 'text', text, source: 'dataset', status: 'accepted' })],
		};
	const moved = remapSpans(
		read.own.text,
		text,
		read.own.spans.map((s, index) => ({ index, start: s.start, end: s.end })),
	);
	const idOf = (index: number): string => read.own?.spans[index]?.id ?? '';
	return {
		...empty,
		edits: [{ id: read.own.id, text }],
		spans: moved
			.filter((s) => s.start !== null && s.end !== null)
			.filter(
				(s) =>
					s.start !== read.own?.spans[s.index]?.start || s.end !== read.own?.spans[s.index]?.end,
			)
			.map((s) => ({ id: idOf(s.index), char_start: s.start ?? 0, char_end: s.end ?? 0 })),
		deletes: moved.filter((s) => s.start === null || s.end === null).map((s) => idOf(s.index)),
	};
}
