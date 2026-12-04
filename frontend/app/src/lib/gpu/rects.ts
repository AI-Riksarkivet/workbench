/**
 * Coloured rectangles on a WebGPU canvas, drawn as one instanced quad each: what a recording's time axis is made of (the
 * waveform's columns, the lanes, the segments and regions, a track's keyframes, the playhead). Hand-written rather than a
 * plotting library because the waveform must draw with WebGPU (#10) and needs nothing a quad does not give; the bring-up is
 * the canvases' shared one (`webgpu.ts`), and the buffers, layouts and pipeline are TypeGPU's, laid out by their schemas.
 *
 * Rectangles are in CSS pixels from the canvas's top left, with straight (not premultiplied) colours; the canvas is
 * sized in device pixels by the caller's `resize`. Drawn on demand: nothing animates unless the caller draws again.
 *
 * A caller holds its rectangles between draws: the array it passes is uploaded when it is another array than the one
 * drawn last, and a draw of the same array uploads only the few rectangles passed `over` it (a playhead), so a frame
 * that moves nothing else costs those and the draw call.
 */
import { d, tgpu, type TgpuRenderPipeline, type TgpuRoot, type TgpuUniform } from 'typegpu';
import type { FrameMeter } from './frame.ts';
import { acquireGpuCanvas, writeVertices, type VertexBuffer } from './webgpu.ts';

/** One rectangle: its corners (x0, y0, x1, y1), then its colour (r, g, b, a in [0, 1]). */
const Rect = d.struct({ rect: d.vec4f, colour: d.vec4f });
const rectLayout = tgpu.vertexLayout(d.arrayOf(Rect), 'instance');

/** Floats per rectangle, in `Rect`'s order: what a caller packs each rectangle into. */
export const RECT_FLOATS = d.sizeOf(Rect) / Float32Array.BYTES_PER_ELEMENT;

/** The canvas's size in CSS pixels. */
const View = d.struct({ size: d.vec2f });

export class RectRenderer {
	private capacity = 0;
	private instances: VertexBuffer<typeof rectLayout> | null = null;
	private bound: TgpuRenderPipeline | null = null;
	/** The array the buffer holds from its start: a draw of the same one uploads none of it again. */
	private held: Float32Array | null = null;
	private destroyed = false;

	private constructor(
		private readonly root: TgpuRoot,
		private readonly context: GPUCanvasContext,
		private readonly pipeline: TgpuRenderPipeline,
		private readonly view: TgpuUniform<typeof View>,
		private readonly meter: FrameMeter | null,
	) {}

	/** A renderer on `canvas`, or the reason there is none (no WebGPU here). `meter` times its frames while the
	 *  performance readout is on (`frame.ts`); null, it adds nothing. */
	static async create(
		canvas: HTMLCanvasElement,
		meter: FrameMeter | null = null,
	): Promise<RectRenderer | { reason: string }> {
		const gpu = await acquireGpuCanvas(canvas);
		if (!gpu.ok) return { reason: gpu.reason };
		const { root, context, format } = gpu;
		meter?.attachRoot(root, canvas);
		const view = root.createUniform(View);
		const vertex = tgpu.vertexFn({
			in: { corner: d.builtin.vertexIndex, rect: d.vec4f, colour: d.vec4f },
			out: { position: d.builtin.position, colour: d.vec4f },
		}) /* wgsl */ `{
	let xs = array<f32, 6>(0.0, 1.0, 0.0, 0.0, 1.0, 1.0);
	let ys = array<f32, 6>(0.0, 0.0, 1.0, 1.0, 0.0, 1.0);
	let p = vec2f(mix(in.rect.x, in.rect.z, xs[in.corner]), mix(in.rect.y, in.rect.w, ys[in.corner]));
	let position = vec4f(p.x / view.size.x * 2.0 - 1.0, 1.0 - p.y / view.size.y * 2.0, 0.0, 1.0);
	return Out(position, in.colour);
}`.$uses({ view });
		const fragment = tgpu.fragmentFn({
			in: { colour: d.vec4f },
			out: d.vec4f,
		}) /* wgsl */ `{
	return vec4f(in.colour.rgb * in.colour.a, in.colour.a);
}`;
		const pipeline = root.createRenderPipeline({
			attribs: rectLayout.attrib,
			vertex,
			fragment,
			targets: {
				format,
				blend: {
					color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
					alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
				},
			},
			primitive: { topology: 'triangle-list' },
		});
		// Built now rather than on the first draw, as a raw `createRenderPipeline` was.
		pipeline.initSync();
		return new RectRenderer(root, context, pipeline, view, meter);
	}

	/** Draw `rects` (`RECT_FLOATS` floats each, `count` of them), then `over` (whole rectangles, drawn last), over a
	 *  canvas `width` x `height` CSS pixels, cleared to transparent first. `rects` is read as unchanged while it is the
	 *  array drawn last: a caller that changes a rectangle passes a new array. */
	draw(
		rects: Float32Array,
		count: number,
		width: number,
		height: number,
		over: Float32Array | null = null,
	): boolean {
		if (this.destroyed || width <= 0 || height <= 0) return false;
		const { root, meter } = this;
		meter?.begin();
		const total = count + (over ? over.length / RECT_FLOATS : 0);
		if (total > this.capacity) {
			this.instances?.destroy();
			this.capacity = Math.max(1024, 2 ** Math.ceil(Math.log2(total)));
			this.instances = root.createBuffer(rectLayout.schemaForCount(this.capacity)).$usage('vertex');
			this.bound = this.pipeline.with(rectLayout, this.instances);
			this.held = null;
		}
		this.view.write({ size: d.vec2f(width, height) });
		if (this.instances) {
			if (this.held !== rects) {
				if (count > 0) writeVertices(root, this.instances, rects.subarray(0, count * RECT_FLOATS));
				this.held = rects;
			}
			if (over && over.length > 0)
				writeVertices(
					root,
					this.instances,
					over,
					count * RECT_FLOATS * Float32Array.BYTES_PER_ELEMENT,
				);
		}
		meter?.encode();
		const encoder = root.createCommandEncoder();
		const pass = encoder.beginRenderPass({
			colorAttachments: [
				{
					view: this.context,
					clearValue: { r: 0, g: 0, b: 0, a: 0 },
					loadOp: 'clear',
					storeOp: 'store',
				},
			],
			timestampWrites: meter?.timestampWrites(),
		});
		if (total > 0 && this.bound) this.bound.with(pass).draw(6, total);
		pass.end();
		encoder.submit();
		if (meter) {
			meter.end();
			meter.count('rectangles', total);
			meter.calls(total > 0 ? 1 : 0);
		}
		return true;
	}

	/** Release the device: a time axis that unmounts gives its GPU back. */
	destroy(): void {
		if (this.destroyed) return;
		this.destroyed = true;
		this.instances?.destroy();
		this.view.buffer.destroy();
		this.root.destroy();
	}
}

/** A CSS colour as straight RGBA floats, through the browser's own parser (an OKLCH token converts as the page paints
 *  it); `alpha` multiplies the colour's own. */
export function rgba(css: string, alpha = 1): [number, number, number, number] {
	const context = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
	if (!context) return [0, 0, 0, alpha];
	context.clearRect(0, 0, 1, 1);
	context.fillStyle = '#000000';
	context.fillStyle = css;
	context.fillRect(0, 0, 1, 1);
	const [r = 0, g = 0, b = 0, a = 255] = context.getImageData(0, 0, 1, 1).data;
	return [r / 255, g / 255, b / 255, (a / 255) * alpha];
}
