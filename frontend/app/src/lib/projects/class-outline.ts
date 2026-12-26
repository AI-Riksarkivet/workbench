/**
 * A list of classes being edited, as an outline: each row has a level, and stands under the nearest row before it that is
 * one higher. So a row renamed, or not named yet, keeps the ones under it, and the list is always one the annotator can
 * take: no class under itself, none under one that is not there, none past the deepest level. Pure; every change answers
 * a new list, and the same one where there is nothing to do.
 */

/** The deepest a class may stand, 0 being the top (`annotator.projects.ontology.MAX_LEVELS`). */
export const DEEPEST = 4;

export interface OutlineRow {
	readonly level?: number;
	/** Whether it only holds the ones under it: true of a row that has some alone. */
	readonly group?: boolean;
}

export const levelOf = (row: OutlineRow | undefined): number => row?.level ?? 0;

/** Where the branch of row `i` ends: the first row after it that is not under it. */
function branchEnd(rows: readonly OutlineRow[], i: number): number {
	let end = i + 1;
	while (end < rows.length && levelOf(rows[end]) > levelOf(rows[i])) end += 1;
	return end;
}

/** The row that row `i` stands under, or -1. */
export function parentOf(rows: readonly OutlineRow[], i: number): number {
	const level = levelOf(rows[i]);
	for (let j = i - 1; level > 0 && j >= 0; j -= 1) if (levelOf(rows[j]) === level - 1) return j;
	return -1;
}

/** How many rows stand under row `i`. */
export const under = (rows: readonly OutlineRow[], i: number): number => branchEnd(rows, i) - i - 1;

/** `row` at `level`, which a row at the top does not name. */
const at = <R extends OutlineRow>(row: R, level: number): R => {
	const { level: _, ...rest } = row;
	return (level > 0 ? { ...rest, level } : rest) as R;
};

/** `rows`, none of which only groups others with none under it. */
const settled = <R extends OutlineRow>(rows: readonly R[]): R[] =>
	rows.map((row, i) => {
		if (!row.group || under(rows, i) > 0) return row;
		const { group: _, ...rest } = row;
		return rest as R;
	});

/** Where row `i` stands once its branch is under row `to`, or at the top's end for -1. */
export function placeUnder(rows: readonly OutlineRow[], i: number, to: number): number {
	const into = to < 0 ? rows.length : branchEnd(rows, to);
	return into > i ? into - (branchEnd(rows, i) - i) : into;
}

/** Where row `i` stands once its branch is taken out from under the row it stands under. */
export const placeOut = (rows: readonly OutlineRow[], i: number): number =>
	branchEnd(rows, parentOf(rows, i)) - (branchEnd(rows, i) - i);

/** The branch of row `i` put under row `to` as its last, or at the top's end for -1; as it is where that would put a class
 *  under itself or past the deepest level. */
export function putUnder<R extends OutlineRow>(
	rows: readonly R[],
	i: number,
	to: number,
): readonly R[] {
	const end = branchEnd(rows, i);
	if ((to >= i && to < end) || !fits(rows, i, to) || parentOf(rows, i) === to) return rows;
	const by = (to < 0 ? 0 : levelOf(rows[to]) + 1) - levelOf(rows[i]);
	const moved = rows.slice(i, end).map((row) => at(row, levelOf(row) + by));
	const left = [...rows.slice(0, i), ...rows.slice(end)];
	const place = placeUnder(rows, i, to);
	return settled([...left.slice(0, place), ...moved, ...left.slice(place)]);
}

/** Whether the branch of row `i` is no deeper than a class may stand once it is under row `to`. */
function fits(rows: readonly OutlineRow[], i: number, to: number): boolean {
	const deepest = Math.max(...rows.slice(i, branchEnd(rows, i)).map(levelOf)) - levelOf(rows[i]);
	return (to < 0 ? 0 : levelOf(rows[to]) + 1) + deepest <= DEEPEST;
}

/** The rows that row `i` may be put under: not those of its own branch, nor the one it stands under. */
export const mayStandUnder = (rows: readonly OutlineRow[], i: number): number[] => {
	const end = branchEnd(rows, i);
	return rows.flatMap((_, to) =>
		(to < i || to >= end) && to !== parentOf(rows, i) && fits(rows, i, to) ? to : [],
	);
};

/** Row `i` one level in, under the row before it at its own level; as it is where there is none. */
export function nest<R extends OutlineRow>(rows: readonly R[], i: number): readonly R[] {
	for (let to = i - 1; to >= 0 && levelOf(rows[to]) >= levelOf(rows[i]); to -= 1)
		if (levelOf(rows[to]) === levelOf(rows[i])) return putUnder(rows, i, to);
	return rows;
}

/** Row `i` one level out: after the branch of the row it stood under, beside it; as it is at the top. */
export function unnest<R extends OutlineRow>(rows: readonly R[], i: number): readonly R[] {
	const parent = parentOf(rows, i);
	if (parent < 0) return rows;
	const [end, past] = [branchEnd(rows, i), branchEnd(rows, parent)];
	return settled([
		...rows.slice(0, i),
		...rows.slice(end, past),
		...rows.slice(i, end).map((row) => at(row, levelOf(row) - 1)),
		...rows.slice(past),
	]);
}

/** Row `i` and every one under it, gone. */
export const without = <R extends OutlineRow>(rows: readonly R[], i: number): R[] =>
	settled([...rows.slice(0, i), ...rows.slice(branchEnd(rows, i))]);

/** `classes`, in their tree's order (each after the one it stands under, siblings as listed), each with its level; one
 *  whose parent is not among them stands at the top, and those under a name that two have stand under the first. */
export function outlined<C extends { readonly name: string; readonly parent?: string | null }>(
	classes: readonly C[],
): (C & OutlineRow)[] {
	const names = new Set(classes.map((c) => c.name));
	const out: (C & OutlineRow)[] = [];
	const walked = new Set<string>();
	const walk = (parent: string | null, level: number): void => {
		for (const c of classes)
			if ((c.parent && names.has(c.parent) ? c.parent : null) === parent) {
				out.push(level > 0 ? { ...c, level } : c);
				if (level < DEEPEST && !walked.has(c.name)) {
					walked.add(c.name);
					walk(c.name, level + 1);
				}
			}
	};
	walk(null, 0);
	return out;
}

/** What Tab does in the name of row `i`, and Shift+Tab (`out`): the rows, and where the row then is; null where it moves
 *  nothing, and the key goes on to the next field. */
export function tabbed<R extends OutlineRow>(
	rows: readonly R[],
	i: number,
	out: boolean,
): { rows: readonly R[]; at: number } | null {
	const next = out ? unnest(rows, i) : nest(rows, i);
	if (next === rows) return null;
	return { rows: next, at: out ? placeOut(rows, i) : i };
}
