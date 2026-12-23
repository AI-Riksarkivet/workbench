/**
 * A graph's nodes and edges on the GPU, for its canvas (`./gpu-graph.svelte`): the device's two pipelines
 * (`./graph.pipeline.ts`) with this canvas's own uniform, and a buffer for each thing that changes on its own, written
 * again only when it does.
 */
import { vertexBufferWith, type VertexBuffer } from '#lib/gpu/core/buffers.ts';
import { pipelinesOf } from '#lib/gpu/core/pipelines.ts';
import type { d, RenderPipeline, Root, Uniform } from '#lib/gpu/core/shaders.ts';
import type { RenderPass, SurfaceGpu } from '#lib/gpu/core/surface.ts';
import type { Look } from './graph-look.ts';
import {
	colourLayout,
	EDGE_FLOATS,
	edgeLayout,
	edgeLookLayout,
	graphLayout,
	GraphUniforms,
	lookLayout,
	positionLayout,
	program,
	sizeLayout,
} from './graph.pipeline.ts';

/** Where each node is drawn, data units. */
export interface Places {
	x: Float32Array;
	y: Float32Array;
}

/** The edges as they are drawn. */
export interface Lines {
	/** The edges in the order they are drawn, the last over the rest. */
	order: readonly number[];
	/** Each edge's two nodes. */
	edges: Uint32Array;
	places: Places;
	/** Each node's diameter and each edge's width, CSS px. */
	size: Float32Array;
	widths: Float32Array;
	/** How much of its colour an edge at rest keeps (`edgeShares`). */
	shares: Float32Array;
}

/** One byte an instance, each padded to the four a vertex attribute takes. */
const padded = (bytes: Uint8Array): Uint8Array => {
	const out = new Uint8Array(bytes.length * 4);
	bytes.forEach((v, i) => (out[i * 4] = v));
	return out;
};

export class GraphLayer {
	readonly #root: Root;
	readonly #uniforms: Uniform<typeof GraphUniforms>;
	readonly #edgePipeline: RenderPipeline;
	readonly #nodePipeline: RenderPipeline;
	#nodes = 0;
	#edges = 0;
	#places: VertexBuffer<typeof positionLayout> | null = null;
	#sizes: VertexBuffer<typeof sizeLayout> | null = null;
	#colours: VertexBuffer<typeof colourLayout> | null = null;
	#looks: VertexBuffer<typeof lookLayout> | null = null;
	#lines: VertexBuffer<typeof edgeLayout> | null = null;
	#lineLooks: VertexBuffer<typeof edgeLookLayout> | null = null;

	constructor(on: SurfaceGpu) {
		this.#root = on.root;
		this.#uniforms = on.root.createUniform(GraphUniforms);
		const group = on.root.createBindGroup(graphLayout, { u: this.#uniforms, view: on.view });
		const { edgePipeline, nodePipeline } = pipelinesOf(on, program);
		this.#edgePipeline = edgePipeline.with(group);
		this.#nodePipeline = nodePipeline.with(group);
	}

	/** The camera and the colours the next frame is drawn with. */
	setFrame(uniforms: d.InferInput<typeof GraphUniforms>): void {
		this.#uniforms.write(uniforms);
	}

	/** The nodes, each `size` CSS px across. */
	setNodes({ x, y }: Places, size: Float32Array): void {
		const n = x.length;
		const packed = new Float32Array(n * 2);
		for (let i = 0; i < n; i++) packed.set([x[i]!, y[i]!], i * 2);
		this.#nodes = n;
		this.#places = vertexBufferWith(this.#root, positionLayout, this.#places, n, packed);
		this.#sizes = vertexBufferWith(this.#root, sizeLayout, this.#sizes, n, size);
	}

	/** The nodes' colours, three bytes each. */
	setColours(rgb: Uint8Array): void {
		const n = rgb.length / 3;
		const rgba = new Uint8Array(n * 4);
		for (let i = 0; i < n; i++) rgba.set(rgb.subarray(i * 3, i * 3 + 3), i * 4);
		this.#colours = vertexBufferWith(this.#root, colourLayout, this.#colours, n, rgba);
	}

	setEdges({ order, edges, places: { x, y }, size, widths, shares }: Lines): void {
		const packed = new Float32Array(order.length * EDGE_FLOATS);
		order.forEach((e, i) => {
			const [a, b] = [edges[e * 2]!, edges[e * 2 + 1]!];
			const ends = [x[a]!, y[a]!, x[b]!, y[b]!];
			packed.set([...ends, size[a]!, size[b]!, widths[e]!, shares[e]!], i * EDGE_FLOATS);
		});
		this.#edges = order.length;
		this.#lines = vertexBufferWith(this.#root, edgeLayout, this.#lines, order.length, packed);
	}

	/** How each node is drawn, and each edge, in the order the edges are drawn. */
	setLook({ nodes, edges }: Look, order: readonly number[]): void {
		const inOrder = Uint8Array.from(order, (e) => edges[e]!);
		this.#looks = vertexBufferWith(
			this.#root,
			lookLayout,
			this.#looks,
			nodes.length,
			padded(nodes),
		);
		this.#lineLooks = vertexBufferWith(
			this.#root,
			edgeLookLayout,
			this.#lineLooks,
			order.length,
			padded(inOrder),
		);
	}

	/** Draw the edges; how many draws it took. */
	drawEdges(pass: RenderPass): number {
		if (this.#edges === 0 || !this.#lines || !this.#lineLooks) return 0;
		this.#edgePipeline
			.with(edgeLayout, this.#lines)
			.with(edgeLookLayout, this.#lineLooks)
			.with(pass)
			.draw(12, this.#edges);
		return 1;
	}

	/** Draw the nodes; how many draws it took. */
	drawNodes(pass: RenderPass): number {
		if (this.#nodes === 0 || !this.#places || !this.#sizes || !this.#colours || !this.#looks)
			return 0;
		this.#nodePipeline
			.with(positionLayout, this.#places)
			.with(sizeLayout, this.#sizes)
			.with(colourLayout, this.#colours)
			.with(lookLayout, this.#looks)
			.with(pass)
			.draw(6, this.#nodes);
		return 1;
	}

	destroy(): void {
		for (const buffer of [
			this.#places,
			this.#sizes,
			this.#colours,
			this.#looks,
			this.#lines,
			this.#lineLooks,
		])
			buffer?.destroy();
		this.#uniforms.buffer.destroy();
	}
}
