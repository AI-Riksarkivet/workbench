/**
 * A set-up's reads of a table nobody stamped, from the viewer's derived doors as the person
 * (`viewer.api.v1.endpoints.derived_views`): a table's profile, which the set-up forms suggest from, and the
 * Atlas's points, the Graph's nodes and edges and the Tree's hierarchy the picked columns draw. Each answer
 * says how much of the table it read, whether that was a sample, and what it cut.
 *
 * A set-up form asks only the check doors, which read the profile's sample of the table, never the whole
 * view (`graphCheck`, `treeCheck`); a node's rows come from the door that counted them (`nodeRows`), by the
 * node's own key, so the Rows panel lists exactly the rows the node stands for.
 */
import * as v from 'valibot';
import type { Vector } from 'apache-arrow';
import type { Entry } from '@workbench/explorer-api/store';
import { query, stored } from '#lib/reads.svelte.ts';
import { answerEntry, readBytes, readJSON } from './client.ts';
import { orFail, plainPageOf, type PlainPage } from './datasets.api.ts';
import {
	graphEdgesOf,
	graphNodesOf,
	type GraphEdges,
	type GraphNodes,
} from '@workbench/explorer-api';
import { grownFrom, pathsOf, type Grown } from './graph.api.ts';
import { serviceUrl } from './services.ts';
import { setupQuery, type AtlasSetup, type GraphSetup, type TreeSetup } from './setups.ts';

const Extent = v.object({
	total: v.number(),
	read: v.number(),
	sampled: v.boolean(),
	cut: v.nullable(v.string()),
});
export type Extent = v.InferOutput<typeof Extent>;

const ProfiledColumn = v.object({
	name: v.string(),
	kind: v.string(),
	dim: v.nullable(v.number()),
	distinct: v.nullable(v.number()),
	distinct_capped: v.boolean(),
	nulls: v.number(),
	separator: v.nullable(v.string()),
	separated: v.number(),
	examples: v.array(v.string()),
	refers_to: v.record(v.string(), v.number()),
});

const TableProfile = v.object({
	table: v.string(),
	version: v.number(),
	committed_at: v.string(),
	extent: Extent,
	columns: v.array(ProfiledColumn),
});
export type TableProfile = v.InferOutput<typeof TableProfile>;

const GraphDiagnostics = v.object({
	extent: Extent,
	nodes: v.number(),
	edges: v.number(),
	null_rows: v.number(),
	dropped_weights: v.number(),
	self_loops: v.number(),
	unmatched_targets: v.number(),
	mixed_types: v.boolean(),
	clipped_keys: v.number(),
	cut_nodes: v.number(),
	cut_edges: v.number(),
});
export type GraphDiagnostics = v.InferOutput<typeof GraphDiagnostics>;

/** A set-up graph's nodes as columns: `id` is each node's typed key (`i:7` for an integer, `s:7` for text), which
 *  its rows are read by; `rows` how many rows name it, `first` the first of them. */
export interface DerivedNodes extends GraphNodes {
	rows: Float64Array;
	first: Float64Array;
}

export interface DerivedGraph {
	built: boolean;
	nodes: DerivedNodes;
	edges: GraphEdges;
	diagnostics: GraphDiagnostics;
}

/** A tree's node: `id` is its opaque key (absent on a "more" leaf), `rows` the rows at or below it. */
export interface DerivedTreeNode {
	name: string;
	id?: string | undefined;
	value?: number | undefined;
	rows: number;
	first?: number | undefined;
	children?: DerivedTreeNode[] | undefined;
}

const TreeNode: v.GenericSchema<DerivedTreeNode> = v.lazy(() =>
	v.object({
		name: v.string(),
		id: v.optional(v.string()),
		value: v.optional(v.number()),
		rows: v.number(),
		first: v.optional(v.number()),
		children: v.optional(v.array(TreeNode)),
	}),
);

const TreeDiagnostics = v.object({
	extent: Extent,
	nodes: v.number(),
	roots: v.number(),
	orphans: v.number(),
	cycles: v.number(),
	null_rows: v.number(),
	dropped_sizes: v.number(),
	clipped: v.number(),
	depth: v.number(),
	cut_nodes: v.number(),
});
export type TreeDiagnostics = v.InferOutput<typeof TreeDiagnostics>;

const DerivedTree = v.object({
	built: v.boolean(),
	hierarchy: TreeNode,
	noise_label: v.string(),
	diagnostics: TreeDiagnostics,
});
export type DerivedTree = v.InferOutput<typeof DerivedTree>;

/** A page of the rows a node stands for, with what they were decided over. */
export type NodeRows = PlainPage & { extent: Extent | null };

/** Whether a tree node's key names the rows at it alone (its "(itself)" leaf) rather than at or below it. */
export function aloneKey(key: string): boolean {
	try {
		const parsed: unknown = JSON.parse(key);
		return (
			typeof parsed === 'object' && parsed !== null && 'alone' in parsed && parsed.alone === true
		);
	} catch {
		return false;
	}
}

