/**
 * The canvas's unsaved edits, by annotation id rather than by row index: the shape that survives a reload. A save
 * reloads the table (merge-insert renumbers its rows), and a sign-in reloads the page; in both, the edits not yet
 * saved are carried across in this shape and applied to the rows as they are now.
 *
 * Kept across a sign-in in this tab's sessionStorage under the person and the unit, so one person's edits never reach
 * another's canvas, and they stay in the browser: nothing here is sent anywhere but the annotations door, by a save.
 * They are removed once put back on the rows read after the sign-in, and on signing out (`forgetPendingEdits`).
 */
import * as v from 'valibot';
import {
	type InsertRow,
	type SavePayload,
	makeInsertRow,
	sameFieldValue,
} from '@workbench/labeling/annotations-client';
import { sameGeometry } from './undo-ops.ts';

const GeometrySchema = v.object({
	x: v.number(),
	y: v.number(),
	w: v.number(),
	h: v.number(),
	polygon: v.nullable(v.array(v.number())),
});

const LinkSchema = v.object({ name: v.string(), from_shape: v.string(), to_shape: v.string() });

export const PendingEditsSchema = v.object({
	/** Rows drawn and not yet saved, whole. */
	inserts: v.array(v.record(v.string(), v.unknown())),
	deletes: v.array(v.string()),
	fields: v.array(v.object({ id: v.string(), field: v.string(), value: v.string() })),
	geometry: v.array(v.object({ id: v.string(), geo: GeometrySchema })),
	spans: v.array(v.object({ id: v.string(), char_start: v.number(), char_end: v.number() })),
	/** Times moved on the time axis: a region's start and end, a keyframe's frame, as whole units of the item. */
	times: v.optional(
		v.array(
			v.object({
				id: v.string(),
				time_start: v.pipe(v.number(), v.safeInteger()),
				time_end: v.pipe(v.number(), v.safeInteger()),
			}),
		),
		[],
	),
	/** Relations drawn and removed since the rows were read, by the ids of their two shapes. */
	links: v.optional(v.object({ added: v.array(LinkSchema), removed: v.array(LinkSchema) }), {
		added: [],
		removed: [],
	}),
});
export type PendingEdits = v.InferOutput<typeof PendingEditsSchema>;

/** Relations as unsaved edits carry them: drawn (`added`) and removed since the rows were read. */
export type LinkChanges = PendingEdits['links'];

export const isEmpty = (p: PendingEdits): boolean =>
	p.inserts.length +
		p.deletes.length +
		p.fields.length +
		p.geometry.length +
		p.spans.length +
		p.times.length +
		p.links.added.length +
		p.links.removed.length ===
	0;

/** The rows of an item's work as they stand after a read, asked by annotation id. */
export interface Standing {
	has: (id: string) => boolean;
	field: (id: string, field: string) => string | null;
	geometry: (id: string) => PendingEdits['geometry'][number]['geo'] | null;
	span: (id: string) => { char_start: number; char_end: number } | null;
	time: (id: string) => Omit<PendingEdits['times'][number], 'id'> | null;
}

/**
 * Unsaved edits put on work that was read again after it moved: what of `mine` is still to be saved on the rows as
 * they stand (`now`), and how many shapes `gone` took edits with them.
 *
 * An edit the rows already hold HAS LANDED and is no longer unsaved: a drawn shape whose id is there (a save whose
 * answer never came did commit, and sending the shape again would be refused as a second one of that id), a removal
 * of a shape that is gone, a field, geometry, span or time the row already reads. An edit of a shape that is neither
 * there nor among the shapes still to be drawn has nothing to land on: its shape is counted in `gone`.
 */
export function rebased(mine: PendingEdits, now: Standing): { edits: PendingEdits; gone: number } {
	const inserts = mine.inserts.filter((row) => !now.has(String(row['id'])));
	const drawn = new Set(inserts.map((row) => String(row['id'])));
	const removed = new Set(mine.deletes);
	const gone = new Set<string>();
	/** Whether an edit of `id` is still to be saved, given whether the row there already reads it. */
	const pending = (id: string, landed: () => boolean): boolean => {
		if (drawn.has(id)) return true;
		if (!now.has(id)) {
			if (!removed.has(id)) gone.add(id);
			return false;
		}
		return !landed();
	};
	const edits: PendingEdits = {
		inserts,
		// A removal of a shape drawn and still to be drawn goes with it: without it the shape would come back.
		deletes: mine.deletes.filter((id) => now.has(id) || drawn.has(id)),
		fields: mine.fields.filter((f) =>
			pending(f.id, () => sameFieldValue(f.field, now.field(f.id, f.field) ?? '', f.value)),
		),
		geometry: mine.geometry.filter((g) =>
			pending(g.id, () => {
				const at = now.geometry(g.id);
				return at !== null && sameGeometry(at, g.geo);
			}),
		),
		spans: mine.spans.filter((s) =>
			pending(s.id, () => {
				const at = now.span(s.id);
				return at !== null && at.char_start === s.char_start && at.char_end === s.char_end;
			}),
		),
		times: mine.times.filter((t) =>
			pending(t.id, () => {
				const at = now.time(t.id);
				return at !== null && at.time_start === t.time_start && at.time_end === t.time_end;
			}),
		),
		// Made on the links as read, where each is judged then (`AnnotatorController._applyLinkEdits`).
		links: mine.links,
	};
	return { edits, gone: gone.size };
}

