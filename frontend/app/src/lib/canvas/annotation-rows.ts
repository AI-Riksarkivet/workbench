/**
 * Row projection — pure functions from (Arrow table, field-override map) to the flat
 * rows the review UI renders. No Svelte, no state: the controller's `$derived` calls
 * these; anything else (a future table view, a test) can too.
 */
import type { Table } from 'apache-arrow';
import { rebase, type TimeBase } from '#lib/media/time/time-base.ts';

/** One annotation row projected into the flat shape the sidebar/list render.
 *  Identity is the engine's ROW INDEX (the engine is index-based); `id` is just
 *  a display field. Overlay edits win over the server table. */
export interface AnnoRow {
	index: number;
	id: string;
	label: string;
	status: string;
	shape: string;
	group: string;
	text: string;
	source: string;
	confidence: number | null;
	uncertainty: number | null;
	/** Which version of the model made the row (`model_version`), null for a row a person drew. */
	modelVersion: string | null;
	/** Accepted by its model with no person (`auto_accepted`, ADR 0031): the project's automatic acceptance took it. */
	autoAccepted: boolean;
	/** Where the row is in its media's time, as whole units of `timeBase` (`#lib/media/time/time-base.ts`): a frame or a
	 *  sample. Null on a row with no time. */
	tStart: number | null;
	tEnd: number | null;
	timeBase: TimeBase | null;
	/** The textual facet — set only on a SPAN row (a range into `parentId`'s text). */
	parentId: string;
	charStart: number | null;
	charEnd: number | null;
	/** Vertical position — the transcription lane's FALLBACK reading order for HTR lines. */
	y: number | null;
	/** Per-row attributes as a JSON object of string values (`metadata` column). */
	metadata: string;
	/** The declared reading order, when the row's attributes carry one (`order`) — beats `y`. */
	order: number | null;
}

/** The raw table cell as a string (null when absent). */
export function rawField(t: Table, field: string, i: number): string | null {
	const v = t.getChild(field)?.get(i);
	return v == null ? null : String(v);
}

/** The overlay-aware cell: a pending edit wins over the server value. Overrides are
 *  keyed `${index}:${field}` (the controller's overlay map). */
export function effectiveField(
	t: Table,
	overrides: ReadonlyMap<string, string>,
	field: string,
	i: number,
): string | null {
	const o = overrides.get(`${i}:${field}`);
	if (o != null) return o;
	return rawField(t, field, i);
}

/** The prefix a model's row names its source with (`model:<name>`). */
const MODEL_SOURCE = 'model:';

/** The mark of a label a model's proposal became with no person (ADR 0031), as every surface words it. */
export const ACCEPTED_BY_MODEL = 'accepted by model';

/** What made a model's row, as one line: its model, the model's version and its score ("stand-in-detector ·
 *  stand-in.1 · 0.70"); null for a row no model made. A kept proposal still says it, and a label the model accepted
 *  with no person says so first ("accepted by model · stand-in-detector · stand-in.1 · 0.97"). */
export function provenanceOf(
	row: Pick<AnnoRow, 'source' | 'modelVersion' | 'confidence'> & { autoAccepted?: boolean },
): string | null {
	if (!row.source.startsWith(MODEL_SOURCE)) return null;
	return [
		row.autoAccepted ? ACCEPTED_BY_MODEL : null,
		row.source.slice(MODEL_SOURCE.length),
		row.modelVersion,
		row.confidence === null ? null : row.confidence.toFixed(2),
	]
		.filter((part) => part !== null && part !== '')
		.join(' · ');
}

/** The raw numeric cell (null when absent or non-numeric). */
function numField(t: Table, field: string, i: number): number | null {
	const v = t.getChild(field)?.get(i);
	return typeof v === 'number' ? v : null;
}

/** A whole-number cell: an `int64` arrives as a `bigint`, an `int32` as a number. A unit past 2^53 is no frame or
 *  sample any media holds (2^53 samples at 192 kHz is 1,500 years), so a number holds every real one exactly. */
function intField(t: Table, field: string, i: number): number | null {
	const v: unknown = t.getChild(field)?.get(i);
	return typeof v === 'bigint' ? Number(v) : typeof v === 'number' ? v : null;
}

/** A row's time: its units and their base; with `base`, the media's own, its units as units of that base. A row the
 *  canvas added states its units alone (the annotator stamps the item's base on them), so a row with units and no base
 *  is in `base`, and has no time when there is none. */
export function timeOf(
	t: Table,
	i: number,
	base: TimeBase | null = null,
): { start: number; end: number; base: TimeBase } | null {
	const start = intField(t, 'time_start', i);
	const end = intField(t, 'time_end', i);
	const num = intField(t, 'time_base_num', i);
	const den = intField(t, 'time_base_den', i);
	if (start === null || end === null) return null;
	const own = num !== null && den !== null ? { num, den } : base;
	if (own === null) return null;
	if (!base) return { start, end, base: own };
	return { start: rebase(start, own, base), end: rebase(end, own, base), base };
}

/** The `order` attribute out of a row's metadata JSON — null unless a finite number was declared.
 *  Tolerant of malformed JSON (a bad row must not take the whole projection down). */
function orderOf(metadata: string): number | null {
	if (!metadata || metadata === '{}') return null;
	try {
		const n = Number((JSON.parse(metadata) as Record<string, unknown>)['order']);
		return Number.isFinite(n) ? n : null;
	} catch {
		return null;
	}
}

/** Project the whole table to AnnoRows, overlay-aware, with pending deletes filtered (the sidebar reflects a delete
 *  immediately; the canvas reconciles on save+reload); with `base`, every time as units of the media's own base. */
export function projectRows(
	t: Table,
	overrides: ReadonlyMap<string, string>,
	deletes: readonly string[],
	base: TimeBase | null = null,
): AnnoRow[] {
	const out: AnnoRow[] = [];
	for (let i = 0; i < t.numRows; i++) {
		const metadata = effectiveField(t, overrides, 'metadata', i) ?? '{}';
		const time = timeOf(t, i, base);
		out.push({
			index: i,
			id: rawField(t, 'id', i) ?? String(i),
			label: effectiveField(t, overrides, 'label', i) ?? '',
			status: effectiveField(t, overrides, 'status', i) ?? '',
			shape: effectiveField(t, overrides, 'shape_type', i) ?? '',
			group: effectiveField(t, overrides, 'group', i) ?? '',
			text: effectiveField(t, overrides, 'text', i) ?? '',
			source: effectiveField(t, overrides, 'source', i) ?? '',
			confidence: numField(t, 'confidence', i),
			uncertainty: numField(t, 'uncertainty', i),
			modelVersion: rawField(t, 'model_version', i),
			autoAccepted: t.getChild('auto_accepted')?.get(i) === true,
			tStart: time?.start ?? null,
			tEnd: time?.end ?? null,
			timeBase: time?.base ?? null,
			parentId: rawField(t, 'parent_id', i) ?? '',
			charStart: numField(t, 'char_start', i),
			charEnd: numField(t, 'char_end', i),
			y: numField(t, 'y', i),
			metadata,
			order: orderOf(metadata),
		});
	}
	return deletes.length ? out.filter((r) => !deletes.includes(r.id)) : out;
}
