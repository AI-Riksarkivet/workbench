/**
 * The time strip on the GPU (`docs/design/renderer.md` §5.1, §5.3): a surface on the app's one device
 * (`#lib/gpu/core/surface.ts`) and what the strip keeps there.
 *
 * - **The waveform is one texture**, every level of it (`waveform/peaks.ts`), uploaded when the waveform arrives and
 *   again on the device made after a loss; the fragment shader finds each column's buckets in it.
 * - **The rows are instances the GPU holds** (`strip.ts` `packRows`): uploaded when a row changes, and then only the
 *   words that differ from what the buffer holds. A view, a selection and a playhead upload none of them, and a frame
 *   draws only the stretches of them its view can show (`rangesIn`), so a row of fifty thousand spans costs the GPU
 *   the few a view holds.
 * - **What a view shows too narrow to draw** (blocks, lone short spans, a crowded lane's counts) is a small second
 *   buffer and one small texture, written when the view changes. The counts' texture is one texel until a row is
 *   first drawn as counts, so a strip with no crowded lane holds its waveform's texture and no other.
 * - **The spectrogram's tiles are layers of one texture array** (`spectrogram/spectrogram.ts`): a tile is uploaded once,
 *   when it has arrived and a view wants it, into a free layer or the least recently drawn one's, at most
 *   `TILES_A_FRAME` a frame (the frame after takes the rest). Where the view falls is one small uniform
 *   (`SpectrogramPlace`), written when the view changes; which tiles it draws from another (`SpectrogramTiles`), written
 *   when the tiles held change; its contrast and colour map a third (`SpectrogramLook`), so changing them uploads no
 *   tile. A frame that names the same spectrogram and no tile arrived since the last does none of this. The colour maps
 *   are one texture, written once on the device.
 * - **A frame of a playing recording writes the playhead's uniform** and nothing else.
 *
 * What each frame draws is handed over whole (`StripFrame`); the renderer uploads what is not what it holds, by
 * identity, so a caller keeps each part between frames while it stays as it is.
 */
import { writeBytes, type VertexBuffer } from '#lib/gpu/core/buffers.ts';
import type { FrameMeter } from '#lib/gpu/frame.ts';
import { pipelinesOf } from '#lib/gpu/core/pipelines.ts';
import { d, type RenderPipeline, type Uniform } from '#lib/gpu/core/shaders.ts';
import { Surface, type SurfaceGpu } from '#lib/gpu/core/surface.ts';
import {
	countsTexture,
	instanceLayout,
	levelsTexture,
	mapsTexture,
	program,
	SpectrogramLook,
	SpectrogramPlace as PlaceUniform,
	SpectrogramTiles,
	StripAxis,
	stripLayout,
	StripPlayhead,
	tilesTexture,
} from './strip.pipeline.ts';
import {
	colourMapTexels,
	drawn,
	tileKey,
	TileSlots,
	BANDS,
	COLOUR_MAPS,
	DRAWN_TILES,
	TILE_COLUMNS,
	TILE_LAYERS,
	type DrawnTile,
	type SpectrogramLook as Look,
	type SpectrogramTile,
	type TileKey,
} from './spectrogram/spectrogram.ts';
import { DENSITY_COLUMNS, INSTANCE_WORDS, NO_PICK, type Instances, type Rgba } from './strip.ts';
import { MAX_WAVE_LEVELS, type Waveform } from './waveform/peaks.ts';

/** The axis as the shaders are given it: `StripAxis` less the waveform's own levels, which the renderer adds. */
export interface AxisUniform {
	origin: readonly [number, number];
	originFraction: number;
	pixelsPerUnit: number;
	narrow: number;
	first: number;
	bucketsQ: number;
	level: number;
	triple: boolean;
	steps: boolean;
	dataEnd: number;
	cutTo: number;
	dense: number;
	ruler: number;
	waveTop: number;
	waveHeight: number;
	tickPhase: number;
	tickScale: number;
	densityScale: number;
	selected: readonly number[];
	wave: Rgba;
	waveRms: Rgba;
	waveCut: Rgba;
	baseline: Rgba;
	tick: Rgba;
	selection: Rgba;
}

