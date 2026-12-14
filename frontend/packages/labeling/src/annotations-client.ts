/**
 * The annotations save's payload assembly, in plain TS (framework-agnostic): the batched delta a save sends, the rows it
 * inserts, and the assist door a unit's annotations URL names. The reads and the save itself are the app's
 * (`#lib/api/annotations.api.ts`), through the page's store.
 */

/** A new row queued for Save (backend `NewAnnotation`). Unit identity is stamped
 *  server-side, so only shape data + attributes travel. */
export interface InsertRow {
	id: string;
	shape_type: string;
	x: number;
	y: number;
	width: number;
	height: number;
	rotation: number;
	polygon: number[];
	/** Where the row is in its media's time: its first and last unit (a frame, a sample), both or neither. The units are
	 *  the item's, whose time base its dataset declares; the annotator stamps it (`docs/PUBLISHED-LABELS.md` § Time). */
	time_start: number | null;
	time_end: number | null;
	/** A brush mask's run lengths (COCO's compressed counts, label format 4) and the rows and columns of the picture
	 *  they cover; empty, with no size, on any other row (`docs/PUBLISHED-LABELS.md` § Masks). */
	mask: string;
	mask_height: number | null;
	mask_width: number | null;
	label: string;
	text: string;
	group: string;
	status: string;
	source: string;
	/** The TEXTUAL facet — set only on a text SPAN, a range into another row's `text`.
	 *
	 *  `parent_id` addresses the row by ID, never by index: rows renumber on every reload, so an
	 *  index would silently re-point at a different annotation. Offsets rather than the substring,
	 *  because text repeats within a line and "Vasa" would be ambiguous about WHICH "Vasa". */
	parent_id: string;
	char_start: number;
	char_end: number;
	/** The active-learning scores a PREDICTION carries — the review queue ranks by them
	 *  (predictions first, highest uncertainty first). `null` — the human-drawn default — lands as
	 *  a null column value: a person's shape has no model score, and inventing one would shuffle
	 *  human rows into the model-ranked half of the queue. */
	confidence: number | null;
	uncertainty: number | null;
	/** Which version of the model made the row. A proposal (`status: prediction`, `source: model:<name>`) names it beside
	 *  its score, and the annotator refuses one that does not; a row a person drew names none (null). */
	model_version: string | null;
	/** Per-row ATTRIBUTES — the ontology's typed per-class fields (reading order, script, …) as a
	 *  JSON object of string values (the submit validator parses int/bool/enum from strings).
	 *  `'{}'` rather than `''`: the column is JSON-typed and an empty string is not valid JSON. */
	metadata: string;
}

/** The ONE InsertRow factory — human-drawn defaults; callers override what differs
 *  (a segment's time, a prediction's status/source/label). Replaces three drifting
 *  16-field literals. */
export function makeInsertRow(partial: Partial<InsertRow> & { shape_type: string }): InsertRow {
	return {
		id: crypto.randomUUID(),
		x: 0,
		y: 0,
		width: 0,
		height: 0,
		rotation: 0,
		polygon: [],
		time_start: null,
		time_end: null,
		mask: '',
		mask_height: null,
		mask_width: null,
		label: '',
		text: '',
		group: '',
		status: 'accepted',
		source: 'human',
		// A row is a SPAN only when it says so. `-1` rather than 0, because 0 is a meaningful offset
		// — the first character — and a default of 0 would make every non-span row look like a
		// zero-length span at the start of a parent it does not have.
		parent_id: '',
		char_start: -1,
		char_end: -1,
		confidence: null,
		uncertainty: null,
		model_version: null,
		metadata: '{}',
		...partial,
	};
}

/** A predicted shape from the AI-assist endpoint (backend AssistShape). */
export interface AssistShape {
	shape_type?: string;
	x: number;
	y: number;
	width: number;
	height: number;
	polygon?: number[];
	label?: string;
	/** The TEXTUAL answer — a transcription, or an LLM/VLM recipe's cell value (item-level
	 *  answers land as `tag` shapes whose `text` is the bulk grid's cell). */
	text?: string;
	confidence?: number;
	/** The model's OWN uncertainty estimate — never derived client-side as `1 - confidence`
	 *  (that carries no information beyond confidence). Absent = the backend made no estimate. */
	uncertainty?: number | null;
}

