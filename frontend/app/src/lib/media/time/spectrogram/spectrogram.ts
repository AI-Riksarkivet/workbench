/**
 * A recording's spectrogram as the viewer answers it (`viewer.services.spectrogram`, built by `derive`) and as the time
 * strip lays its tiles out (`docs/design/renderer.md` §5.2): time left to right, pitch bottom to top, a band's loudness
 * a byte, mapped through a colour map in the shader.
 *
 * - **The plan** says how it is laid out: a base column is `samplesPerColumn` of the stream's samples, counted from 0 on
 *   the media's own clock as the waveform's buckets are; level `k` joins `2^k` base columns, anchored at the recording's
 *   start; `levels` go from the base to the first that fits one tile.
 * - **A tile** is `TILE_COLUMNS` columns of one level, `bands` bytes a column, column after column: the texture layer it
 *   is uploaded into as it is, 96 texels wide and a texel a column tall.
 * - **The strip draws the finest level whose column is no narrower than a device pixel** (`levelFor`), from the tiles it
 *   holds: where a tile of it has not arrived, the coarser one that covers the stretch, never a blend of two levels
 *   (`drawn`).
 * - **The tiles held are bounded**: `TILE_LAYERS` layers of one texture array, the least recently drawn given up first,
 *   never one the view draws now (`TileSlots`).
 *
 * Pure: no fetch, no GPU.
 */
import type { Rows } from '@workbench/explorer-api';

/** Why a build stopped short of the whole recording, where it did. */
export type SpectrogramCut = 'bytes' | 'length' | 'time';
const CUTS: readonly string[] = ['bytes', 'length', 'time'];

/** The columns of one tile (`workbench.derived_media.TILE_COLUMNS`). */
export const TILE_COLUMNS = 4096;
/** The pitch bands a column holds (`workbench.derived_media.SPECTRUM_BANDS`). */
export const BANDS = 96;

/**
 * The band under the pointer at `y` (CSS pixels, from the strip's top) in a lane `height` tall from `top`, at `ratio`
 * device pixels a CSS pixel: the band drawn in the device pixel the pointer is in, which the strip's shader chooses by
 * that pixel's centre (`strip-wave.fragment.wgsl`), the lowest band at the lane's foot.
 */
export function bandUnder(y: number, top: number, height: number, ratio: number): number {
	const centre = (Math.floor(y * ratio) + 0.5) / ratio;
	return Math.min(BANDS - 1, Math.max(0, Math.floor(((top + height - centre) / height) * BANDS)));
}
/** The tile layers one strip holds: 64 of 96 × 4,096 bytes are 25.2 MB of texture, within the design's 64 MB. */
export const TILE_LAYERS = 64;
/** The tiles a view draws from at once, finest first (`SpectrogramTiles.tiles`): three of the level drawn at the widest
 *  canvas a device allows (8,192 columns), and the coarser ones that stand in for a tile on its way. */
export const DRAWN_TILES = 8;

/** The viewer's plan of a document's spectrogram. */
export interface SpectrogramPlan {
	duration: number;
	decoded: number;
	sampleRate: number;
	samplesPerColumn: number;
	bands: number;
	lowHz: number;
	highHz: number;
	floorDb: number;
	/** Base columns: what was decoded, the last one short. */
	columns: number;
	levels: number;
	/** The finest level built whole and kept; finer ones are built a tile at a time. */
	coarseLevel: number;
	audio: boolean;
	cut: SpectrogramCut | null;
}

/** One tile as the viewer answers it. */
export interface SpectrogramTile {
	level: number;
	tile: number;
	columns: number;
	/** `columns × BANDS` bytes, column after column, band 0 (the lowest pitch) first. */
	cells: Uint8Array;
	cut: SpectrogramCut | null;
}

const whole = (n: number): boolean => Number.isSafeInteger(n) && n >= 0;