/** A crowded lane's counts: one row of the counts' texture, a byte a column (the share of the most in the row). */
export interface CountsRow {
	row: number;
	/** `DENSITY_COLUMNS` bytes, a column's share each. */
	texels: Uint8Array;
}

/** Where the spectrogram lane is and where the view falls on its base columns (`SpectrogramView` less its tiles). */
export interface SpectrogramPlace {
	top: number;
	height: number;
	/** The base column the canvas's first device column begins in, and how far into it. */
	origin: number;
	fraction: number;
	/** Base columns a device column. */
	perColumn: number;
}

/** The spectrogram a frame draws: where, the tiles its view wants (finest first) and the one of them that has arrived
 *  for each key, and how it looks. */
export interface SpectrogramFrame {
	place: SpectrogramPlace;
	want: readonly TileKey[];
	arrived: (key: TileKey) => SpectrogramTile | null;
	/** How many tiles have arrived so far (`spectrogram/tiles.ts`): a frame naming the count drawn last has none new. */
	arrivals: number;
	look: Look;
	/** The level a cell of 0 stands for, in dB of full scale (the plan's `floorDb`); 255 is 0 dB. */
	floorDb: number;
}

/** The most tiles one frame uploads (each 393 KB): the rest wait for the next. */
const TILES_A_FRAME = 4;

/** Everything one frame draws. Each part is uploaded when it is another object than the one drawn last. */
export interface StripFrame {
	width: number;
	height: number;
	dpr: number;
	axis: AxisUniform;
	/** The rows' instances, and the view's (the last of them the playhead). */
	rows: Instances;
	/** The stretches of `rows` the view can show, as (first, count) pairs (`strip.ts` `rangesIn`): only these are
	 *  drawn. */
	ranges: readonly number[];
	narrow: Instances;
	counts: readonly CountsRow[];
	/** The playhead: its unit as two words and how far into it. */
	playhead: readonly [number, number, number];
	/** The spectrogram, or none. */
	spectrogram: SpectrogramFrame | null;
}

type InstanceBuffer = VertexBuffer<typeof instanceLayout>;

/** A buffer of instances and what it holds. */
interface Held {
	buffer: InstanceBuffer | null;
	bound: RenderPipeline | null;
	/** Instances the buffer has room for. */
	capacity: number;
	/** The object uploaded last, and the words the buffer holds. */
	from: Instances | null;
	words: Uint32Array | null;
}

/** What the renderer holds on the device: dropped with it, made again on the next. */
interface OnDevice {
	gpu: SurfaceGpu;
	axis: Uniform<typeof StripAxis>;
	playhead: Uniform<typeof StripPlayhead>;
	levels: ReturnType<typeof levelsTexture>;
	/** The waveform `levels` holds; null while it holds none. */
	levelsOf: Waveform | null;
	counts: ReturnType<typeof countsTexture>;
	/** Whether `counts` is the full texture: made when a row is first drawn as counts. */
	countsFull: boolean;
	countsOf: readonly CountsRow[] | null;
	spos: Uniform<typeof PlaceUniform>;
	sposOf: SpectrogramPlace | null;
	stab: Uniform<typeof SpectrogramTiles>;
	/** What `stab` holds, as the words compared before it is written again. */
	stabOf: readonly number[] | null;
	/** The spectrogram drawn last, the arrivals it named, and whether it left a tile to upload. */
	spectrogramOf: SpectrogramFrame | null;
	arrivalsOf: number;
	uploadsLeft: boolean;
	/** Whether the tiles held changed outside a frame (another spectrogram, or none): the next frame writes the place
	 *  and tiles uniforms again, so a lane given up stops drawing where it was. */
	tilesChanged: boolean;
	look: Uniform<typeof SpectrogramLook>;
	lookOf: Look | null;
	tiles: ReturnType<typeof tilesTexture>;
	/** Which tile each of `tiles`' layers holds; none while the strip draws no spectrogram. */
	slots: TileSlots | null;
	maps: ReturnType<typeof mapsTexture>;
	wave: RenderPipeline;
	marks: RenderPipeline;
	rows: Held;
	narrow: Held;
	axisOf: AxisUniform | null;
	playheadOf: readonly [number, number, number] | null;
}

