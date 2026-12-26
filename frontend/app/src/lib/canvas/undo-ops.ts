/**
 * The canvas's undo and redo steps, and what the item must read for one to be taken back or made again.
 *
 * A step names its rows by annotation id and holds the values on both sides of it, never a row index or "the row as it
 * was read": a save reads the rows again and the merge renumbers them, and a step must still mean the same change after
 * it. So the steps outlive a save, and undoing one whose change was already saved puts its other side on the canvas,
 * which the next save sends.
 */
import {
	type InsertRow,
	type TemporalEdit as TimeEdit,
	sameFieldValue,
} from '@workbench/labeling/annotations-client';
import type { GeometryUpdate } from '@workbench/image/edit';

/** The fields of a row an edit sets: those the sidebar edits inline, and the kind of shape it is, which a box made a
 *  polygon changes. */
export type EditableField = 'label' | 'status' | 'group' | 'text' | 'metadata' | 'shape_type';

/** One typed edge between two shapes, addressed by shape ID.
 *
 *  IDs, never row indices: the draft is replaced whole on every save and rows shift when one is
 *  deleted, so an index would silently re-point at a different shape. Mirrors the service's `Link`.
 */
export interface AnnoLink {
	name: string;
	from_shape: string;
	to_shape: string;
}

export type SpanRange = { char_start: number; char_end: number };

/** A field edit (relabel, status, text, group, attributes, kind of shape): the field's value on each side. */
export interface FieldEdit {
	kind: 'field';
	id: string;
	field: EditableField;
	before: string;
	after: string;
}

/** A shape drawn (`present` true) or removed (false). `row` is the shape as it stood, which a step that brings it back
 *  after the item stopped holding it draws again under the same id, and `links` the relations it had, put back with
 *  it where both their shapes are there. */
export interface PresenceEdit {
	kind: 'presence';
	id: string;
	row: InsertRow;
	links: AnnoLink[];
	present: boolean;
}

/** A shape moved, resized or reshaped. */
export interface GeometryEdit {
	kind: 'geometry';
	id: string;
	before: GeometryUpdate;
	after: GeometryUpdate;
}

/** A link drawn (`created`) or removed. */
export interface LinkEdit {
	kind: 'link';
	link: AnnoLink;
	created: boolean;
}

/** A region's or a keyframe's times moved or resized; `before` is null on a row that had no time. */
export interface TemporalStep {
	kind: 'temporal';
	id: string;
	before: TimeEdit | null;
	after: TimeEdit;
}

/** A text span's edges moved. */
export interface SpanStep {
	kind: 'span';
	id: string;
	before: SpanRange;
	after: SpanRange;
}

/** Several edits made as one action: one undo reverses them all, last first. */
export interface GroupEdit {
	kind: 'group';
	ops: UndoOp[];
}

export type UndoOp =
	| FieldEdit
	| PresenceEdit
	| GeometryEdit
	| LinkEdit
	| TemporalStep
	| SpanStep
	| GroupEdit;

/** What one row or link must read now for a step to be taken back (or made again) without overwriting a change made
 *  since by someone else. */
export type Expectation =
	| { kind: 'present'; id: string; present: boolean }
	/** The shape is there and reads as `row` does: one a step takes away must be the shape the step left. */
	| { kind: 'row'; id: string; row: InsertRow }
	| { kind: 'field'; id: string; field: EditableField; value: string }
	| { kind: 'geometry'; id: string; value: GeometryUpdate }
	| { kind: 'time'; id: string; value: TimeEdit | null }
	| { kind: 'span'; id: string; value: SpanRange }
	| { kind: 'link'; link: AnnoLink; present: boolean };

/** The single steps of `op`, in the order `direction` applies them. */
export function leaves(op: UndoOp, direction: 'undo' | 'redo'): Exclude<UndoOp, GroupEdit>[] {
	if (op.kind !== 'group') return [op];
	const ops = direction === 'undo' ? op.ops.toReversed() : op.ops;
	return ops.flatMap((each) => leaves(each, direction));
}

const linkKey = (link: AnnoLink): string =>
	JSON.stringify([link.name, link.from_shape, link.to_shape]);

