/**
 * The points a map draws: what they are ({@link Points}), and how a space's are put together from its manifest, its
 * chunks and, past what a page reads whole, its sample ({@link AtlasAssembly}; the package's README says what each
 * holds).
 */
import { axisColumn } from '@workbench/arrow/columns';
import { chunksOf, overlaps, type Box, type ChunkRef } from '@workbench/arrow/chunks';
import { whole, type Rows } from '@workbench/arrow/rows';
import type { Entry } from '@workbench/arrow/store';
import { DataType, type Vector } from 'apache-arrow';

export type { Box, ChunkRef };

/** A factorized (codes, labels) pair from one Arrow DICTIONARY column. */
export interface DictColumn {
	codes: Int32Array;
	labels: string[];
}

/** One value a point of a field its item is named by, as a row's cell of it is read. */
type KeyColumn = (number | string)[];

/** What names a point: its key's values, in the key's order. */
export type Identity = readonly (number | string)[];

/**
 * The points a map draws, one value an index in every column. A table small enough to hold may be given as such; a
 * space's are assembled ({@link AtlasAssembly}). A value is replaced, never changed in place, by another over the same
 * arrays where more of them arrived.
 */
export interface Points {
	/** How many points the arrays hold room for. */
	count: number;
	/** How many points there are in all, as far as the page knows; `count` where it is left out. */
	total?: number;
	x: Float32Array;
	y: Float32Array;
	/** Each point's stable row id. */
	rowid?: number[] | Float64Array;
	/** Each point's cluster, below 0 for none. */
	cluster?: Int32Array;
	/** The categories the points may be coloured by, by name; an empty label is no category. */
	channels?: Record<string, DictColumn>;
	/** Those of the channels that say what the points are about, the broadest first: the map names its regions by them, the
	 *  finer ones as the reader comes closer. */
	topics?: readonly string[];
	/** The numbers they may be coloured by, by name; one that is not finite is drawn as no category is. */
	numbers?: Record<string, Float32Array>;
	/** One byte a point, set where it has arrived; absent where every point has. One not yet arrived has no position, no
	 *  identity and no codes, and is not drawn. */
	loaded?: Uint8Array;
	/** Where the points are drawn from a sample: how many of the first are the sample's, and how many of the source's rows
	 *  each of those stands for. One is drawn no more (`loaded`) while the rows round it are held themselves, each of which
	 *  stands for itself. */
	sample?: {
		count: number;
		each: number;
		/** What the channel `name` says of every one of the sample's, null their clusters: those drawn no more too, whose
		 *  own codes say none. The same whatever part of the source is held. */
		codesOf(name: string | null): Int32Array;
	};
	/** The state of the source they are of, where it has one: what is read beside them is read again for another. */
	version?: string;
	/** Whether they are grouped, said where `cluster` may be yet to arrive. */
	clustered?: boolean;
	/** What names point `i`; null where it has not arrived. */
	identity(i: number): Identity | null;
	/** The groups the points stand in (a document's), by which one is found from its key without a key being made of every
	 *  other; left out, every point's is made when one is first looked up. */
	grouping?: {
		/** Each point's group, a whole number from 0; below 0 where it has not arrived. */
		groups: Int32Array;
		/** The groups a point with the key `key` ({@link keyOf}) may stand in. */
		of(key: string): readonly number[];
	};
}

/** A point's key as the selection, the filter and the point centred on name it: its identity's values as text. */
export const keyOf = (identity: Identity): string => identity.join('|');

/** The box points held in memory lie in, those without a finite place left out; a unit about the origin where there are
 *  none. */
export function extentOf({ x, y, count }: Points): Box {
	const box = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
	for (let i = 0; i < count; i++) {
		const [px, py] = [x[i]!, y[i]!];
		if (!Number.isFinite(px) || !Number.isFinite(py)) continue;
		box.minX = Math.min(box.minX, px);
		box.minY = Math.min(box.minY, py);
		box.maxX = Math.max(box.maxX, px);
		box.maxY = Math.max(box.maxY, py);
	}
	return Number.isFinite(box.minX) ? box : { minX: -1, minY: -1, maxX: 1, maxY: 1 };
}

