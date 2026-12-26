/**
 * The time strip's pipelines (`strip-renderer.ts`, `docs/design/renderer.md` §5.1, §5.3). Two, drawn in one pass:
 *
 * - `wave`: one quad over the canvas, whose fragment draws the ruler's ticks, the waveform, a column at a time, from
 *   the levels' texture, and the spectrogram from its tiles' texture array through a colour map (`strip-wave.*.wgsl`);
 * - `marks`: one instanced quad per span, marker, lane rule, block and the playhead (`strip-marks.*.wgsl`). A time
 *   reaches it as two 32-bit words in the strip's own units, and the view's origin is subtracted there in whole
 *   numbers (`@workbench/gpu`).
 *
 * Both read one bind group: the surface's view, the axis (`StripAxis`, written when the view, the selection or the
 * colours change), the playhead (`StripPlayhead`, the one write of a playing frame), the levels, a crowded lane's
 * counts, the spectrogram's place on the view (`SpectrogramPlace`), the tiles it is drawn from (`SpectrogramTiles`), their
 * texture and the colour maps, and how it is drawn (`SpectrogramLook`, written when its contrast or colour map changes).
 */
import type { Program } from '@workbench/gpu/pipelines';
import {
	bindGroupLayout,
	bound,
	d,
	fragmentFn,
	premultipliedTarget,
	type RenderPipeline,
	type Root,
	vertexFn,
	vertexLayout,
	wgslFn,
} from '@workbench/gpu/shaders';
import { sharedWgsl } from '@workbench/gpu/wgsl';
import { wgsl } from '#lib/shaders.ts';
import { View } from '@workbench/gpu/view';
import { DENSE_ROWS, DENSITY_COLUMNS } from './strip.ts';
import { MAX_WAVE_LEVELS, TEXELS_WIDE } from './waveform/peaks.ts';
import { BANDS, COLOUR_MAPS, DRAWN_TILES, TILE_COLUMNS } from './spectrogram/spectrogram.ts';

/** One instance, as `strip.ts` packs it (`INSTANCE_WORDS` words, no padding in an unstruct). */
const Instance = d.unstruct({
	t0: d.uint32x2,
	t1: d.uint32x2,
	y: d.float32x2,
	colour: d.unorm8x4,
	what: d.uint32,
	pick: d.uint32,
});
export const instanceLayout = vertexLayout(d.disarrayOf(Instance), 'instance');

/** The axis as the shaders read it (`axis.ts`). */
export const StripAxis = d.struct({
	/** The unit at the canvas's left edge, as its low and high words, and how far into it the edge is. */
	origin: d.vec2u,
	originFraction: d.f32,
	/** CSS pixels a unit. */
	pixelsPerUnit: d.f32,
	/** A span of fewer units than this is not drawn from its own instance (`strip.ts` `NARROW_PX`). */
	narrow: d.u32,
	/** The canvas's first device column, counted from the recording's start, and a column's width in 1/65,536
	 *  buckets; the drawn bucket's level and whether it is three of that level's. */
	first: d.u32,
	bucketsQ: d.u32,
	level: d.u32,
	triple: d.u32,
	/** 1 where the waveform is drawn as steps, a bucket some columns wide (`axis.ts` `steps`). */
	steps: d.u32,
	/** The first column past the levels, and the first past the recording where the levels stop short of it. */
	dataEnd: d.u32,
	cutTo: d.u32,
	/** A bit a row whose marks are drawn as counts. */
	dense: d.u32,
	/** The ruler's height and the waveform lane's top and height, in CSS pixels; the level scale's floor in dBFS. */
	ruler: d.f32,
	waveTop: d.f32,
	waveHeight: d.f32,
	floorDb: d.f32,
	/** The ruler's steps at the canvas's left edge (a fraction of one) and in one device pixel. */
	tickPhase: d.f32,
	tickScale: d.f32,
	/** Columns of the counts' texture in one CSS pixel. */
	densityScale: d.f32,
	/** The picks drawn selected (`strip.ts` `NO_PICK` where fewer). */
	selected: d.vec4u,
	wave: d.vec4f,
	waveRms: d.vec4f,
	waveCut: d.vec4f,
	baseline: d.vec4f,
	tick: d.vec4f,
	selection: d.vec4f,
	/** Each level of the waveform among the texels: where it begins and how many buckets it holds. */
	levels: d.arrayOf(d.vec4u, MAX_WAVE_LEVELS),
});

/** Where the spectrogram falls on the view: the lane's top and height in CSS pixels (0 draws none), the base column the
 *  canvas's first device column begins in and how far into it, and base columns a device column. Written when the view
 *  changes, never by a playing frame. */
export const SpectrogramPlace = d.struct({
	top: d.f32,
	height: d.f32,
	origin: d.u32,
	fraction: d.f32,
	perColumn: d.f32,
});

/** The tiles the spectrogram is drawn from: `count` of them, finest first, (level, tile, layer, columns) each, and the
 *  bands a column holds and the columns of a tile, as the tiles' texture lays them out. Written when the tiles held
 *  change. */
