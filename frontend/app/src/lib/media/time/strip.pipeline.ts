/**
 * The time strip's pipelines (`strip-renderer.ts`, `docs/design/renderer.md` §5.1, §5.3). Two, drawn in one pass:
 *
 * - `wave`: one quad over the canvas, whose fragment draws the ruler's ticks and the waveform, a column at a time, from
 *   the levels' texture (`strip-wave.*.wgsl`);
 * - `marks`: one instanced quad per span, marker, lane rule, block and the playhead (`strip-marks.*.wgsl`). A time
 *   reaches it as two 32-bit words in the strip's own units, and the view's origin is subtracted there in whole
 *   numbers (`#lib/gpu/core/time-offset.wgsl`).
 *
 * Both read one bind group: the surface's view, the axis (`StripAxis`, written when the view, the selection or the
 * colours change), the playhead (`StripPlayhead`, the one write of a playing frame), the levels and a crowded lane's
 * counts.
 */
import type { Program } from '#lib/gpu/core/pipelines.ts';
import {
	bindGroupLayout,
	bound,
	d,
	fragmentFn,
	premultipliedTarget,
	vertexFn,
	vertexLayout,
	wgsl,
	wgslFn,
	type RenderPipeline,
	type Root,
} from '#lib/gpu/core/shaders.ts';
import { View } from '#lib/gpu/core/view.ts';
import { DENSE_ROWS, DENSITY_COLUMNS } from './strip.ts';
import { MAX_WAVE_LEVELS, TEXELS_WIDE } from './waveform/peaks.ts';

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

export const stripLayout = bindGroupLayout({
	view: { uniform: View },
	ax: { uniform: StripAxis },
	ph: { uniform: StripPlayhead },
	peaks: { texture: d.texture2d(d.u32) },
	dens: { texture: d.texture2d(d.u32) },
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

		const offset = wgslFn([d.vec2u, d.vec2u, d.f32], d.f32)(wgsl('gpu/core/time-offset'));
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