const empty = (): Held => ({ buffer: null, bound: null, capacity: 0, from: null, words: null });

export class StripRenderer {
	readonly #surface: Surface;
	readonly #meter: FrameMeter | null;
	#on: OnDevice | null = null;
	#waveform: Waveform | null = null;
	/** Whether the strip draws a spectrogram, and of what: its tiles are given up when this changes. */
	#spectrogram: object | null = null;

	/**
	 * A renderer on `canvas`, set up on the app's device as soon as there is one and again after a loss (`ready`, after
	 * which the caller draws), or the reason it cannot draw (`refused`, no WebGPU here). `draw` is called at each frame
	 * `requestFrame` asks for. `meter` times its frames while the performance readout is on (`#lib/gpu/frame.ts`); null,
	 * it adds nothing. A refusal is not final: `retry` asks for the app's device again.
	 */
	constructor(
		canvas: HTMLCanvasElement,
		{
			meter,
			draw,
			ready,
			lost,
			refused,
			ratioChanged,
		}: {
			meter: FrameMeter | null;
			draw: () => void;
			ready: () => void;
			lost: () => void;
			refused: (reason: string) => void;
			/** The canvas's window's device pixel ratio changed (`ratio`). */
			ratioChanged: (ratio: number) => void;
		},
	) {
		this.#meter = meter;
		this.#surface = Surface.open(canvas, {
			meter,
			draw,
			refused,
			ratioChanged,
			ready: (gpu) => {
				this.#on = StripRenderer.#setUp(gpu);
				this.#uploadLevels();
				this.#holdTiles();
				ready();
			},
			lost: () => {
				// The device took its buffers and textures with it.
				this.#on = null;
				lost();
			},
		});
	}

	/** The device pixel ratio of the canvas's own window (`Surface.ratio`). */
	get ratio(): number {
		return this.#surface.ratio;
	}

	static #setUp(gpu: SurfaceGpu): OnDevice {
		const { root } = gpu;
		const pipelines = pipelinesOf(gpu, program);
		const axis = root.createUniform(StripAxis);
		const playhead = root.createUniform(StripPlayhead);
		const levels = levelsTexture(root, 1);
		const counts = countsTexture(root, false);
		const maps = mapsTexture(root);
		maps.write(colourMapTexels());
		const on: OnDevice = {
			gpu,
			axis,
			playhead,
			levels,
			levelsOf: null,
			counts,
			countsFull: false,
			countsOf: null,
			spos: root.createUniform(PlaceUniform),
			sposOf: null,
			stab: root.createUniform(SpectrogramTiles),
			stabOf: null,
			spectrogramOf: null,
			arrivalsOf: -1,
			uploadsLeft: false,
			tilesChanged: false,
			look: root.createUniform(SpectrogramLook),
			lookOf: null,
			tiles: tilesTexture(root, 0),
			slots: null,
			maps,
			wave: pipelines.wave,
			marks: pipelines.marks,
			rows: empty(),
			narrow: empty(),
			axisOf: null,
			playheadOf: null,
		};
		StripRenderer.#bind(on, pipelines);
		return on;
	}

	/** The pipelines bound to what the device holds now: again whenever a texture is another one. */
	static #bind(on: OnDevice, pipelines: { wave: RenderPipeline; marks: RenderPipeline }): void {
		const group = on.gpu.root.createBindGroup(stripLayout, {
			view: on.gpu.view,
			ax: on.axis,
			ph: on.playhead,
			peaks: on.levels.createView(d.texture2d(d.u32)),
			dens: on.counts.createView(d.texture2d(d.u32)),
			spos: on.spos,
			stab: on.stab,
			look: on.look,
			tiles: on.tiles.createView(d.texture2dArray(d.f32)),
			maps: on.maps.createView(d.texture2d(d.f32)),
		});
		on.wave = pipelines.wave.with(group);
		on.marks = pipelines.marks.with(group);
		for (const held of [on.rows, on.narrow])
			held.bound = held.buffer ? on.marks.with(instanceLayout, held.buffer) : null;
	}

	/** Whether it can draw: set up on a device. */
	get drawable(): boolean {
		return this.#on !== null;
	}

	/** Draw at the next animation frame; several asks before it are one. */
	requestFrame(): void {
		this.#surface.requestFrame();
	}

	/** Ask for the app's device again after a refusal (`#lib/gpu/core/host.ts` `retryGpu`). */
	retry(): void {
		this.#surface.retry();
	}

	/** The waveform the strip draws, or none: its levels are uploaded now, outside any frame, and the texture of the
	 *  one before is released. Only the waveform named last is ever on the GPU. */
	setWaveform(waveform: Waveform | null): void {
		if (waveform === this.#waveform) return;
		this.#waveform = waveform;
		this.#uploadLevels();
	}

	/** Whether the strip draws a spectrogram, named by `of` (its plan): the tiles' texture is made when it does, and
	 *  given up, every tile with it, when it no longer does or draws another's. */
	setSpectrogram(of: object | null): void {
		if (of === this.#spectrogram) return;
		this.#spectrogram = of;
		this.#holdTiles();
	}

	#holdTiles(): void {
		const on = this.#on;
		if (on === null) return;
		on.spectrogramOf = null;
		on.tilesChanged = true;
		if ((on.slots !== null) === (this.#spectrogram !== null)) {
			on.slots?.clear();
			return;
		}
		on.tiles.destroy();
		on.tiles = tilesTexture(on.gpu.root, this.#spectrogram ? TILE_LAYERS : 0);
		on.slots = this.#spectrogram ? new TileSlots(TILE_LAYERS) : null;
		on.stabOf = null;
		StripRenderer.#bind(on, pipelinesOf(on.gpu, program));
	}

	/** Bring the tiles the view wants onto the GPU, as many as have arrived and a frame takes, and the view's place,
	 *  tiles and look into their uniforms where they changed. Returns whether a tile that has arrived waits for a later
	 *  frame. */
	#spectrogramOf(on: OnDevice, frame: SpectrogramFrame | null): boolean {
		if (
			frame === on.spectrogramOf &&
			(frame === null || frame.arrivals === on.arrivalsOf) &&
			!on.uploadsLeft &&
			!on.tilesChanged
		)
			return false;
		on.tilesChanged = false;
		on.spectrogramOf = frame;
		on.arrivalsOf = frame?.arrivals ?? -1;
		on.uploadsLeft = false;
		const slots = on.slots;
		let tiles: DrawnTile[] = [];
		if (frame && slots) {
			const keep = new Set(frame.want.map(tileKey));
			let uploads = 0;
			for (const key of frame.want) {
				if (slots.held(key)) continue;
				const tile = frame.arrived(key);
				if (!tile) continue;
				if (uploads === TILES_A_FRAME) {
					on.uploadsLeft = true;
					break;
				}
				const layer = slots.place(key, tile.columns, keep);
				if (layer === null) break;
				uploads += 1;
				if (tile.columns > 0)
					on.tiles.write(tile.cells, { origin: [0, 0, layer], size: [BANDS, tile.columns, 1] });
			}
			tiles = drawn(frame.want, slots);
		}
		const place = frame && slots ? frame.place : null;
		const was = on.sposOf;
		if (
			was?.top !== place?.top ||
			was?.height !== place?.height ||
			was?.origin !== place?.origin ||
			was?.fraction !== place?.fraction ||
			was?.perColumn !== place?.perColumn
		) {
			on.sposOf = place;
			on.spos.write({
				top: place?.top ?? 0,
				height: place?.height ?? 0,
				origin: place?.origin ?? 0,
				fraction: place?.fraction ?? 0,
				perColumn: place?.perColumn ?? 0,
			});
		}
		const words = tiles.flat();
		const before = on.stabOf;
		if (!before || before.length !== words.length || before.some((w, i) => w !== words[i])) {
			on.stabOf = words;
			on.stab.write({
				count: tiles.length,
				bands: BANDS,
				columns: TILE_COLUMNS,
				tiles: Array.from({ length: DRAWN_TILES }, (_, i) => {
					const [level = 0, tile = 0, layer = 0, columns = 0] = tiles[i] ?? [];
					return d.vec4u(level, tile, layer, columns);
				}),
			});
		}
		if (frame) this.#lookOf(on, frame);
		return on.uploadsLeft;
	}

	#lookOf(on: OnDevice, { look, floorDb }: SpectrogramFrame): void {
		const was = on.lookOf;
		if (
			was &&
			was.map === look.map &&
			was.floorDb === look.floorDb &&
			was.ceilingDb === look.ceilingDb
		)
			return;
		on.lookOf = look;
		// The look's levels as fractions of the cells' byte scale, from the plan's floor to 0 dB.
		const at = (db: number): number => 1 - db / floorDb;
		on.look.write({
			low: at(look.floorDb),
			high: at(look.ceilingDb),
			map: Math.max(
				0,
				COLOUR_MAPS.findIndex((map) => map.id === look.map),
			),
		});
	}

	#uploadLevels(): void {
		const on = this.#on;
		if (on === null || on.levelsOf === this.#waveform) return;
		const waveform = this.#waveform;
		const rows = waveform && waveform.audio ? waveform.rows : 1;
		on.levels.destroy();
		on.levels = levelsTexture(on.gpu.root, rows);
		on.levelsOf = waveform;
		// The axis names the levels, so it is written again with these.
		on.axisOf = null;
		if (waveform && waveform.audio) {
			const { levels } = on;
			this.#surface.uploading(() => levels.write(waveform.texels));
		}
		StripRenderer.#bind(on, pipelinesOf(on.gpu, program));
	}

	/** Bring `held` to hold `next`: a buffer with room for it, and the words that differ from what it holds. */
	#hold(on: OnDevice, held: Held, next: Instances): void {
		if (held.from === next) return;
		held.from = next;
		const { root } = on.gpu;
		const words = next.words.subarray(0, next.count * INSTANCE_WORDS);
		if (next.count > held.capacity) {
			held.buffer?.destroy();
			held.capacity = Math.max(64, 2 ** Math.ceil(Math.log2(next.count)));
			held.buffer = root
				.createBuffer(instanceLayout.schemaForCount(held.capacity))
				.$usage('vertex');
			held.bound = on.marks.with(instanceLayout, held.buffer);
			held.words = null;
		}
		if (!held.buffer || words.length === 0) {
			held.words = words;
			return;
		}
		// The first and the last word that differ from what the buffer holds: a row that changed uploads its own
		// stretch, and rows built again as they were upload nothing.
		const before = held.words;
		let first = 0;
		let last = words.length;
		if (before) {
			const common = Math.min(before.length, words.length);
			while (first < common && before[first] === words[first]) first += 1;
			if (before.length >= words.length)
				while (last > first && before[last - 1] === words[last - 1]) last -= 1;
		}
		if (last > first) writeBytes(root, held.buffer, words.subarray(first, last), first * 4);
		held.words = words;
	}

	/** Draw one frame, cleared to transparent first; false when nothing can be drawn. */
	draw(frame: StripFrame): boolean {
		const on = this.#on;
		if (on === null || frame.width <= 0 || frame.height <= 0) return false;
		const meter = this.#meter;
		meter?.begin();
		this.#surface.resize(frame.width, frame.height, frame.dpr);
		this.#hold(on, on.rows, frame.rows);
		this.#hold(on, on.narrow, frame.narrow);
		if (on.countsOf !== frame.counts) {
			on.countsOf = frame.counts;
			if (frame.counts.length > 0 && !on.countsFull) {
				on.counts.destroy();
				on.counts = countsTexture(on.gpu.root, true);
				on.countsFull = true;
				StripRenderer.#bind(on, pipelinesOf(on.gpu, program));
			}
			for (const { row, texels } of frame.counts)
				on.counts.write(texels, { origin: [0, row], size: [DENSITY_COLUMNS, 1] });
		}
		// A tile left for a later frame is asked a frame of its own, whether or not anything else changes.
		if (this.#spectrogramOf(on, frame.spectrogram)) this.requestFrame();
		if (on.axisOf !== frame.axis) {
			on.axisOf = frame.axis;
			on.axis.write(StripRenderer.#axis(frame.axis, on.levelsOf));
		}
		const [low, high, fraction] = frame.playhead;
		const at = on.playheadOf;
		if (at === null || at[0] !== low || at[1] !== high || at[2] !== fraction) {
			on.playheadOf = frame.playhead;
			on.playhead.write({ at: d.vec2u(low, high), fraction });
		}
		const { ranges } = frame;
		const narrow = frame.narrow.count;
		let rows = 0;
		this.#surface.render({ r: 0, g: 0, b: 0, a: 0 }, (pass) => {
			on.wave.with(pass).draw(6);
			if (on.rows.bound)
				for (let i = 0; i < ranges.length; i += 2) {
					const count = ranges[i + 1] ?? 0;
					on.rows.bound.with(pass).draw(6, count, 0, ranges[i] ?? 0);
					rows += count;
				}
			if (narrow > 0 && on.narrow.bound) on.narrow.bound.with(pass).draw(6, narrow);
		});
		if (meter) {
			meter.count('instances', rows + narrow);
			meter.calls(1 + ranges.length / 2 + (narrow > 0 ? 1 : 0));
		}
		return true;
	}

	static #axis(axis: AxisUniform, waveform: Waveform | null) {
		const colour = (c: Rgba) => d.vec4f(c[0], c[1], c[2], c[3]);
		const picks = [0, 1, 2, 3].map((i) => axis.selected[i] ?? NO_PICK);
		const levels = Array.from({ length: MAX_WAVE_LEVELS }, (_, i) => {
			const level = waveform?.levels[i];
			return d.vec4u(level?.offset ?? 0, level?.count ?? 0, 0, 0);
		});
		return {
			origin: d.vec2u(axis.origin[0], axis.origin[1]),
			originFraction: axis.originFraction,
			pixelsPerUnit: axis.pixelsPerUnit,
			narrow: axis.narrow,
			first: axis.first,
			bucketsQ: axis.bucketsQ,
			level: axis.level,
			triple: axis.triple ? 1 : 0,
			steps: axis.steps ? 1 : 0,
			dataEnd: axis.dataEnd,
			cutTo: axis.cutTo,
			dense: axis.dense,
			ruler: axis.ruler,
			waveTop: axis.waveTop,
			waveHeight: axis.waveHeight,
			floorDb: waveform?.floorDb ?? -60,
			tickPhase: axis.tickPhase,
			tickScale: axis.tickScale,
			densityScale: axis.densityScale,
			selected: d.vec4u(
				picks[0] ?? NO_PICK,
				picks[1] ?? NO_PICK,
				picks[2] ?? NO_PICK,
				picks[3] ?? NO_PICK,
			),
			wave: colour(axis.wave),
			waveRms: colour(axis.waveRms),
			waveCut: colour(axis.waveCut),
			baseline: colour(axis.baseline),
			tick: colour(axis.tick),
			selection: colour(axis.selection),
			levels,
		};
	}

	/** Give the canvas back: a strip that unmounts releases its buffers, its textures and its uniforms; the device
	 *  stays the app's. */
	close(): void {
		const on = this.#on;
		this.#on = null;
		this.#waveform = null;
		this.#spectrogram = null;
		if (on) {
			on.rows.buffer?.destroy();
			on.narrow.buffer?.destroy();
			on.levels.destroy();
			on.counts.destroy();
			on.tiles.destroy();
			on.maps.destroy();
			on.axis.buffer.destroy();
			on.playhead.buffer.destroy();
			on.spos.buffer.destroy();
			on.stab.buffer.destroy();
			on.look.buffer.destroy();
		}
		this.#surface.close();
	}
}