/** The plan's one row, or null where it holds none or a value no plan can have. */
export function planOf(rows: Rows): SpectrogramPlan | null {
	if (rows.length !== 1) return null;
	const num = (name: string): number => rows.numbers(name)[0] ?? Number.NaN;
	const cut = rows.texts('cut')[0] ?? null;
	const plan: SpectrogramPlan = {
		duration: num('duration'),
		decoded: num('decoded'),
		sampleRate: num('sample_rate'),
		samplesPerColumn: num('samples_per_column'),
		bands: num('bands'),
		lowHz: num('low_hz'),
		highHz: num('high_hz'),
		floorDb: num('floor_db'),
		columns: num('columns'),
		levels: num('levels'),
		coarseLevel: num('coarse_level'),
		audio: rows.column('audio')?.get(0) === true,
		cut: cut as SpectrogramCut | null,
	};
	// The tiles are laid out by this app's `TILE_COLUMNS`, which the shader reads its cells by: a plan of another tile
	// length is no plan it can draw.
	const tileColumns = num('tile_columns');
	const sound =
		!plan.audio ||
		(plan.sampleRate >= 1 &&
			plan.samplesPerColumn >= 1 &&
			plan.bands === BANDS &&
			plan.levels >= 1 &&
			plan.coarseLevel < plan.levels &&
			plan.lowHz >= 0 &&
			plan.lowHz < plan.highHz);
	if (
		!sound ||
		![plan.sampleRate, plan.samplesPerColumn, plan.columns, plan.levels, plan.coarseLevel].every(
			whole,
		) ||
		tileColumns !== TILE_COLUMNS ||
		!(plan.floorDb < 0) ||
		!Number.isFinite(plan.duration) ||
		!Number.isFinite(plan.decoded) ||
		(cut !== null && !CUTS.includes(cut))
	)
		return null;
	return plan;
}

/** A tile's one row, or null where its cells are not `BANDS` bytes a column. */
export function tileOf(rows: Rows): SpectrogramTile | null {
	if (rows.length !== 1) return null;
	const num = (name: string): number => rows.numbers(name)[0] ?? Number.NaN;
	const cells = rows.column('cells')?.get(0);
	const cut = rows.texts('cut')[0] ?? null;
	const tile = {
		level: num('level'),
		tile: num('tile'),
		columns: num('columns'),
		cut: cut as SpectrogramCut | null,
	};
	if (
		!(cells instanceof Uint8Array) ||
		![tile.level, tile.tile, tile.columns].every(whole) ||
		tile.columns > TILE_COLUMNS ||
		cells.length !== tile.columns * BANDS ||
		(cut !== null && !CUTS.includes(cut))
	)
		return null;
	return { ...tile, cells };
}

/** The finest level whose column is no narrower than `basePerPixel` base columns (a device pixel's), the coarsest the
 *  plan has at the most. */
export function levelFor(plan: SpectrogramPlan, basePerPixel: number): number {
	if (!(basePerPixel > 1)) return 0;
	return Math.min(plan.levels - 1, Math.ceil(Math.log2(basePerPixel)));
}

/** A tile by its level and number. */
export interface TileKey {
	level: number;
	tile: number;
}

export const tileKey = ({ level, tile }: TileKey): string => `${level}/${tile}`;

/** The tiles that cover base columns `from`..`to` at `level` and at every coarser level, finest first: what a view at
 *  that level draws from, and what stands in for each tile of it until it arrives. */
export function wanted(plan: SpectrogramPlan, from: number, to: number, level: number): TileKey[] {
	const keys: TileKey[] = [];
	const first = Math.max(0, Math.floor(from));
	const last = Math.min(plan.columns - 1, Math.floor(to));
	if (last < first) return keys;
	for (let at = level; at < plan.levels; at += 1) {
		const span = TILE_COLUMNS * 2 ** at;
		for (let tile = Math.floor(first / span); tile <= Math.floor(last / span); tile += 1)
			keys.push({ level: at, tile });
	}
	return keys;
}

/** A tile the shader draws from: its level and number, the layer it is in, and its columns. */
export type DrawnTile = readonly [level: number, tile: number, layer: number, columns: number];

/** Of `keys` (finest first), the tiles held, as the shader reads them: at most `DRAWN_TILES`, the finest first, so a
 *  pixel takes the finest tile that covers it. */