/** How many of the source's rows each point stands for: 0 for one not drawn, so whatever part of a sampled source is held
 *  whole, a count by these leans to none of it. */
export function standsOf({ count, loaded, sample }: Points): Float32Array {
	const stands = new Float32Array(count).fill(1);
	if (sample) stands.fill(sample.each, 0, sample.count);
	if (loaded) for (let i = 0; i < count; i++) if (loaded[i] !== 1) stands[i] = 0;
	return stands;
}

/** The points of a space as {@link AtlasAssembly} holds them. */
export interface AtlasPoints extends Points {
	space?: string;
	channels: Record<string, DictColumn>;
	docs: string[];
	doc: Int32Array;
	rowid?: number[];
	/** The fields an item is named by after its document, by name. */
	keys: Record<string, KeyColumn>;
}

/** What names a space's points and tells them apart: which columns of its answers to read. */
export interface PointShape {
	/** The fields of a point's key, in order. */
	identity: readonly string[];
	/** The one of them the points are grouped by (a document, a film), sent as the column `doc`; the rest are
	 *  `key:<field>`. Left out where they are grouped by nothing: every field is a `key:` then. */
	document?: string;
	/** Whether its answers group it (`cluster`), known before the first of them arrives. */
	clustered: boolean;
	/** The channels it may be coloured by, each sent as `channel:<name>`. */
	channels: readonly string[];
	/** Those of them that are topics, the broadest first; none where it is left out. */
	topics?: readonly string[];
}

/** An answer whose columns disagree with its own count or manifest: nothing of it is drawn. */
class MalformedPoints extends Error {
	constructor(what: string) {
		super(`malformed atlas answer: ${what}`);
		this.name = 'MalformedPoints';
	}
}

function dictColumn(vec: Vector | null): DictColumn | null {
	if (!vec) return null;
	let labels: string[] = [];
	for (const d of vec.data) {
		if (d.dictionary && labels.length === 0) labels = d.dictionary.toArray() as string[];
	}
	return { codes: concatInt32(vec), labels };
}

function concatInt32(vec: Vector): Int32Array {
	const chunks = vec.data;
	if (chunks.length === 1) return (chunks[0]!.values as Int32Array).subarray(0, chunks[0]!.length);
	let total = 0;
	for (const d of chunks) total += d.length;
	const out = new Int32Array(total);
	let off = 0;
	for (const d of chunks) {
		out.set((d.values as Int32Array).subarray(0, d.length), off);
		off += d.length;
	}
	return out;
}

function int32Column(vec: Vector | null): Int32Array {
	return (vec?.toArray() ?? new Int32Array()) as Int32Array;
}

function numberColumn(vec: Vector | null): number[] {
	if (!vec) return [];
	const out: number[] = [];
	for (const v of vec) out.push(Number(v));
	return out;
}

/** A key field's values as a row's cells are read, so a point and its row are named alike: a number, or as text the
 *  digits of one no `number` holds. A key that is no number is sent as a dictionary of its texts. */
function keyColumn(vec: Vector): KeyColumn {
	if (!DataType.isDictionary(vec.type)) {
		const out: KeyColumn = [];
		for (const value of vec) out.push(whole(value) as number | string);
		return out;
	}
	const { codes, labels } = dictColumn(vec)!;
	return Array.from(codes, (code) => labels[code] ?? '');
}

/** What a key column holds of a point that has not arrived: of the kind it holds of those that have, which `values`
 *  shows, so a column of numbers stays one of numbers. */
const noKey = (values: KeyColumn): number | string =>
	typeof values[0] === 'string' ? '' : Number.NaN;