/** The atlas's points decoded: float16 bits for the GPU, their float32 values for picking, each point's row. */
export interface DerivedPoints {
	count: number;
	extent: Extent;
	/** Rows read and left out: a position (or vector) that was no finite number. */
	dropped: number;
	method: 'columns' | 'pca';
	/** The share of the variance a projection keeps; null for picked coordinates. */
	variance: number | null;
	x: Float32Array;
	y: Float32Array;
	xBits: Uint16Array;
	yBits: Uint16Array;
	rowid: Float64Array;
	color:
		| { kind: 'category'; codes: Int32Array; labels: string[] }
		| { kind: 'number'; values: Float32Array }
		| null;
	label: { codes: Int32Array; labels: string[] } | null;
}

interface TableArgs {
	dataset: string;
	table: string;
	/** The version as a read names it (`writtenVersion`, `./reading.ts`). */
	version: string;
}

const tablePath = ({ dataset, table }: TableArgs, read: string): string =>
	`/api/datasets/${encodeURIComponent(dataset)}/tables/${encodeURIComponent(table)}/${read}`;

function withVersion(params: URLSearchParams, version: string): string {
	params.set('version', version);
	return params.toString();
}

export const tableProfile = query('unchecked', async (args: TableArgs) => {
	const url = serviceUrl(
		'viewer',
		`${tablePath(args, 'profile')}?${withVersion(new URLSearchParams(), args.version)}`,
	);
	return orFail(await readJSON(url, TableProfile, 'the viewer'));
});

export const derivedGraph = stored('unchecked', async (args: TableArgs & { setup: GraphSetup }) => {
	const url = serviceUrl(
		'viewer',
		`${tablePath(args, 'graph')}?${withVersion(setupQuery(args.setup), args.version)}`,
	);
	const entry = answerEntry('derived-graph', url, orFail(await readBytes(url, 'the viewer')));
	return entry.derive('derived-graph', (answer): DerivedGraph => {
		const nodes = answer.part('nodes');
		const edges = answer.part('edges');
		const diagnostics = v.safeParse(GraphDiagnostics, nodes?.metaJson('diagnostics'));
		if (!nodes || !edges || !diagnostics.success) {
			throw new Error('the graph answer does not hold its nodes, its edges and their diagnostics');
		}
		return {
			built: nodes.meta('built') !== 'false',
			nodes: { ...graphNodesOf(nodes), rows: nodes.numbers('rows'), first: nodes.numbers('first') },
			edges: graphEdgesOf(edges),
			diagnostics: diagnostics.output,
		};
	});
});

/** The neighbours of a set-up graph's node past those `shown`, and the shortest paths between two of its nodes, in the
 *  read the graph was drawn from. */
export const derivedNeighbours = (
	args: TableArgs & { setup: GraphSetup },
	key: string,
	shown: readonly string[],
	limit: number,
): Promise<Grown> =>
	grownFrom(
		serviceUrl(
			'viewer',
			`${tablePath(args, 'graph/neighbours')}?${withVersion(new URLSearchParams(), args.version)}`,
		),
		{ ...Object.fromEntries(setupQuery(args.setup)), key, shown, limit },
	);

export const derivedPaths = stored(
	'unchecked',
	async (args: TableArgs & { setup: GraphSetup; from: string; to: string }) => {
		const params = setupQuery(args.setup);
		params.set('start', args.from);
		params.set('end', args.to);
		const url = serviceUrl(
			'viewer',
			`${tablePath(args, 'graph/paths')}?${withVersion(params, args.version)}`,
		);
		const entry = answerEntry('graph-paths', url, orFail(await readBytes(url, 'the viewer')));
		return entry.derive('graph-paths', () => pathsOf(entry, args.from, args.to));
	},
);

export const derivedTree = query('unchecked', async (args: TableArgs & { setup: TreeSetup }) => {
	const url = serviceUrl(
		'viewer',
		`${tablePath(args, 'tree')}?${withVersion(setupQuery(args.setup), args.version)}`,
	);
	return orFail(await readJSON(url, DerivedTree, 'the viewer'));
});

/** What a graph set-up's columns hold in the profile's sample alone: the form's diagnostics. */
export const graphCheck = query('unchecked', async (args: TableArgs & { setup: GraphSetup }) => {
	const url = serviceUrl(
		'viewer',
		`${tablePath(args, 'graph/check')}?${withVersion(setupQuery(args.setup), args.version)}`,
	);
	return orFail(await readJSON(url, GraphDiagnostics, 'the viewer'));
});

/** What a tree set-up's columns hold in the profile's sample alone: the form's diagnostics. */
export const treeCheck = query('unchecked', async (args: TableArgs & { setup: TreeSetup }) => {
	const url = serviceUrl(
		'viewer',
		`${tablePath(args, 'tree/check')}?${withVersion(setupQuery(args.setup), args.version)}`,
	);
	return orFail(await readJSON(url, TreeDiagnostics, 'the viewer'));
});