/**
 * What the item must read for `op` to be undone (each step's `after` side) or redone (its `before` side).
 *
 * Steps are judged in the order they are applied, and only the first step to touch a row's field, geometry, time, span
 * or presence is judged against the item: a later one finds what the earlier left. A row the action itself draws or
 * removes is judged by its presence, and one it takes away first is judged whole (`sameRow`): a shape another person
 * relabelled, moved or retimed since is theirs now, and taking it away would lose their change.
 */
export function expectations(op: UndoOp, direction: 'undo' | 'redo'): Expectation[] {
	const side = direction === 'undo' ? 'after' : 'before';
	const seen = new Set<string>();
	const placed = new Set<string>();
	const touched = new Set<string>();
	const out: Expectation[] = [];
	const add = (key: string, expectation: Expectation): void => {
		if (seen.has(key)) return;
		seen.add(key);
		out.push(expectation);
	};
	for (const step of leaves(op, direction)) {
		if (step.kind === 'link') {
			add(`l:${linkKey(step.link)}`, {
				kind: 'link',
				link: step.link,
				present: step.created === (direction === 'undo'),
			});
			continue;
		}
		if (step.kind === 'presence') {
			const present = step.present === (direction === 'undo');
			add(
				`p:${step.id}`,
				present && !touched.has(step.id)
					? { kind: 'row', id: step.id, row: step.row }
					: { kind: 'present', id: step.id, present },
			);
			placed.add(step.id);
			touched.add(step.id);
			continue;
		}
		touched.add(step.id);
		if (placed.has(step.id)) continue;
		switch (step.kind) {
			case 'field':
				add(`f:${step.id}:${step.field}`, {
					kind: 'field',
					id: step.id,
					field: step.field,
					value: step[side],
				});
				break;
			case 'geometry':
				add(`g:${step.id}`, { kind: 'geometry', id: step.id, value: step[side] });
				break;
			case 'temporal':
				add(`t:${step.id}`, { kind: 'time', id: step.id, value: step[side] });
				break;
			case 'span':
				add(`s:${step.id}`, { kind: 'span', id: step.id, value: step[side] });
				break;
		}
	}
	return out;
}

/** Two coordinates are one when they differ by less than the store keeps: a thousandth of a pixel, or a millionth of
 *  the value on a picture tens of thousands of pixels across, where a 32-bit float rounds coarser than that. */
const sameCoordinate = (a: number, b: number): boolean =>
	Math.abs(a - b) <= 1e-3 + Math.abs(b) * 1e-6;

/** Whether two geometries are one shape where it is drawn; an outline that is empty and one that is absent are one. */
export function sameGeometry(a: GeometryUpdate, b: GeometryUpdate): boolean {
	const [left, right] = [a.polygon ?? [], b.polygon ?? []];
	return (
		sameCoordinate(a.x, b.x) &&
		sameCoordinate(a.y, b.y) &&
		sameCoordinate(a.w, b.w) &&
		sameCoordinate(a.h, b.h) &&
		left.length === right.length &&
		left.every((value, i) => sameCoordinate(value, right[i] ?? Number.NaN))
	);
}

/** Whether two rows are one shape as a person sees and edits it: the kind of shape it is, its class, text, group, status
 *  and attributes (in the annotator's spelling), where it is drawn, its time and its span. What only the annotator stamps
 *  (who saved it last, when) is not compared. */
export function sameRow(a: InsertRow, b: InsertRow): boolean {
	const geometry = (r: InsertRow): GeometryUpdate => ({
		x: r.x,
		y: r.y,
		w: r.width,
		h: r.height,
		polygon: r.polygon,
	});
	return (
		a.shape_type === b.shape_type &&
		a.label === b.label &&
		a.text === b.text &&
		a.group === b.group &&
		a.status === b.status &&
		sameFieldValue('metadata', a.metadata, b.metadata) &&
		sameGeometry(geometry(a), geometry(b)) &&
		a.time_start === b.time_start &&
		a.time_end === b.time_end &&
		a.parent_id === b.parent_id &&
		a.char_start === b.char_start &&
		a.char_end === b.char_end
	);
}