function decodeAtlasPoints(table: Rows['table'], shape: PointShape): Omit<AtlasPoints, 'identity'> {
	const md = table.schema.metadata;

	const count = Number(md.get('count') ?? table.numRows);
	const spaceMeta = md.get('space');

	const doc = dictColumn(table.getChild('doc'));
	if (!doc && shape.document !== undefined) throw new MalformedPoints('no doc column');

	// Non-doc identity key columns, by field name, each sent as `key:<field>`.
	const keys: Record<string, KeyColumn> = {};
	for (const field of shape.identity) {
		if (field === shape.document) continue;
		const col = table.getChild(`key:${field}`);
		if (col) keys[field] = keyColumn(col);
	}

	// Declared categorical channels, by channel name, each sent as `channel:<name>`.
	const channels: Record<string, DictColumn> = {};
	for (const name of shape.channels) {
		const col = dictColumn(table.getChild(`channel:${name}`));
		if (col) channels[name] = col;
	}

	const data: Omit<AtlasPoints, 'identity'> = {
		count,
		docs: doc?.labels ?? [],
		doc: doc?.codes ?? new Int32Array(count).fill(-1),
		x: axisColumn(table.getChild('x')),
		y: axisColumn(table.getChild('y')),
		keys,
		channels,
	};
	if (spaceMeta) data.space = spaceMeta;
	const rowid = table.getChild('rowid');
	if (rowid) data.rowid = numberColumn(rowid);
	const cluster = table.getChild('cluster');
	if (cluster) data.cluster = int32Column(cluster);

	if (!Number.isFinite(data.count) || data.count < 0) {
		throw new MalformedPoints(`count ${md.get('count')} is no row count`);
	}
	// Every per-point column must hold one value per point: a short one would read past its end and
	// draw, select or open the wrong row.
	const lengths: [string, number][] = [
		['x', data.x.length],
		['y', data.y.length],
		['doc', data.doc.length],
		...(data.rowid ? [['rowid', data.rowid.length] as [string, number]] : []),
		...(data.cluster ? [['cluster', data.cluster.length] as [string, number]] : []),
		...Object.entries(keys).map(([name, col]): [string, number] => [name, col.length]),
		...Object.entries(channels).map(([name, col]): [string, number] => [name, col.codes.length]),
	];
	for (const [name, length] of lengths) {
		if (length !== data.count) {
			throw new MalformedPoints(`column ${name} holds ${length} values for ${data.count} points`);
		}
	}
	return data;
}

/** What the atlas's manifest says of a space : its chunks,
 *  the rows in all, the box the chunks it bounds lie in, and how many points a page reads whole and holds in detail. */
export interface AtlasManifest {
	space?: string;
	/** The rows in all: the most points the space holds (a row with no position is no point). */
	count: number;
	/** The table version the chunks were planned at, as its sample's read names it; null where the answer names none. */
	version: string | null;
	chunks: ChunkRef[];
	/** The box every chunk the manifest bounds lies in; null where it bounds none. */
	box: Box | null;
	/** The most points the page reads whole; a space past it is drawn from its sample first. */
	whole: number;
	/** The most points of a sampled space held in detail at once. */
	detail: number;
}

/** The union of `boxes`, or null where there is none. */
function unionOf(boxes: Iterable<Box | null>): Box | null {
	const box = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
	for (const b of boxes) {
		if (!b) continue;
		box.minX = Math.min(box.minX, b.minX);
		box.minY = Math.min(box.minY, b.minY);
		box.maxX = Math.max(box.maxX, b.maxX);
		box.maxY = Math.max(box.maxY, b.maxY);
	}
	return Number.isFinite(box.minX) ? box : null;
}

/** A whole number the manifest's metadata says, or `fallback` where it says none. */
function countMeta(rows: Rows, key: string, fallback: number): number {
	const raw = rows.meta(key);
	if (raw === null || raw === undefined) return fallback;
	const n = Number(raw);
	if (!Number.isInteger(n) || n < 0) throw new MalformedPoints(`${key} ${raw}`);
	return n;
}

/** The atlas's manifest of `space`, read once per entry. */
export function atlasManifestOf(entry: Entry): AtlasManifest {
	return entry.derive('atlas-manifest', ({ rows }) => {
		const chunks = chunksOf(rows);
		const space = rows.meta('space');
		return {
			...(space ? { space } : {}),
			count: countMeta(rows, 'count', 0),
			version: rows.meta('version') ?? null,
			chunks,
			box: unionOf(chunks.map((c) => c.box)),
			whole: countMeta(rows, 'whole', Number.MAX_SAFE_INTEGER),
			detail: countMeta(rows, 'detail', 0),
		};
	});
}

