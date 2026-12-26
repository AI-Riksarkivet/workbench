/**
 * The spokes that join an item to its listed neighbours on the atlas (`gpu-scatter.svelte`, `crossFilter.near`): a thin
 * line each, under the points, the nearer the stronger (`atlas-spokes.*.wgsl`).
 */
import type { Program } from '@workbench/gpu/pipelines';
import {
	bound,
	d,
	fragmentFn,
	premultipliedTarget,
	type RenderPipeline,
	vertexFn,
	vertexLayout,
	wgslFn,
} from '@workbench/gpu/shaders';
import { sharedWgsl } from '@workbench/gpu/wgsl';
import { wgsl } from './shaders.ts';
import { markLayout } from './atlas-marks.pipeline.ts';

/** A point the map marks: where it is in data units, and its colour's bytes. */
export interface Mark {
	x: number;
	y: number;
	rgb: readonly [number, number, number];
}

/** The listed neighbours of the point `of` (null while it is not on the map), nearest first; `strength` is how strongly
 *  each is ringed and joined, 1 the nearest. */
export interface NearMarks {
	of: Mark | null;
	marks: readonly (Mark & { strength: number })[];
}

/** A spoke: its two ends in data units, and its colour with how strongly it is drawn. */
const Spoke = d.struct({ ends: d.vec4f, ink: d.vec4f });
export const spokesLayout = vertexLayout(d.arrayOf(Spoke), 'instance');
/** The numbers of one spoke. */
export const SPOKE_FLOATS = 8;

export const program: Program<RenderPipeline> = {
	name: 'atlas spokes',
	build: ({ root, format }, compile) => {
		const coverage = wgslFn([d.f32], d.f32)(sharedWgsl('coverage')).$uses(bound(markLayout));
		const lightOf = wgslFn([d.f32, d.vec3f, d.vec3f], d.f32)(sharedWgsl('page-light'));
		const drawn = {
			off: d.f32,
			reach: d.interpolate('flat', d.f32),
			ink: d.interpolate('flat', d.vec4f),
		};
		const pipeline = root
			.createRenderPipeline({
				attribs: { iEnds: spokesLayout.attrib.ends, iInk: spokesLayout.attrib.ink },
				vertex: vertexFn({
					in: { vi: d.builtin.vertexIndex, iEnds: d.vec4f, iInk: d.vec4f },
					out: { pos: d.builtin.position, ...drawn },
				})(wgsl('atlas-spokes.vertex')).$uses(bound(markLayout)),
				fragment: fragmentFn({ in: drawn, out: d.vec4f })(wgsl('atlas-spokes.fragment')).$uses(
					bound(markLayout, { coverage, lightOf }),
				),
				targets: premultipliedTarget(format),
				primitive: { topology: 'triangle-list' },
			})
			.$name('atlas spokes');
		compile(pipeline);
		return pipeline;
	},
};