/** A value as Python's `json.dumps` spells it by default: JSON with every character past ASCII escaped as `\uXXXX`. */
const asciiJson = (value: unknown): string =>
	JSON.stringify(value).replace(
		/[\u0080-￿]/g,
		(c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
	);

/**
 * A row's `metadata` as the annotator keeps it (`annotator.annotations.work.attributes_of`, served by `_metadata`): an
 * object of attributes whose every value is a string (a number or a boolean as its JSON, a nested value as its JSON text
 * in Python's spelling, null as ''), keys sorted. The annotator stores and serves that, not what was sent, so a value is
 * judged against what a row holds in this one form: `{"order":3}` sent is `{"order":"3"}` read, and "Västerås" read is
 * the same text however its JSON escaped it. Text that is not a JSON object is its own form.
 */
export function canonicalMetadata(raw: string): string {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw === '' ? '{}' : raw);
	} catch {
		return raw;
	}
	if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return raw;
	const entries = Object.entries(parsed as Record<string, unknown>).map(
		([key, value]): [string, string] => [
			key,
			typeof value === 'string' ? value : value === null ? '' : asciiJson(value),
		],
	);
	entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return JSON.stringify(Object.fromEntries(entries));
}

/** Whether two values of a row's `field` are one as the annotator keeps it: `metadata` in its kept form
 *  (`canonicalMetadata`), every other field as its text. */
export function sameFieldValue(field: string, a: string, b: string): boolean {
	return field === 'metadata' ? canonicalMetadata(a) === canonicalMetadata(b) : a === b;
}

/** A row's new time: its first and last unit of the item (backend `TemporalEdit`). */
export interface TemporalEdit {
	time_start: number;
	time_end: number;
}

/** The Save wire shape (backend `SaveAnnotations`). */
export interface SavePayload {
	edits: Array<{ id: string } & Record<string, string>>;
	inserts: InsertRow[];
	geometry: Array<{
		id: string;
		x: number;
		y: number;
		width: number;
		height: number;
		polygon: number[];
	}>;
	temporal: Array<{ id: string } & TemporalEdit>;
	/** Re-anchored TEXT SPANS (the transcription-edit remap) — offsets only, keyed by id. The one
	 *  legal writer of offsets after birth; they are deliberately not free-form editable fields. */
	spans: Array<{ id: string; char_start: number; char_end: number }>;
	deletes: string[];
	/** The item's links after this save, all of them, when they changed; absent leaves them as they are. A link names
	 *  its shapes by id (`from_shape`, `to_shape`), and a deleted shape's links go with it either way. */
	links?: Array<{ name: string; from_shape: string; to_shape: string }>;
	/** The revision of the task's work the save was built on (0 before the first save). */
	base_version: number | null;
}

/**
 * Assemble the Save payload from the controller's overlays — pure. The payload names only what changed since the last
 * save, and only on rows the server can take it on:
 * - a row drawn since the last save (one of `inserts`) travels as ONE insert carrying everything pending on it (its
 *   fields, geometry, time and span), and no edit names it;
 * - a row drawn since the last save and then deleted or undone sends nothing at all: the server never held it, and an
 *   edit naming it is refused as not the task's row;
 * - a saved row deleted sends its delete alone, and a field edited back to the row's own value sends nothing.
 * `resolveId` maps a row index to its annotation id, `saved` says whether the row at an index was read from the server
 * (not drawn since), and `own` is a saved row's own value of a field.
 */