/** Whether a space of `manifest` is drawn from its sample first: past the points a page reads whole. */
export const isSampled = (manifest: AtlasManifest): boolean => manifest.count > manifest.whole;

/** The box a chunk's or a sample's own metadata says its points lie in, or null. */
function boxOfMeta(table: Rows['table']): Box | null {
	const md = table.schema.metadata;
	const [minX, minY, maxX, maxY] = ['min_x', 'min_y', 'max_x', 'max_y'].map((k) =>
		md.has(k) ? Number(md.get(k)) : Number.NaN,
	) as [number, number, number, number];
	return [minX, minY, maxX, maxY].every(Number.isFinite) ? { minX, minY, maxX, maxY } : null;
}

/**
 * A space's points as they arrive, in arrays of a fixed size whose indices do not move while a point is held.
 *
 * A space within the points a page reads whole ({@link AtlasManifest.whole}) is laid out in the manifest's order: each
 * chunk at its place (the rows before it in the manifest come first, whichever chunk arrived first), so a point's index
 * is the same however its chunks arrived. A space past it is **sampled**: its sample's points first, then an arena of
 * slots, each the size of the manifest's largest chunk and as many as {@link AtlasManifest.detail} points hold, into
 * which the chunks that fill the view are written, one a slot, and from which they are released when the view leaves
 * them ({@link AtlasAssembly.wanted}, {@link AtlasAssembly.release}). A slot fits any chunk, so a chunk the view wants
 * always finds room once those it no longer wants are released, whatever the sizes held before (a fragment's last chunk
 * is short, and a chunk's rows with no position are no points); a sample point whose chunk is held is not drawn, since
 * the chunk draws it. Each chunk's own dictionaries are read against
 * one list per channel and of the docs seen, so a code means one thing across chunks.
 */
export class AtlasAssembly {
	readonly manifest: AtlasManifest;
	/** Whether the space is drawn from its sample first. */
	readonly sampled: boolean;
	readonly #shape: PointShape;
	readonly #sample: Entry | null;
	/** Whether a map draws it now. */
	#drawn = false;
	readonly #order = new Map<string, number>();
	/** Where each placed chunk lies: its first index and the indices it may take. */
	readonly #placed = new Map<string, { at: number; size: number }>();
	/** How many points each written chunk holds. */
	readonly #filled = new Map<string, number>();
	/** The points a slot of the detail arena holds, and the first index of each slot free, lowest last. */
	#slot = 0;
	#free: number[] = [];
	/** The sample's points, by the chunk whose rows they are. */
	readonly #sampleOf = new Map<string, Uint32Array>();
	/** The cluster and channel codes of the sample points a held chunk hides, kept to be drawn again at its release: a
	 *  hidden point has none, so no legend counts it and no cluster's selection takes it. */
	readonly #hiddenCodes = new Map<
		string,
		{ cluster: Int32Array; channels: Record<string, Int32Array> }
	>();
	/** The boxes chunks said of themselves, and those their sample points bound. */
	readonly #learned = new Map<string, Box>();
	readonly #sampleBox = new Map<string, Box>();
	readonly #sampleCount: number;
	readonly #docIndex = new Map<string, number>();
	readonly #labelIndex: Record<string, Map<string, number>> = {};
	readonly #seen = new Set<string>();
	readonly #points: Omit<AtlasPoints, 'identity'> & { rowid: number[] };
	#hasRowid = false;
	#hasCluster = false;

