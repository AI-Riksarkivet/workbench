/** The points the suite's maps draw: one source read in a chunk, and a table held in memory whose number has no value. */
import type { Points, PointSource } from '@workbench/atlas';
import { atlasAssemblyOf } from '@workbench/atlas/points';
import { store, type Entry } from '@workbench/arrow/store';
import {
	Dictionary,
	Float32,
	Int32,
	Table,
	tableToIPC,
	Utf8,
	vectorFromArray,
	type Vector,
} from 'apache-arrow';

/** A square of points, `SIDE` a side. */
const SIDE = 20;
const COUNT = SIDE * SIDE;
const across = (i: number): number => i % SIDE;
const down = (i: number): number => Math.floor(i / SIDE);
const every = <T>(of: (i: number) => T): T[] => Array.from({ length: COUNT }, (_, i) => of(i));

function answer(columns: Record<string, Vector>, said: Record<string, number>): Uint8Array {
	const table = new Table(columns);
	for (const [name, value] of Object.entries(said)) table.schema.metadata.set(name, String(value));
	return tableToIPC(table, 'stream');
}

/** The points in a chunk, of no document. The page holds the manifest's answer once, as it holds any read it repeats. */
let manifest: Entry | null = null;
/** Answered once both maps have asked, so each opened before either held the chunk. */
let askedBy = 0;
const both = Promise.withResolvers<void>();
export const chunked: PointSource = {
	name: 'square',
	open: () => {
		manifest ??= store.admit(
			'atlas-manifest',
			'square',
			'1',
			answer(
				{
					id: vectorFromArray(['only'], new Utf8()),
					fragment: vectorFromArray([0], new Int32()),
					start: vectorFromArray([0], new Int32()),
					end: vectorFromArray([COUNT], new Int32()),
					rows: vectorFromArray([COUNT], new Int32()),
					bytes: vectorFromArray([COUNT * 12], new Int32()),
				},
				{ count: COUNT, whole: COUNT, detail: 0 },
			),
		);
		const shape = { identity: ['id'], clustered: false, channels: ['half'] };
		return Promise.resolve(atlasAssemblyOf(manifest, 'square', shape));
	},
	chunk: async () => {
		if (++askedBy === 2) both.resolve();
		await both.promise;
		const ids = every((i) => i);
		const halves = every((i) => (across(i) < SIDE / 2 ? 'left' : 'right'));
		return answer(
			{
				x: vectorFromArray(every(across), new Float32()),
				y: vectorFromArray(every(down), new Float32()),
				'key:id': vectorFromArray(ids, new Int32()),
				'channel:half': vectorFromArray(halves, new Dictionary(new Utf8(), new Int32())),
			},
			{ count: COUNT, min_x: 0, min_y: 0, max_x: SIDE - 1, max_y: SIDE - 1 },
		);
	},
};

const square: Points = {
	count: COUNT,
	x: Float32Array.from(every(across)),
	y: Float32Array.from(every(down)),
	numbers: { loudness: new Float32Array(COUNT).fill(Number.NaN) },
	identity: (i) => [i],
};
export const unmeasured: PointSource = { name: 'unmeasured', points: square };