export function buildSavePayload(args: {
	overrides: ReadonlyMap<string, string>;
	geoEdits: ReadonlyMap<
		number,
		{ x: number; y: number; w: number; h: number; polygon?: number[] | null }
	>;
	temporalEdits: ReadonlyMap<number, TemporalEdit>;
	spanEdits?: ReadonlyMap<number, { char_start: number; char_end: number }>;
	inserts: InsertRow[];
	deletes: string[];
	version: number | null;
	resolveId: (index: number) => string | null;
	saved: (index: number) => boolean;
	own: (index: number, field: string) => string | null;
	/** The whole set of links, when they changed since the last save; null when they did not. */
	links?: ReadonlyArray<{ name: string; from_shape: string; to_shape: string }> | null;
}): SavePayload {
	const deleted = new Set(args.deletes);
	const inserts = new Map<string, InsertRow>();
	for (const row of args.inserts) if (!deleted.has(row.id)) inserts.set(row.id, { ...row });
	const drawn = new Set(args.inserts.map((row) => row.id));

	/** Where an edit of the row at `index` goes: into its insert, onto a saved row by id, or nowhere. */
	const target = (index: number): { insert: InsertRow } | { id: string } | null => {
		const id = args.resolveId(index);
		if (id === null) return null;
		const insert = inserts.get(id);
		if (insert) return { insert };
		if (drawn.has(id) || deleted.has(id) || !args.saved(index)) return null;
		return { id };
	};

	const edits = new Map<string, { id: string } & Record<string, string>>();
	for (const [key, value] of args.overrides) {
		const sep = key.indexOf(':');
		const index = Number(key.slice(0, sep));
		const field = key.slice(sep + 1);
		const to = target(index);
		if (to === null) continue;
		if ('insert' in to) {
			Object.assign(to.insert, { [field]: value });
			continue;
		}
		if (sameFieldValue(field, value, args.own(index, field) ?? '')) continue;
		const edit = edits.get(to.id) ?? { id: to.id };
		edit[field] = value;
		edits.set(to.id, edit);
	}
	const geometry: SavePayload['geometry'] = [];
	for (const [index, g] of args.geoEdits) {
		const to = target(index);
		const at = { x: g.x, y: g.y, width: g.w, height: g.h, polygon: g.polygon ?? [] };
		if (to === null) continue;
		if ('insert' in to) Object.assign(to.insert, at);
		else geometry.push({ id: to.id, ...at });
	}
	const temporal: SavePayload['temporal'] = [];
	for (const [index, time] of args.temporalEdits) {
		const to = target(index);
		const at = { time_start: time.time_start, time_end: time.time_end };
		if (to === null) continue;
		if ('insert' in to) Object.assign(to.insert, at);
		else temporal.push({ id: to.id, ...at });
	}
	const spans: SavePayload['spans'] = [];
	for (const [index, span] of args.spanEdits ?? []) {
		const to = target(index);
		const at = { char_start: span.char_start, char_end: span.char_end };
		if (to === null) continue;
		if ('insert' in to) Object.assign(to.insert, at);
		else spans.push({ id: to.id, ...at });
	}
	return {
		edits: [...edits.values()],
		inserts: [...inserts.values()],
		geometry,
		temporal,
		spans,
		deletes: args.deletes.filter((id) => !drawn.has(id)),
		...(args.links ? { links: args.links.map((l) => ({ ...l })) } : {}),
		base_version: args.version,
	};
}

export const payloadIsEmpty = (p: SavePayload): boolean =>
	p.edits.length === 0 &&
	p.inserts.length === 0 &&
	p.deletes.length === 0 &&
	p.geometry.length === 0 &&
	p.temporal.length === 0 &&
	p.spans.length === 0 &&
	p.links === undefined;

/** The assist endpoint for a unit — derived from its annotations URL in ONE place. */
export const assistUrlFor = (annotationsUrl: string): string =>
	annotationsUrl.replace('/api/annotations/', '/api/assist/');

// The `requestAssist` fetch transport that used to live here is DELETED (#94): the annotator rides
// its own remote function (`viewer/remote/assist.remote.ts`) and no caller was left — a dead
// transport with a cast is drift waiting to happen. `AssistShape` stays: it is the wire contract
// that remote still imports.