export const SpectrogramTiles = d.struct({
	count: d.u32,
	bands: d.u32,
	columns: d.u32,
	tiles: d.arrayOf(d.vec4u, DRAWN_TILES),
});

/** How the spectrogram is drawn: the cells drawn as the colour map's two ends (a fraction of the byte scale each), and
 *  the map's row. Changing them writes this alone, and no tile. */
export const SpectrogramLook = d.struct({
	low: d.f32,
	high: d.f32,
	map: d.u32,
});

/** The playhead: its unit as two words and how far into it. */
export const StripPlayhead = d.struct({
	at: d.vec2u,
	fraction: d.f32,
});

/** The levels' texture: `rows` rows of `TEXELS_WIDE` texels (`waveform/peaks.ts`). */
export function levelsTexture(root: Root, rows: number) {
	return root.createTexture({ size: [TEXELS_WIDE, rows], format: 'rgba8uint' }).$usage('sampled');
}

/** The counts' texture: a row a strip row that can be drawn as counts, each count a byte of the most in its row.
 *  `dense` false makes the one texel the bind group holds until a row is first drawn as counts. */
export function countsTexture(root: Root, dense: boolean) {
	return root
		.createTexture({ size: dense ? [DENSITY_COLUMNS, DENSE_ROWS] : [1, 1], format: 'r8uint' })
		.$usage('sampled');
}

/** The spectrogram's tiles: `layers` layers of `BANDS` texels by `TILE_COLUMNS`, a byte a cell
 *  (`spectrogram/spectrogram.ts`). `layers` 0 makes the one texel the bind group holds while there is no spectrogram. */
export function tilesTexture(root: Root, layers: number) {
	return root
		.createTexture({
			size: layers > 0 ? [BANDS, TILE_COLUMNS, layers] : [1, 1, 1],
			format: 'r8unorm',
			dimension: '2d',
		})
		.$usage('sampled');
}

/** The colour maps, a row of 256 texels each. */
export function mapsTexture(root: Root) {
	return root
		.createTexture({ size: [256, COLOUR_MAPS.length], format: 'rgba8unorm' })
		.$usage('sampled');
}

export const stripLayout = bindGroupLayout({
	view: { uniform: View },
	ax: { uniform: StripAxis },
	ph: { uniform: StripPlayhead },
	peaks: { texture: d.texture2d(d.u32) },
	dens: { texture: d.texture2d(d.u32) },
	spos: { uniform: SpectrogramPlace },
	stab: { uniform: SpectrogramTiles },
	look: { uniform: SpectrogramLook },
	tiles: { texture: d.texture2dArray(d.f32) },
	maps: { texture: d.texture2d(d.f32) },
});

export interface StripPipelines {
	wave: RenderPipeline;
	marks: RenderPipeline;
}

export const program: Program<StripPipelines> = {
	name: 'time strip',
	build: ({ root, format }, compile) => {
		const waveVertex = vertexFn({
			in: { vi: d.builtin.vertexIndex },
			out: { position: d.builtin.position, px: d.vec2f },
		})(wgsl('media/time/strip-wave.vertex')).$uses(bound(stripLayout));
		const waveFragment = fragmentFn({ in: { px: d.vec2f }, out: d.vec4f })(
			wgsl('media/time/strip-wave.fragment'),
		).$uses(bound(stripLayout));
		const wave = root
			.createRenderPipeline({
				vertex: waveVertex,
				fragment: waveFragment,
				targets: premultipliedTarget(format),
				primitive: { topology: 'triangle-list' },
			})
			.$name('time strip waveform');
		compile(wave);

		const offset = wgslFn([d.vec2u, d.vec2u, d.f32], d.f32)(sharedWgsl('time-offset'));
		const marksVertex = vertexFn({
			in: {
				vi: d.builtin.vertexIndex,
				t0: d.vec2u,
				t1: d.vec2u,
				y: d.vec2f,
				colour: d.vec4f,
				what: d.u32,
				pick: d.u32,
			},
			out: {
				position: d.builtin.position,
				near: d.vec2f,
				far: d.vec2f,
				colour: d.interpolate('flat', d.vec4f),
				what: d.interpolate('flat', d.u32),
			},
		})(wgsl('media/time/strip-marks.vertex')).$uses(bound(stripLayout, { offset }));
		const marksFragment = fragmentFn({
			in: {
				near: d.vec2f,
				far: d.vec2f,
				colour: d.interpolate('flat', d.vec4f),
				what: d.interpolate('flat', d.u32),
			},
			out: d.vec4f,
		})(wgsl('media/time/strip-marks.fragment')).$uses(bound(stripLayout));
		const marks = root
			.createRenderPipeline({
				attribs: instanceLayout.attrib,
				vertex: marksVertex,
				fragment: marksFragment,
				targets: premultipliedTarget(format),
				primitive: { topology: 'triangle-list' },
			})
			.$name('time strip marks');
		compile(marks);
		return { wave, marks };
	},
};