	constructor(manifest: AtlasManifest, shape: PointShape, sample: Entry | null = null) {
		this.manifest = manifest;
		this.#shape = shape;
		this.#sample = sample;
		this.sampled = sample !== null;
		manifest.chunks.forEach((chunk, i) => this.#order.set(chunk.id, i));
		const sampleTable = sample?.rows.table ?? null;
		this.#sampleCount = sampleTable
			? Number(sampleTable.schema.metadata.get('count') ?? sampleTable.numRows)
			: 0;
		const each = Number(sampleTable?.schema.metadata.get('each') ?? Number.NaN);
		if (sampleTable && !(each >= 1))
			throw new MalformedPoints('the sample does not say how many rows a point stands for');
		let n: number;
		if (this.sampled) {
			this.#slot = Math.max(1, ...manifest.chunks.map((chunk) => chunk.rows));
			const slots = Math.floor(manifest.detail / this.#slot);
			n = this.#sampleCount + slots * this.#slot;
			for (let k = slots - 1; k >= 0; k--) this.#free.push(this.#sampleCount + k * this.#slot);
		} else {
			let at = 0;
			for (const chunk of manifest.chunks) {
				this.#placed.set(chunk.id, { at, size: chunk.rows });
				at += chunk.rows;
			}
			n = at;
		}
		const channels: Record<string, DictColumn> = {};
		for (const name of shape.channels) {
			channels[name] = { codes: new Int32Array(n).fill(-1), labels: [] };
			this.#labelIndex[name] = new Map();
		}
		this.#points = {
			count: n,
			total: manifest.count,
			x: new Float32Array(n).fill(Number.NaN),
			y: new Float32Array(n).fill(Number.NaN),
			docs: [],
			doc: new Int32Array(n).fill(-1),
			rowid: new Array<number>(n).fill(Number.NaN),
			cluster: new Int32Array(n).fill(-1),
			// Made by the first chunk written, which tells whether a field's keys are numbers or texts.
			keys: {},
			channels,
			loaded: new Uint8Array(n),
			...(this.sampled
				? {
						sample: {
							count: this.#sampleCount,
							each,
							codesOf: (name: string | null) => this.#sampleCodes(name),
						},
					}
				: {}),
			...(manifest.version === null ? {} : { version: manifest.version }),
			...(manifest.space ? { space: manifest.space } : {}),
		};
		if (sampleTable) this.#addSample(sampleTable);
	}

	/**
	 * The assembly one map draws, until it calls {@link leave}: this one, with the points it already holds, or, while another
	 * map draws it, an empty one of the same manifest, whose chunks come from the page's store. A map writes the chunks its
	 * own view wants and lets the rest go, so two maps on one would each miss what the other wrote and lose what it let go.
	 */
	take(): AtlasAssembly {
		if (this.#drawn) return new AtlasAssembly(this.manifest, this.#shape, this.#sample).take();
		this.#drawn = true;
		return this;
	}

	/** The map that took it draws it no more. */
	leave(): void {
		this.#drawn = false;
	}

	/** The bytes its arrays hold (counted with the manifest's entry), a text key's own characters apart. */
	get bytes(): number {
		const p = this.#points;
		const n = p.count;
		const keyed = this.#shape.identity.filter((field) => field !== this.#shape.document);
		return (
			n * (4 + 4 + 4 + 8 + 4 + 1) + keyed.length * n * 8 + Object.keys(p.channels).length * n * 4
		);
	}

	/** Whether the chunk `id` is written and held. */
	has(id: string): boolean {
		return this.#filled.has(id);
	}

	/** The sample's points that are rows of the chunk `id` (none where the space is not sampled). */
	samplePoints(id: string): Uint32Array {
		return this.#sampleOf.get(id) ?? new Uint32Array();
	}

	/** The chunks written and held. */
	held(): string[] {
		return [...this.#filled.keys()];
	}

	/** The box `chunk`'s points lie in: the manifest's, else what the chunk said of itself, else what its sample points
	 *  bound (a box that may be smaller than its chunk's), else null. */
	boxOf(chunk: ChunkRef): Box | null {
		return chunk.box ?? this.#learned.get(chunk.id) ?? this.#sampleBox.get(chunk.id) ?? null;
	}

	/** The box every point the page knows of lies in: the manifest's, else the one the sample and the chunks arrived
	 *  bound (which grows as they arrive), else the unit square. */
	get box(): Box {
		return (
			this.manifest.box ??
			unionOf([...this.#sampleBox.values(), ...this.#learned.values()]) ?? {
				minX: 0,
				minY: 0,
				maxX: 1,
				maxY: 1,
			}
		);
	}

	/** The points the space holds as far as the page knows: every point of a chunk written, and the rows of the rest. */
	get total(): number {
		if (this.sampled) return this.manifest.count;
		let n = 0;
		for (const chunk of this.manifest.chunks) n += this.#filled.get(chunk.id) ?? chunk.rows;
		return n;
	}

	/**
	 * The chunks the view `view` (every point, where null) should hold. Whole: each whose box meets it, or that has none.
	 * Sampled: those whose box meets it, ranked by how many of their sample points lie in it (equals in the manifest's
	 * order), as many as the arena has slots; so where a table's rows lie in spatial order a zoom fills the
	 * view whole, where they do not the chunks that add the most points to it come first, and one view always wants the
	 * same chunks, so a view returned to is drawn from the chunks it had.
	 */
	wanted(view: Box | null): Set<string> {
		const meets = (box: Box | null): boolean =>
			view === null || box === null || overlaps(box, view);
		if (!this.sampled)
			return new Set(this.manifest.chunks.filter((c) => meets(c.box)).map((c) => c.id));
		const p = this.#points;
		const ranked: { chunk: ChunkRef; score: number; order: number }[] = [];
		for (const chunk of this.manifest.chunks) {
			if (!meets(this.boxOf(chunk))) continue;
			const mine = this.#sampleOf.get(chunk.id);
			let score = 0;
			if (mine) {
				if (view === null) score = mine.length;
				else
					for (const i of mine) {
						const x = p.x[i]!;
						const y = p.y[i]!;
						if (x >= view.minX && x <= view.maxX && y >= view.minY && y <= view.maxY) score += 1;
					}
			}
			ranked.push({ chunk, score, order: this.#order.get(chunk.id) ?? 0 });
		}
		ranked.sort((a, b) => b.score - a.score || a.order - b.order);
		const slots = (this.#points.count - this.#sampleCount) / this.#slot;
		return new Set(ranked.slice(0, slots).map(({ chunk }) => chunk.id));
	}

	/** Write `chunk`'s points (its entry) at its place, or in a free slot of the detail
	 *  arena: the range of indices it filled, or null where it was written already, is not the manifest's, or every slot
	 *  is held (a chunk the view wants finds one once those it left are released). */
	add(chunk: ChunkRef, entry: Entry): [number, number] | null {
		if (this.#filled.has(chunk.id) || !this.#order.has(chunk.id)) return null;
		const table = entry.rows.table;
		const part = decodeAtlasPoints(table, this.#shape);
		if (part.count > chunk.rows)
			throw new MalformedPoints(`${part.count} points where the manifest lists ${chunk.rows} rows`);
		const free = this.sampled ? this.#free.pop() : undefined;
		if (this.sampled && free === undefined) return null;
		const place = free !== undefined ? { at: free, size: this.#slot } : this.#placed.get(chunk.id)!;
		this.#placed.set(chunk.id, place);
		this.#write(part, place.at);
		this.#filled.set(chunk.id, part.count);
		const box = boxOfMeta(table);
		if (box) this.#learned.set(chunk.id, box);
		const p = this.#points;
		p.loaded!.fill(1, place.at, place.at + part.count);
		const hidden = this.#sampleOf.get(chunk.id);
		if (hidden && hidden.length > 0) {
			const kept = {
				cluster: Int32Array.from(hidden, (i) => p.cluster![i]!),
				channels: {} as Record<string, Int32Array>,
			};
			for (const [name, column] of Object.entries(p.channels))
				kept.channels[name] = Int32Array.from(hidden, (i) => column.codes[i]!);
			this.#hiddenCodes.set(chunk.id, kept);
			for (const i of hidden) {
				p.loaded![i] = 0;
				p.cluster![i] = -1;
				for (const column of Object.values(p.channels)) column.codes[i] = -1;
			}
		}
		return [place.at, place.at + part.count];
	}

	/** Let go of the held chunk `id` of a sampled space: its indices emptied and given back to the arena, and its sample
	 *  points drawn again. The range it held, or null where it held none. */
	release(id: string): [number, number] | null {
		const place = this.#placed.get(id);
		if (!this.sampled || !place || !this.#filled.has(id)) return null;
		const count = this.#filled.get(id)!;
		this.#filled.delete(id);
		this.#placed.delete(id);
		const p = this.#points;
		const [from, to] = [place.at, place.at + place.size];
		p.loaded!.fill(0, from, to);
		p.x.fill(Number.NaN, from, to);
		p.y.fill(Number.NaN, from, to);
		p.doc.fill(-1, from, to);
		p.rowid!.fill(Number.NaN, from, to);
		p.cluster!.fill(-1, from, to);
		for (const column of Object.values(p.keys)) column.fill(noKey(column), from, to);
		for (const column of Object.values(p.channels)) column.codes.fill(-1, from, to);
		const hidden = this.#sampleOf.get(id) ?? new Uint32Array();
		const kept = this.#hiddenCodes.get(id);
		this.#hiddenCodes.delete(id);
		hidden.forEach((i, k) => {
			p.loaded![i] = 1;
			if (!kept) return;
			p.cluster![i] = kept.cluster[k]!;
			for (const [name, codes] of Object.entries(kept.channels)) {
				const column = p.channels[name];
				if (column) column.codes[i] = codes[k]!;
			}
		});
		this.#free.push(from);
		this.#free.sort((a, b) => b - a);
		return [from, from + count];
	}

	#sampleCodes(name: string | null): Int32Array {
		const { cluster, channels } = this.#points;
		const codes = (name === null ? cluster! : channels[name]!.codes).slice(0, this.#sampleCount);
		for (const [id, kept] of this.#hiddenCodes) {
			const own = name === null ? kept.cluster : kept.channels[name]!;
			this.#sampleOf.get(id)!.forEach((i, k) => (codes[i] = own[k]!));
		}
		return codes;
	}

	/** The points as they stand: a new value over the same arrays, so a view that compares what it was given sees each
	 *  arrival (its typed arrays are new views onto the same buffers). */
	points(): AtlasPoints {
		const p = this.#points;
		const channels: Record<string, DictColumn> = {};
		for (const [name, column] of Object.entries(p.channels))
			if (this.#seen.has(name))
				channels[name] = { codes: column.codes.subarray(0), labels: [...column.labels] };
		const out: AtlasPoints = {
			...p,
			total: this.total,
			x: p.x.subarray(0),
			y: p.y.subarray(0),
			doc: p.doc.subarray(0),
			docs: [...p.docs],
			loaded: p.loaded!.subarray(0),
			channels,
			clustered: this.#shape.clustered,
			topics: this.#shape.topics ?? [],
			identity: (i) => this.#identity(i),
			...(this.#shape.document !== undefined && {
				grouping: { groups: p.doc.subarray(0), of: (key: string) => this.#groupsOf(key) },
			}),
		};
		if (!this.#hasRowid) delete out.rowid;
		if (this.#hasCluster) out.cluster = p.cluster!.subarray(0);
		else delete out.cluster;
		return out;
	}

	/** The key's values of the point `i`, from the columns they are held in; null for one that has not arrived. */
	#identity(i: number): (number | string)[] | null {
		const { docs, doc, keys, loaded } = this.#points;
		const own = docs[doc[i] ?? -1];
		// Points grouped by nothing have no document to tell one that has arrived by.
		if (this.#shape.document === undefined ? loaded![i] !== 1 : own === undefined) return null;
		return this.#shape.identity.map((field) =>
			field === this.#shape.document ? own! : (keys[field]?.[i] ?? ''),
		);
	}

	/** The documents whose id is a run of `key`'s parts: an id may hold what joins a key. */
	#groupsOf(key: string): number[] {
		const parts = key.split('|');
		const found: number[] = [];
		for (let from = 0; from < parts.length; from++)
			for (let to = from + 1; to <= parts.length; to++) {
				const group = this.#docIndex.get(parts.slice(from, to).join('|'));
				if (group !== undefined) found.push(group);
			}
		return found;
	}

	/** The sample's points at the arrays' start, each put under the chunk whose rows it is (by its fragment and live-row
	 *  offset), with the box they bound as that chunk's until it says its own. */
	#addSample(table: Rows['table']): void {
		const part = decodeAtlasPoints(table, this.#shape);
		this.#write(part, 0);
		this.#points.loaded!.fill(1, 0, part.count);
		const fragments = table.getChild('fragment');
		const offsets = table.getChild('offset');
		if (!fragments || !offsets) return;
		const byFragment = new Map<number, ChunkRef[]>();
		for (const chunk of this.manifest.chunks) {
			const list = byFragment.get(chunk.fragment) ?? [];
			list.push(chunk);
			byFragment.set(chunk.fragment, list);
		}
		const members = new Map<string, number[]>();
		for (let i = 0; i < part.count; i++) {
			const offset = Number(offsets.get(i));
			const chunk = byFragment
				.get(Number(fragments.get(i)))
				?.find((c) => c.start <= offset && offset < c.end);
			if (!chunk) continue;
			const list = members.get(chunk.id) ?? [];
			list.push(i);
			members.set(chunk.id, list);
		}
		const p = this.#points;
		for (const [id, list] of members) {
			this.#sampleOf.set(id, Uint32Array.from(list));
			const box = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
			for (const i of list) {
				box.minX = Math.min(box.minX, p.x[i]!);
				box.minY = Math.min(box.minY, p.y[i]!);
				box.maxX = Math.max(box.maxX, p.x[i]!);
				box.maxY = Math.max(box.maxY, p.y[i]!);
			}
			if (Number.isFinite(box.minX)) this.#sampleBox.set(id, box);
		}
	}

	/** `part`'s values written from index `at`. */
	#write(part: Omit<AtlasPoints, 'identity'>, at: number): void {
		const p = this.#points;
		p.x.set(part.x, at);
		p.y.set(part.y, at);
		const docCode = part.docs.map((doc) => {
			let index = this.#docIndex.get(doc);
			if (index === undefined) {
				index = p.docs.length;
				this.#docIndex.set(doc, index);
				p.docs.push(doc);
			}
			return index;
		});
		for (let i = 0; i < part.count; i++) p.doc[at + i] = docCode[part.doc[i]!] ?? -1;
		if (part.rowid) {
			this.#hasRowid = true;
			for (let i = 0; i < part.count; i++) p.rowid![at + i] = part.rowid[i]!;
		}
		if (part.cluster) {
			this.#hasCluster = true;
			p.cluster!.set(part.cluster, at);
		}
		for (const [field, values] of Object.entries(part.keys)) {
			const into = (p.keys[field] ??= new Array<number | string>(p.count).fill(noKey(values)));
			for (let i = 0; i < part.count; i++) into[at + i] = values[i]!;
		}
		for (const [name, column] of Object.entries(part.channels)) {
			const into = p.channels[name];
			const index = this.#labelIndex[name];
			if (!into || !index) continue;
			this.#seen.add(name);
			const codeOf = column.labels.map((label) => {
				let code = index.get(label);
				if (code === undefined) {
					code = into.labels.length;
					index.set(label, code);
					into.labels.push(label);
				}
				return code;
			});
			for (let i = 0; i < part.count; i++) into.codes[at + i] = codeOf[column.codes[i]!] ?? -1;
		}
	}
}

/** The assembly of the points of the manifest `entry` (and of its `sample`, where the space is drawn from one), read by
 *  `shape`: one per manifest and `name`, counted with its entry, which each map {@link AtlasAssembly.take}s
 *  for itself. */
export function atlasAssemblyOf(
	entry: Entry,
	name: string,
	shape: PointShape,
	sample: Entry | null = null,
): AtlasAssembly {
	return entry.derive(
		`atlas-assembly ${name}${sample ? ` ${sample.version}` : ''}`,
		() => new AtlasAssembly(atlasManifestOf(entry), shape, sample),
		(assembly) => assembly.bytes,
	);
}
