/** The labels of the two pictures, all made up, and how they are handed to the viewer: an Arrow table, a row a label. */
import { Field, Float32, List, Table, Utf8, vectorFromArray } from 'apache-arrow';

export interface Label {
	kind: string;
	name: string;
	x: number;
	y: number;
	width: number;
	height: number;
	/** The corners of an outline, `[x, y, x, y, …]` in the picture's pixels; a box has none. */
	outline?: number[];
}

/** Each kind's colour. */
export const COLOURS: ReadonlyMap<string, string> = new Map([
	['Boat', '#e11d48'],
	['House', '#7c3aed'],
	['Quay', '#0369a1'],
]);

const box = (kind: string, name: string, x: number, y: number, width: number, height: number) => ({
	kind,
	name,
	x,
	y,
	width,
	height,
});

export const MORNING: readonly Label[] = [
	box('House', 'Net loft', 30, 215, 140, 215),
	box('House', 'Harbour office', 170, 165, 110, 265),
	box('Boat', 'Heron', 640, 376, 190, 175),
	box('Boat', 'Tern', 900, 466, 230, 212),
	{
		...box('Quay', 'Old quay', 0, 430, 560, 70),
		outline: [0, 430, 500, 430, 560, 500, 0, 500],
	},
];

export const EVENING: readonly Label[] = [
	box('Boat', 'Heron', 180, 484, 220, 202),
	box('Boat', 'Skua', 820, 426, 150, 138),
];

/** The labels as the columns the viewer reads. */
export function tableOf(labels: readonly Label[]): Table {
	const text = (of: (label: Label) => string) => vectorFromArray(labels.map(of), new Utf8());
	const float = (of: (label: Label) => number) => vectorFromArray(labels.map(of), new Float32());
	return new Table({
		label: text(({ kind }) => kind),
		shape_type: text(({ outline }) => (outline ? 'polygon' : 'bbox')),
		x: float(({ x }) => x),
		y: float(({ y }) => y),
		width: float(({ width }) => width),
		height: float(({ height }) => height),
		polygon: vectorFromArray(
			labels.map(({ outline }) => outline ?? null),
			new List(new Field('item', new Float32())),
		),
	});
}
