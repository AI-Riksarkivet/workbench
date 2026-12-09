/**
 * The canvas's unsaved edits, by annotation id rather than by row index: the shape that survives a reload. A save
 * reloads the table (merge-insert renumbers its rows), and a sign-in reloads the page; in both, the edits not yet
 * saved are carried across in this shape and applied to the rows as they are now.
 *
 * Kept across a sign-in in this tab's sessionStorage under the person and the unit, so one person's edits never reach
 * another's canvas, and they stay in the browser: nothing here is sent anywhere but the annotations door, by a save.
 * A save that lands removes them, and so does signing out (`forgetPendingEdits`).
 */
import * as v from 'valibot';

const GeometrySchema = v.object({
	x: v.number(),
	y: v.number(),
	w: v.number(),
	h: v.number(),
	polygon: v.nullable(v.array(v.number())),
});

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
});
export type PendingEdits = v.InferOutput<typeof PendingEditsSchema>;

export const isEmpty = (p: PendingEdits): boolean =>
	p.inserts.length +
		p.deletes.length +
		p.fields.length +
		p.geometry.length +
		p.spans.length +
		p.times.length ===
	0;

/** The rows of an item's work as they stand after a read, asked by annotation id. */
export interface Standing {
	has: (id: string) => boolean;
	field: (id: string, field: string) => string | null;
	geometry: (id: string) => PendingEdits['geometry'][number]['geo'] | null;
	span: (id: string) => { char_start: number; char_end: number } | null;
	time: (id: string) => Omit<PendingEdits['times'][number], 'id'> | null;
}

const near = (a: number, b: number): boolean => Math.abs(a - b) < 1e-3;
const sameOutline = (a: readonly number[] | null, b: readonly number[] | null): boolean => {
	const [left, right] = [a ?? [], b ?? []];
	return left.length === right.length && left.every((value, i) => near(value, right[i] ?? NaN));
};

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
		deletes: mine.deletes.filter((id) => now.has(id)),
		fields: mine.fields.filter((f) =>
			pending(f.id, () => (now.field(f.id, f.field) ?? '') === f.value),
		),
		geometry: mine.geometry.filter((g) =>
			pending(g.id, () => {
				const at = now.geometry(g.id);
				return (
					at !== null &&
					near(at.x, g.geo.x) &&
					near(at.y, g.geo.y) &&
					near(at.w, g.geo.w) &&
					near(at.h, g.geo.h) &&
					sameOutline(at.polygon, g.geo.polygon)
				);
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
	};
	return { edits, gone: gone.size };
}

const PREFIX = 'workbench.canvas.unsaved:';

const keyOf = (person: string, unit: string): string => `${PREFIX}${person}:${unit}`;

/** Keep `edits` for `person` on `unit` until they are saved or the person signs out. */
export function keepPendingEdits(person: string, unit: string, edits: PendingEdits): void {
	try {
		sessionStorage.setItem(keyOf(person, unit), JSON.stringify(edits));
	} catch {
		// A tab that keeps nothing still has the edits on screen; it only cannot carry them across a sign-in.
	}
}

/** The edits kept for `person` on `unit`, or null. */
export function keptPendingEdits(person: string, unit: string): PendingEdits | null {
	let raw: string | null;
	try {
		raw = sessionStorage.getItem(keyOf(person, unit));
	} catch {
		return null;
	}
	if (raw === null) return null;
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
