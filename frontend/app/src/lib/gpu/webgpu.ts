/**
 * The WebGPU bring-up every hand-written renderer shares (#96): a TypeGPU root, which requests the adapter and the
 * device and owns the device, and the canvas context configured on it. The atlas (`gpu-scatter.svelte`), the knowledge
 * graph (`gpu-graph.svelte`) and the time strip (`rects.ts`) take the same steps, the same premultiplied alpha mode and
 * the same refusal sentence; everything after it (shaders, pipelines, buffers) is theirs.
 *
 * The refusal is a `reason` string rather than a throw because an unsupported browser is a rendering OUTCOME (the
 * canvas shows the sentence), not an exception. The pre-download gate stays `gpu-support.ts`: that one refuses BEFORE
 * the data is fetched; this one hands live handles to a canvas that is already committed.
 *
 * `root.destroy()` destroys the device, so a renderer destroys its root wherever it gives the GPU back.
 */
import {
	d,
	setGlobalJITPreference,
	tgpu,
	type TgpuBuffer,
	type TgpuRoot,
	type TgpuVertexLayout,
	type VertexFlag,
} from 'typegpu';
import { perfEnabled } from './perf.ts';

// TypeGPU can compile its buffer writers with `new Function`, after probing whether it may; under the app's CSP (no
// 'unsafe-eval') the probe alone is a violation, so it is told never to, and writes through its plain writer.
setGlobalJITPreference('disabled');

export type AcquiredGpu = {
	ok: true;
	root: TgpuRoot;
	context: GPUCanvasContext;
	format: GPUTextureFormat;
};

export async function acquireGpuCanvas(
	canvas: HTMLCanvasElement,
): Promise<AcquiredGpu | { ok: false; reason: string }> {
	const reason = 'WebGPU is required (not available in this browser)';
	if (!navigator.gpu) return { ok: false, reason };
	let root: TgpuRoot;
	try {
		// The performance readout's GPU time needs the device made with `timestamp-query` (`perf.ts`); asked for only
		// while the readout is on, and only where the adapter offers it, so the default device is the same as ever.
		root = await tgpu.init(
			perfEnabled() ? { device: { optionalFeatures: ['timestamp-query'] } } : undefined,
		);
	} catch {
		return { ok: false, reason };
	}
	const format = navigator.gpu.getPreferredCanvasFormat();
	try {
		const context = root.configureContext({ canvas, format, alphaMode: 'premultiplied' });
		return { ok: true, root, context, format };
	} catch {
		root.destroy();
		return { ok: false, reason };
	}
}

/** Upload `data` into a vertex buffer from byte `at` (its start by default), byte for byte, straight through the device's queue. TypeGPU's own
 *  `write` first copies into a host-side shadow the buffer then keeps for its lifetime, a second full-size copy of
 *  every per-point array and an extra copy on every upload; the schema and the layout stay TypeGPU's. */
export function writeVertices(
	root: TgpuRoot,
	buffer: TgpuBuffer<d.WgslArray | d.Disarray> & VertexFlag,
	data: ArrayBufferView,
	at = 0,
): void {
	root.device.queue.writeBuffer(buffer.buffer, at, data.buffer, data.byteOffset, data.byteLength);
}

/** The vertex buffer a layout reads. */
export type VertexBuffer<L> =
	L extends TgpuVertexLayout<infer T> ? TgpuBuffer<T> & VertexFlag : never;

/** A vertex buffer of `layout` holding `count` elements: `current` while it is large enough, else one `create` makes
 *  (and `current` destroyed). A buffer only grows, so a recolour or a reposition writes into the one it has. */
export function vertexBufferFor<T extends d.WgslArray | d.Disarray>(
	layout: TgpuVertexLayout<T>,
	current: (TgpuBuffer<T> & VertexFlag) | null,
	count: number,
	create: (schema: T) => TgpuBuffer<T> & VertexFlag,
): TgpuBuffer<T> & VertexFlag {
	// A GPU buffer is never empty: an empty one holds one element.
	const schema = layout.schemaForCount(Math.max(1, count));
	if (current && d.sizeOf(current.dataType) >= d.sizeOf(schema)) return current;
	current?.destroy();
	return create(schema);
}