/** The node a Rows panel lists: which panel's, its key, and the set-up it was drawn from. */
export type NodePick =
	| {
			of: 'graph';
			key: string;
			setup: GraphSetup;
			/** The rest of a selection of several nodes, whose rows are listed with `key`'s. */
			with?: readonly string[];
	  }
	| { of: 'tree'; key: string; setup: TreeSetup };

/** One page of the rows a graph's or a tree's node stands for, decided by the door that counted them. */
export const nodeRows = stored(
	'unchecked',
	async (args: TableArgs & { node: NodePick; offset: number; limit: number }) => {
		const params = setupQuery(args.node.setup);
		params.set('key', args.node.key);
		if (args.node.of === 'graph') for (const key of args.node.with ?? []) params.append('key', key);
		params.set('offset', String(args.offset));
		params.set('limit', String(args.limit));
		const url = serviceUrl(
			'viewer',
			`${tablePath(args, `${args.node.of}/rows`)}?${withVersion(params, args.version)}`,
		);
		const entry = answerEntry('node-rows', url, orFail(await readBytes(url, 'the viewer')));
		return entry.derive('node-rows', (): NodeRows => {
			const page = plainPageOf(entry);
			const extent = v.safeParse(Extent, page.meta['extent']);
			return { ...page, extent: extent.success ? extent.output : null };
		});
	},
);

export const derivedPoints = stored(
	'unchecked',
	async (args: TableArgs & { setup: AtlasSetup }) => {
		const url = serviceUrl(
			'viewer',
			`${tablePath(args, 'atlas')}?${withVersion(setupQuery(args.setup), args.version)}`,
		);
		const entry = answerEntry('derived-points', url, orFail(await readBytes(url, 'the viewer')));
		return entry.derive('derived-points', decodePoints, pointsBytes);
	},
);

/** The bytes the decoded points hold beyond the answer: their float32 positions and row ids, and the codes copied. */
function pointsBytes(points: DerivedPoints): number {
	return (
		points.x.byteLength +
		points.y.byteLength +
		points.rowid.byteLength +
		(points.label?.codes.byteLength ?? 0) +
		(points.color?.kind === 'category' ? points.color.codes.byteLength : 0)
	);
}

function float16(bits: Uint16Array): Float32Array {
	const out = new Float32Array(bits.length);
	for (let i = 0; i < bits.length; i++) {
		const h = bits[i]!;
		const exponent = (h & 0x7c00) >> 10;
		const fraction = (h & 0x03ff) / 1024;
		const sign = h & 0x8000 ? -1 : 1;
		out[i] =
			exponent === 0x1f
				? sign * (fraction ? Number.NaN : Infinity)
				: exponent === 0
					? sign * 6.103515625e-5 * fraction
					: sign * 2 ** (exponent - 15) * (1 + fraction);
	}
	return out;
}

function dictionary(vector: Vector | null): { codes: Int32Array; labels: string[] } | null {
	if (!vector) return null;
	const codes = new Int32Array(vector.length);
	let labels: string[] = [];
	let at = 0;
	for (const data of vector.data) {
		if (data.dictionary && labels.length === 0) labels = data.dictionary.toArray() as string[];
		codes.set((data.values as Int32Array).subarray(0, data.length), at);
		at += data.length;
	}
	return { codes, labels };
}

/** The atlas door's Arrow answer, read; a payload missing what the map draws is refused. */
function decodePoints(entry: Entry): DerivedPoints {
	const { table } = entry.rows;
	const meta = table.schema.metadata;
	const xBits = (table.getChild('x')?.toArray() ?? new Uint16Array()) as Uint16Array;
	const yBits = (table.getChild('y')?.toArray() ?? new Uint16Array()) as Uint16Array;
	const rowids = table.getChild('rowid');
	const count = Number(meta.get('count') ?? table.numRows);
	if (xBits.length !== count || yBits.length !== count || !rowids || rowids.length !== count) {
		throw new Error('the atlas answer does not hold one position and row per point');
	}
	const rowid = new Float64Array(count);
	let i = 0;
	for (const id of rowids) rowid[i++] = Number(id);
	const colour = table.getChild('color');
	const colourKind = meta.get('color_kind');
	const variance = meta.get('variance');
	return {
		count,
		extent: {
			total: Number(meta.get('total') ?? count),
			read: Number(meta.get('read') ?? count),
			sampled: meta.get('sampled') === 'true',
			cut: meta.get('cut') ?? null,
		},
		dropped: Number(meta.get('dropped') ?? 0),
		method: meta.get('method') === 'pca' ? 'pca' : 'columns',
		variance: variance === undefined ? null : Number(variance),
		x: float16(xBits),
		y: float16(yBits),
		xBits,
		yBits,
		rowid,
		color:
			colour && colourKind === 'number'
				? { kind: 'number', values: colour.toArray() as Float32Array }
				: colour
					? { kind: 'category', ...dictionary(colour)! }
					: null,
		label: dictionary(table.getChild('label')),
	};
}