export function drawn(keys: readonly TileKey[], slots: TileSlots): DrawnTile[] {
	const out: DrawnTile[] = [];
	for (const key of keys) {
		const held = slots.held(key);
		if (held) out.push([key.level, key.tile, held.layer, held.columns]);
		if (out.length === DRAWN_TILES) break;
	}
	return out;
}

/** The tiles a strip holds on the GPU, a texture layer each, the least recently drawn given up first. */
export class TileSlots {
	readonly capacity: number;
	readonly #held = new Map<string, { layer: number; columns: number }>();
	#free: number[];

	constructor(capacity: number) {
		this.capacity = capacity;
		this.#free = Array.from({ length: capacity }, (_, i) => capacity - 1 - i);
	}

	/** Where `key` is held and how many columns it has, or null; a hit makes it the most recently drawn. */
	held(key: TileKey): { layer: number; columns: number } | null {
		const name = tileKey(key);
		const at = this.#held.get(name);
		if (!at) return null;
		this.#held.delete(name);
		this.#held.set(name, at);
		return at;
	}

	/** The layer `key` is to be uploaded into: a free one, else the least recently drawn tile's that `keep` does not
	 *  name; null when every layer holds a tile `keep` names. */
	place(key: TileKey, columns: number, keep: ReadonlySet<string>): number | null {
		const name = tileKey(key);
		const before = this.#held.get(name);
		if (before) {
			this.#held.delete(name);
			this.#held.set(name, { layer: before.layer, columns });
			return before.layer;
		}
		let layer = this.#free.pop();
		if (layer === undefined) {
			for (const [other, at] of this.#held)
				if (!keep.has(other)) {
					this.#held.delete(other);
					layer = at.layer;
					break;
				}
		}
		if (layer === undefined) return null;
		this.#held.set(name, { layer, columns });
		return layer;
	}

	/** How many tiles are held. */
	get size(): number {
		return this.#held.size;
	}

	/** Every tile given up: the layers are another device's now. */
	clear(): void {
		this.#held.clear();
		this.#free = Array.from({ length: this.capacity }, (_, i) => this.capacity - 1 - i);
	}
}

/** HTK's mel scale, as `derive` spaces the bands, and its inverse. */
const mel = (hz: number): number => 2595 * Math.log10(1 + hz / 700);
const hzOfMel = (m: number): number => 700 * (10 ** (m / 2595) - 1);

/** The pitch at the centre of band `band`, in Hz. */
export function pitchOf(plan: SpectrogramPlan, band: number): number {
	const low = mel(plan.lowHz);
	return hzOfMel(low + ((band + 1) / (plan.bands + 1)) * (mel(plan.highHz) - low));
}

/** A pitch the lane's scale names, and how far up the lane it lies (0 its foot, 1 its top). */
export interface PitchTick {
	hz: number;
	label: string;
	at: number;
}

/** `hz` as the scale names it: whole hertz under 1 kHz, kilohertz to a tenth above. */
export const pitchLabel = (hz: number): string =>
	hz < 1000 ? `${Math.round(hz)} Hz` : `${(Math.round(hz / 100) / 10).toLocaleString('en-US')} kHz`;

/** The pitches the lane's scale names: its foot, 1 kHz and 4 kHz where they lie well inside it, and its top. */
export function pitchTicks(plan: SpectrogramPlan): PitchTick[] {
	const low = mel(plan.lowHz);
	const span = mel(plan.highHz) - low;
	const at = (hz: number): number => (mel(hz) - low) / span;
	const inside = [1000, 4000].filter((hz) => hz > plan.lowHz && at(hz) < 0.85 && at(hz) > 0.15);
	return [plan.lowHz, ...inside, plan.highHz].map((hz) => ({
		hz,
		label: pitchLabel(hz),
		at: at(hz),
	}));
}

/** The byte the lane draws at base column `base` in band `band`: from the finest tile of `keys` (finest first) that
 *  has arrived and covers it, the cell of that tile's column it falls in; null where none does. */
export function cellAt(
	keys: readonly TileKey[],
	arrived: (key: TileKey) => SpectrogramTile | null,
	base: number,
	band: number,
): number | null {
	for (const key of keys) {
		const tile = arrived(key);
		if (!tile) continue;
		const column = Math.floor(base / 2 ** key.level) - key.tile * TILE_COLUMNS;
		if (column < 0 || column >= tile.columns) continue;
		return tile.cells[column * BANDS + band] ?? null;
	}
	return null;
}

/** A cell's level in dB of full scale, on the plan's scale from its floor (a cell of 0) to 0 dB (255). */
export const levelOf = (plan: SpectrogramPlan, cell: number): number =>
	plan.floorDb * (1 - cell / 255);

/** The band whose centre is nearest `hz`: band `b` is centred at mel point `b + 1` of `bands + 2` from `lowHz` to
 *  `highHz` (`workbench.derived_media.SPECTRUM_BANDS`). */
export function bandOf(plan: SpectrogramPlan, hz: number): number {
	const low = mel(plan.lowHz);
	const at = ((mel(hz) - low) / (mel(plan.highHz) - low)) * (plan.bands + 1) - 1;
	return Math.max(0, Math.min(plan.bands - 1, Math.round(at)));
}

/** What to say of a spectrogram whose build stopped short, so the empty stretch past it is not read as silence. */
export function spectrogramCutNote(
	plan: SpectrogramPlan,
	clock: (seconds: number) => string,
): string | null {
	if (plan.cut === null) return null;
	const bound = { time: 'time', bytes: 'byte', length: 'length' }[plan.cut];
	return `The spectrogram covers ${clock(plan.decoded)} of ${clock(plan.duration)}: its build stopped at the ${bound} bound.`;
}

/** A colour map the lane can be drawn in, and its stops (0..1 → RGB 0..255), from the dark end. */
interface ColourMap {
	id: string;
	label: string;
	stops: readonly (readonly [number, number, number])[];
}

/** The colour maps, in the rows of the maps' texture: changing one is a uniform's row, uploading nothing more. Magma
 *  and Viridis are perceptually uniform maps (matplotlib's, sampled at nine points); Grey is the plain ramp. */
export const COLOUR_MAPS: readonly ColourMap[] = [
	{
		id: 'magma',
		label: 'Magma',
		stops: [
			[0, 0, 4],
			[28, 16, 68],
			[79, 18, 123],
			[129, 37, 129],
			[181, 54, 122],
			[229, 80, 100],
			[251, 135, 97],
			[254, 194, 135],
			[252, 253, 191],
		],
	},
	{
		id: 'viridis',
		label: 'Viridis',
		stops: [
			[68, 1, 84],
			[71, 45, 123],
			[59, 82, 139],
			[44, 114, 142],
			[33, 145, 140],
			[40, 174, 128],
			[94, 201, 98],
			[173, 220, 48],
			[253, 231, 37],
		],
	},
	{
		id: 'grey',
		label: 'Grey',
		stops: [
			[0, 0, 0],
			[255, 255, 255],
		],
	},
];

/** Every colour map as rows of 256 RGBA texels, in `COLOUR_MAPS`' order. */
export function colourMapTexels(): Uint8Array {
	const texels = new Uint8Array(256 * COLOUR_MAPS.length * 4);
	COLOUR_MAPS.forEach(({ stops }, row) => {
		for (let i = 0; i < 256; i += 1) {
			const at = (i / 255) * (stops.length - 1);
			const k = Math.min(stops.length - 2, Math.floor(at));
			const t = at - k;
			const a = stops[k] ?? [0, 0, 0];
			const b = stops[k + 1] ?? a;
			const out = (row * 256 + i) * 4;
			for (let c = 0; c < 3; c += 1)
				texels[out + c] = Math.round((a[c] ?? 0) + ((b[c] ?? 0) - (a[c] ?? 0)) * t);
			texels[out + 3] = 255;
		}
	});
	return texels;
}

/** How the lane is drawn: its colour map, and the levels of the scale drawn as its darkest and its brightest colour, in
 *  dB of full scale. */
export interface SpectrogramLook {
	map: string;
	floorDb: number;
	ceilingDb: number;
}

export const DEFAULT_LOOK: SpectrogramLook = { map: 'magma', floorDb: -90, ceilingDb: -10 };