/**
 * The save that lands `edits` on the work at `version`, with `links` the item's whole set where they changed (null where
 * they did not): a shape drawn travels as one insert carrying every edit of it, and every other edit by its shape's id.
 */
export function savePayloadOf(
	edits: PendingEdits,
	links: SavePayload['links'] | null,
	version: number,
): SavePayload {
	const inserts = new Map(
		edits.inserts.map((row): [string, InsertRow] => [
			String(row['id']),
			makeInsertRow(row as Partial<InsertRow> & { shape_type: string }),
		]),
	);
	const fields = new Map<string, { id: string } & Record<string, string>>();
	for (const { id, field, value } of edits.fields) {
		const insert = inserts.get(id);
		if (insert) Object.assign(insert, { [field]: value });
		else fields.set(id, { ...(fields.get(id) ?? { id }), [field]: value });
	}
	const geometry: SavePayload['geometry'] = [];
	for (const { id, geo } of edits.geometry) {
		const at = { x: geo.x, y: geo.y, width: geo.w, height: geo.h, polygon: geo.polygon ?? [] };
		const insert = inserts.get(id);
		if (insert) Object.assign(insert, at);
		else geometry.push({ id, ...at });
	}
	const spans: SavePayload['spans'] = [];
	for (const span of edits.spans) {
		const insert = inserts.get(span.id);
		if (insert) Object.assign(insert, { char_start: span.char_start, char_end: span.char_end });
		else spans.push(span);
	}
	const temporal: SavePayload['temporal'] = [];
	for (const time of edits.times) {
		const insert = inserts.get(time.id);
		if (insert) Object.assign(insert, { time_start: time.time_start, time_end: time.time_end });
		else temporal.push(time);
	}
	const removed = new Set(edits.deletes);
	return {
		edits: [...fields.values()],
		inserts: [...inserts.values()].filter((row) => !removed.has(row.id)),
		geometry,
		temporal,
		spans,
		deletes: edits.deletes.filter((id) => !inserts.has(id)),
		...(links ? { links } : {}),
		base_version: version,
	};
}

const PREFIX = 'workbench.canvas.unsaved:';

const keyOf = (person: string, unit: string): string => `${PREFIX}${person}:${unit}`;

/** What is kept in place of edits the tab's storage had no room for, so the return can say they are gone. */
const LOST = '"lost"';

/** Keep `edits` for `person` on `unit` until they are put back after the sign-in or the person signs out. A tab whose
 *  storage has no room for them keeps that instead, a few bytes, which the return says (`keptPendingEdits`). */
export function keepPendingEdits(person: string, unit: string, edits: PendingEdits): void {
	try {
		sessionStorage.setItem(keyOf(person, unit), JSON.stringify(edits));
	} catch {
		try {
			sessionStorage.setItem(keyOf(person, unit), LOST);
		} catch {
			// A tab that keeps nothing at all cannot say so after the round trip either.
		}
	}
}

/** The edits kept for `person` on `unit`, `'lost'` when the tab had no room to keep them, or null. */
export function keptPendingEdits(person: string, unit: string): PendingEdits | 'lost' | null {
	let raw: string | null;
	try {
		raw = sessionStorage.getItem(keyOf(person, unit));
	} catch {
		return null;
	}
	if (raw === null) return null;
	if (raw === LOST) return 'lost';
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	const read = v.safeParse(PendingEditsSchema, parsed);
	return read.success ? read.output : null;
}

export function dropPendingEdits(person: string, unit: string): void {
	try {
		sessionStorage.removeItem(keyOf(person, unit));
	} catch {
		// Nothing was kept.
	}
}

/** Sign-out: every unit's kept edits, whoever's they were. */
export function forgetPendingEdits(): void {
	try {
		for (const key of Object.keys(sessionStorage))
			if (key.startsWith(PREFIX)) sessionStorage.removeItem(key);
	} catch {
		// Nothing was kept.
	}
}
