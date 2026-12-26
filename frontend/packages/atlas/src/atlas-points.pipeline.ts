/**
 * The atlas's dot pipeline (`gpu-scatter.svelte`): one instanced quad per point, shaded into a round premultiplied
 * sprite with a feathered edge, its opacity from its membership state and how many share the view, and left out where a picture stands for its cell
 * (`atlas-points.*.wgsl`).
 */
import type { StorageBuffer } from '@workbench/gpu/buffers';
import type { PipelineGpu, Program } from '@workbench/gpu/pipelines';
import {
	bindGroupLayout,
	bound,
	d,
	fragmentFn,
	premultipliedTarget,
	type ReadonlyBuffer,
	type RenderPipeline,
	type Uniform,
	vertexFn,
	vertexLayout,
	wgslFn,
} from '@workbench/gpu/shaders';
import { sharedWgsl } from '@workbench/gpu/wgsl';
import { wgsl } from './shaders.ts';
import { View } from '@workbench/gpu/view';
import { ScatterUniforms } from './scatter-uniforms.ts';

/** One instance a point drawn, in the order they are drawn: its index and, in the two bits above it, its state
 *  (`atlas-order.ts`). Its place and its colour are read by that index, each from a buffer of its own, so a filter or a
 *  selection writes the order alone. */
export const orderLayout = vertexLayout(d.arrayOf(d.u32), 'instance');
/** A point's position, x and y in the data's own units, and its colour, the category's as three bytes and one unused. */
export const POSITION = d.vec2f;
export const COLOUR = d.u32;
export type PositionBuffer = StorageBuffer<typeof POSITION>;
export type ColourBuffer = StorageBuffer<typeof COLOUR>;

/** The cells a picture is drawn in, whose dots the dot pass leaves out (#45): the laid-out cell grid (its first
 *  cell and its size, in units of `side` from the data origin) and a bit per cell. A rest writes these few KiB;
 *  no per-point buffer is written for it. */
export const Cover = d.struct({
	origin: d.vec2f,
	side: d.f32,
	cols: d.u32,
	rows: d.u32,
	on: d.u32,
});
/** 32,768 cells: a 4K panel at the smallest cell holds under 2,000. */
export const COVER_WORDS = 1024;
export const CoverBits = d.arrayOf(d.u32, COVER_WORDS);

/** What the dot pipeline reads besides the view, made by a map of its own. */
export interface PointsInputs {
	uniforms: Uniform<typeof ScatterUniforms>;
	cover: Uniform<typeof Cover>;
	coverBits: ReadonlyBuffer<typeof CoverBits>;
}

/** The inputs the dot pipeline reads, made on `gpu`. */
export function pointsInputs({ root }: PipelineGpu): PointsInputs {
	return {
		uniforms: root.createUniform(ScatterUniforms),
		cover: root.createUniform(Cover),
		coverBits: root.createReadonly(CoverBits),
	};
}

/** What the dot pipeline reads: the map's uniforms, its points and its picture cells, and the surface's view. */
export const pointsLayout = bindGroupLayout({
	u: { uniform: ScatterUniforms },
	view: { uniform: View },
	cv: { uniform: Cover },
	bits: { storage: CoverBits, access: 'readonly' },
	places: { storage: d.arrayOf(POSITION), access: 'readonly' },
	colours: { storage: d.arrayOf(COLOUR), access: 'readonly' },
});

/** The dot pipeline, compiled ahead of its first draw (`gpu-scatter.svelte` waits on `pipelinesCompiled`). */
export const program: Program<RenderPipeline> = {
	name: 'atlas points',
	build: ({ root, format }, compile) => {
		const vertex = vertexFn({
			in: { vi: d.builtin.vertexIndex, iPoint: d.u32 },
			out: {
				pos: d.builtin.position,
				rgb: d.vec3f, // per-point category hue
				quad: d.vec2f, // device px from the point's middle
				state: d.interpolate('flat', d.u32), // membership enum
			},
		})(wgsl('atlas-points.vertex')).$uses(bound(pointsLayout));
		const coverage = wgslFn([d.f32], d.f32)(sharedWgsl('coverage')).$uses(bound(pointsLayout));
		const fragment = fragmentFn({
			in: { rgb: d.vec3f, quad: d.vec2f, state: d.interpolate('flat', d.u32) },
			out: d.vec4f,
		})(wgsl('atlas-points.fragment')).$uses(bound(pointsLayout, { coverage }));
		const pipeline = root
			.createRenderPipeline({
				attribs: { iPoint: orderLayout.attrib },
				vertex,
				fragment,
				targets: premultipliedTarget(format),
				primitive: { topology: 'triangle-list' },
			})
			.$name('atlas points');
		compile(pipeline);
		return pipeline;
	},
};
