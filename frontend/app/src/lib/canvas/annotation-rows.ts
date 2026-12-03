/**
 * Row projection — pure functions from (Arrow table, field-override map) to the flat
 * rows the review UI renders. No Svelte, no state: the controller's `$derived` calls
 * these; anything else (a future table view, a test) can too.
 */
import type { Table } from 'apache-arrow';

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
	tStart: number | null;
	tEnd: number | null;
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

/** Project the whole table to AnnoRows, overlay-aware, with pending deletes filtered
 *  (the sidebar reflects a delete immediately; the canvas reconciles on save+reload). */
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

export function projectRows(
	t: Table,
	overrides: ReadonlyMap<string, string>,
	deletes: readonly string[],
): AnnoRow[] {
	const out: AnnoRow[] = [];
	for (let i = 0; i < t.numRows; i++) {
		const metadata = effectiveField(t, overrides, 'metadata', i) ?? '{}';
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
			tStart: numField(t, 't_start', i),
			tEnd: numField(t, 't_end', i),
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
