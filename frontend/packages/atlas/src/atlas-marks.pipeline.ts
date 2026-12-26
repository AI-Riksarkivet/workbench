/**
 * The points the atlas marks (`gpu-scatter.svelte`): the hovered one, the active one and an item's listed neighbours, each
 * drawn whole over the rest with a ring around it, the text's colour and the accent, a farther neighbour's fainter (`atlas-marks.*.wgsl`).
 */
import type { Program } from '@workbench/gpu/pipelines';
import {
	bindGroupLayout,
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
import { View } from '@workbench/gpu/view';
import { ScatterUniforms } from './scatter-uniforms.ts';

/** A marked point: where it is in data units and how strong its ring is (1, or fainter) and its least radius, its own colour and its ring's. */
const Mark = d.struct({ at: d.vec4f, fill: d.vec4f, ring: d.vec4f });
export const marksLayout = vertexLayout(d.arrayOf(Mark), 'instance');
/** The numbers of one mark: its place, how strong its ring is and the least radius it is drawn at, its colour, its ring's. */
export const MARK_FLOATS = 12;

export const markLayout = bindGroupLayout({
	u: { uniform: ScatterUniforms },
	view: { uniform: View },
});

export const program: Program<RenderPipeline> = {
	name: 'atlas marks',
	build: ({ root, format }, compile) => {
		const coverage = wgslFn([d.f32], d.f32)(sharedWgsl('coverage')).$uses(bound(markLayout));
		const drawn = {
			local: d.vec2f,
			radius: d.interpolate('flat', d.f32),
			fill: d.interpolate('flat', d.vec3f),
			ring: d.interpolate('flat', d.vec3f),
		};
		const pipeline = root
			.createRenderPipeline({
				attribs: {
					iPos: marksLayout.attrib.at,
					iFill: marksLayout.attrib.fill,
					iRing: marksLayout.attrib.ring,
				},
				vertex: vertexFn({
					in: { vi: d.builtin.vertexIndex, iPos: d.vec4f, iFill: d.vec4f, iRing: d.vec4f },
					out: { pos: d.builtin.position, ...drawn },
				})(wgsl('atlas-marks.vertex')).$uses(bound(markLayout)),
				fragment: fragmentFn({ in: drawn, out: d.vec4f })(wgsl('atlas-marks.fragment')).$uses(
					bound(markLayout, { coverage }),
				),
				targets: premultipliedTarget(format),
				primitive: { topology: 'triangle-list' },
			})
			.$name('atlas marks');
		compile(pipeline);
		return pipeline;
	},
};
