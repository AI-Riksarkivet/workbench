/**
 * The knowledge graph's two pipelines (`gpu-graph.svelte`), edges drawn first, beneath the nodes, both reading one
 * uniform: the edges as instanced ribbons with an arrowhead at their second node (`graph-edges.*.wgsl`), the nodes as
 * instanced discs, ringed while hovered or selected (`graph-nodes.*.wgsl`), through one helper to clip space
 * (`graph-clip.wgsl`), the app's one coverage (`#lib/gpu/draw/shapes-coverage.wgsl`) and how bright a pixel partly
 * covered is drawn over the page (`page-light.wgsl` beside it). The names and icons over them are the shared text
 * pipeline's (`@workbench/gpu`).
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
import { wgsl } from '#lib/shaders.ts';
import { View } from '@workbench/gpu/view';

/** The uniforms both pipelines read; their layout is the schema's. The canvas's size is the surface's view. */
export const GraphUniforms = d.struct({
	center: d.vec2f,
	scale: d.f32,
	/** Device px to a CSS px: a node's size and an edge's width are CSS px, drawn at the canvas's ratio. */
	ratio: d.f32,
	/** How much larger than their own size nodes are drawn at this zoom. */
	grow: d.f32,
	/** The share of its colour a dimmed node or edge keeps. */
	dimmed: d.f32,
	/** 1 where an edge at rest carries its arrowhead, 0 where only a lit one does. */
	heads: d.f32,
	/** The theme's colours: an edge, a lit edge (`litShare`) and the selection's ring, the ground it is all drawn on, and
	 *  the hovered node's ring. */
	edge: d.vec4f,
	lit: d.vec4f,
	page: d.vec4f,
	ink: d.vec4f,
});

/** An edge: its two ends in data coords (ax, ay, bx, by), then its nodes' diameters and its own width, CSS px, and how
 *  much of the colour of an edge at rest it keeps (`edgeShares`). */
const Edge = d.struct({ seg: d.vec4f, shape: d.vec4f });
export const edgeLayout = vertexLayout(d.arrayOf(Edge), 'instance');
/** The numbers of one edge. */
export const EDGE_FLOATS = 8;
/** An edge's look in `.x` (`graph-look.ts`), its one byte padded to the four a vertex attribute takes. */
export const edgeLookLayout = vertexLayout(d.disarrayOf(d.uint8x4), 'instance');
// A node's attributes, each in a buffer of its own so each is re-uploaded alone.
export const positionLayout = vertexLayout(d.arrayOf(d.vec2f), 'instance');
/** Diameter, CSS px (drawn times the uniforms' `grow` and `ratio`). */
export const sizeLayout = vertexLayout(d.arrayOf(d.f32), 'instance');
/** The type's RGB (alpha byte unused). */
export const colourLayout = vertexLayout(d.disarrayOf(d.unorm8x4), 'instance');
/** A node's look in `.x` (`graph-look.ts`), its one byte padded to the four a vertex attribute takes. */
export const lookLayout = vertexLayout(d.disarrayOf(d.uint8x4), 'instance');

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
		const coverage = wgslFn([d.f32], d.f32)(sharedWgsl('coverage')).$uses(bound(graphLayout));
		const lightOf = wgslFn([d.f32, d.vec3f, d.vec3f], d.f32)(sharedWgsl('page-light'));
		const flat = {
			size: d.interpolate('flat', d.vec2f),
			kind: d.interpolate('flat', d.u32),
			look: d.interpolate('flat', d.u32),
			share: d.interpolate('flat', d.f32),
		};
		const vsEdge = vertexFn({
			in: { vi: d.builtin.vertexIndex, seg: d.vec4f, shape: d.vec4f, look: d.vec4u },
			out: { pos: d.builtin.position, local: d.vec2f, ...flat },
		})(wgsl('graph/graph-edges.vertex')).$uses(bound(graphLayout, { toClip }));
		const fsEdge = fragmentFn({ in: { local: d.vec2f, ...flat }, out: d.vec4f })(
			wgsl('graph/graph-edges.fragment'),
		).$uses(bound(graphLayout, { coverage, lightOf }));
		const disc = {
			rgb: d.vec3f,
			local: d.vec2f,
			radius: d.interpolate('flat', d.f32),
			look: d.interpolate('flat', d.u32),
		};
		const vsNode = vertexFn({
			in: {
				vi: d.builtin.vertexIndex,
				iPos: d.vec2f,
				iSize: d.f32,
				iColor: d.vec4f,
				iLook: d.vec4u,
			},
			out: { pos: d.builtin.position, ...disc },
		})(wgsl('graph/graph-nodes.vertex')).$uses(bound(graphLayout, { toClip }));
		const fsNode = fragmentFn({ in: disc, out: d.vec4f })(wgsl('graph/graph-nodes.fragment')).$uses(
			bound(graphLayout, { coverage, lightOf }),
		);

		const edgePipeline = root
			.createRenderPipeline({
				attribs: {
					seg: edgeLayout.attrib.seg,
					shape: edgeLayout.attrib.shape,
					look: edgeLookLayout.attrib,
				},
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
					iLook: lookLayout.attrib,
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
