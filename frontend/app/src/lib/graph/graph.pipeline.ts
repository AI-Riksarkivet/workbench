/**
 * The knowledge graph's two pipelines (`gpu-graph.svelte`), edges drawn first, beneath the nodes, both reading one
 * uniform: the edges as instanced ribbons (`graph-edges.*.wgsl`), the nodes as instanced round sprites
 * (`graph-nodes.*.wgsl`), through one helper to clip space (`graph-clip.wgsl`).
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
} from '#lib/gpu/core/shaders.ts';
import { View } from '#lib/gpu/core/view.ts';

/** The uniforms both pipelines read; their layout is the schema's. The canvas's size is the surface's view. */
export const GraphUniforms = d.struct({
	center: d.vec2f,
	scale: d.f32,
	lineWidth: d.f32, // device px
	edgeAlpha: d.f32, // 0..1
	dimmed: d.f32, // 0..1
	ratio: d.f32, // device px to a CSS px: a node's size is CSS px, drawn at the canvas's ratio
	edgeRgb: d.vec3f,
});

/** An edge: its two ends in data coords (ax, ay, bx, by). */
export const edgeLayout = vertexLayout(d.arrayOf(d.vec4f), 'instance');
// A node's attributes, each in a buffer of its own so each is re-uploaded alone.
export const positionLayout = vertexLayout(d.arrayOf(d.vec2f), 'instance');
/** Diameter, CSS px (drawn times the uniforms' `ratio`). */
export const sizeLayout = vertexLayout(d.arrayOf(d.f32), 'instance');
/** The category RGB (alpha byte unused). */
export const colourLayout = vertexLayout(d.disarrayOf(d.unorm8x4), 'instance');
/** The state enum in `.x`, its one byte padded to the four a vertex attribute takes. */
export const stateLayout = vertexLayout(d.disarrayOf(d.uint8x4), 'instance');

/** What both pipelines read: the graph's uniforms and the surface's view. */
export const graphLayout = bindGroupLayout({
	u: { uniform: GraphUniforms },
	view: { uniform: View },
});

/** The edge and node pipelines, built now rather than at their first draw. */
export const program: Program<{ edgePipeline: RenderPipeline; nodePipeline: RenderPipeline }> = {
	name: 'graph',
	build: ({ root, format }, compile) => {
		const toClip = wgslFn([d.vec2f], d.vec4f)(wgsl('graph/graph-clip')).$uses(bound(graphLayout));
		const vsEdge = vertexFn({
			in: { vi: d.builtin.vertexIndex, seg: d.vec4f },
			out: { pos: d.builtin.position },
		})(wgsl('graph/graph-edges.vertex')).$uses(bound(graphLayout, { toClip }));
		const fsEdge = fragmentFn({ in: {}, out: d.vec4f })(wgsl('graph/graph-edges.fragment')).$uses(
			bound(graphLayout),
		);
		const vsNode = vertexFn({
			in: {
				vi: d.builtin.vertexIndex,
				iPos: d.vec2f,
				iSize: d.f32,
				iColor: d.vec4f,
				iState: d.vec4u,
			},
			out: {
				pos: d.builtin.position,
				rgb: d.vec3f,
				quad: d.vec2f,
				state: d.interpolate('flat', d.u32),
			},
		})(wgsl('graph/graph-nodes.vertex')).$uses(bound(graphLayout, { toClip }));
		const fsNode = fragmentFn({
			in: { rgb: d.vec3f, quad: d.vec2f, state: d.interpolate('flat', d.u32) },
			out: d.vec4f,
		})(wgsl('graph/graph-nodes.fragment')).$uses(bound(graphLayout));

		const edgePipeline = root
			.createRenderPipeline({
				attribs: { seg: edgeLayout.attrib },
				vertex: vsEdge,
				fragment: fsEdge,
				targets: premultipliedTarget(format),
				primitive: { topology: 'triangle-list' },
			})
			.$name('graph edges');
		const nodePipeline = root
			.createRenderPipeline({
				attribs: {
					iPos: positionLayout.attrib,
					iSize: sizeLayout.attrib,
					iColor: colourLayout.attrib,
					iState: stateLayout.attrib,
				},
				vertex: vsNode,
				fragment: fsNode,
				targets: premultipliedTarget(format),
				primitive: { topology: 'triangle-list' },
			})
			.$name('graph nodes');
		compile(edgePipeline);
		compile(nodePipeline);
		return { edgePipeline, nodePipeline };
	},
};
