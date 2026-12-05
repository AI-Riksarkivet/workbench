/**
 * Coloured rectangles on a WebGPU canvas, drawn as one instanced quad each: what a recording's time axis is made of (the
 * waveform's columns, the lanes, the segments and regions, a track's keyframes, the playhead). Hand-written rather than a
 * plotting library because the waveform must draw with WebGPU (#10) and needs nothing a quad does not give. The canvas is
 * a surface on the app's one device (`core/surface.ts`); the buffers, the layout and the pipeline are TypeGPU's, laid out
 * by their schemas, and the pipeline is `rects.pipeline.ts`, built once on the device (`core/pipelines.ts`).
 *
 * Rectangles are in CSS pixels from the canvas's top left, with straight (not premultiplied) colours. Drawn on demand:
 * nothing animates unless the caller draws again.
 *
 * A caller holds its rectangles between draws: the array it passes is uploaded when it is another array than the one
 * drawn last, and a draw of the same array uploads only the few rectangles passed `over` it (a playhead), so a frame
 * that moves nothing else costs those and the draw call.
 */
import type { FrameMeter } from './frame.ts';
import { writeVertices, type VertexBuffer } from './core/buffers.ts';
import { pipelinesOf } from './core/pipelines.ts';
import { Surface, type SurfaceGpu } from './core/surface.ts';
import type { RenderPipeline } from './core/shaders.ts';
import { program, RECT_FLOATS, rectLayout, rectsLayout } from './rects.pipeline.ts';

export { RECT_FLOATS };

/** What the renderer holds on the device: dropped with it, made again on the next. */
interface OnDevice {
	gpu: SurfaceGpu;
	/** The device's pipeline with this surface's view bound. */
	pipeline: RenderPipeline;
	instances: VertexBuffer<typeof rectLayout> | null;
	bound: RenderPipeline | null;
	capacity: number;
	/** The array the buffer holds from its start: a draw of the same one uploads none of it again. */
	held: Float32Array | null;
}

export class RectRenderer {
	readonly #surface: Surface;
	readonly #meter: FrameMeter | null;
	#on: OnDevice | null = null;

	/**
	 * A renderer on `canvas`, set up on the app's device as soon as there is one and again after a loss (`ready`, after
	 * which the caller draws), or the reason it cannot draw (`refused`, no WebGPU here). `draw` is called at each frame
	 * `requestFrame` asks for. `meter` times its frames while the performance readout is on (`frame.ts`); null, it adds
	 * nothing. A refusal is not final: `retry` asks for the app's device again.
	 */
	constructor(
		canvas: HTMLCanvasElement,
		{
			meter,
			draw,
			ready,
			lost,
			refused,
		}: {
			meter: FrameMeter | null;
			draw: () => void;
			ready: () => void;
			lost: () => void;
			refused: (reason: string) => void;
		},
	) {
		this.#meter = meter;
		this.#surface = Surface.open(canvas, {
			meter,
			draw,
			refused,
			ready: (gpu) => {
				this.#on = RectRenderer.#setUp(gpu);
				ready();
			},
			lost: () => {
				this.#on = null;
				lost();
			},
		});
	}

	static #setUp(gpu: SurfaceGpu): OnDevice {
		const pipeline = pipelinesOf(gpu, program).with(
			gpu.root.createBindGroup(rectsLayout, { view: gpu.view }),
		);
		return { gpu, pipeline, instances: null, bound: null, capacity: 0, held: null };
	}

	/** Whether it can draw: set up on a device. */
	get drawable(): boolean {
		return this.#on !== null;
	}

	/** Draw at the next animation frame; several asks before it are one. */
	requestFrame(): void {
		this.#surface.requestFrame();
	}

	/** Ask for the app's device again after a refusal (`core/host.ts` `retryGpu`). */
	retry(): void {
		this.#surface.retry();
	}

	/** Draw `rects` (`RECT_FLOATS` floats each, `count` of them), then `over` (whole rectangles, drawn last), over a
	 *  canvas `width` x `height` CSS pixels at `dpr`, cleared to transparent first. `rects` is read as unchanged while it
	 *  is the array drawn last: a caller that changes a rectangle passes a new array. */
	draw(
		rects: Float32Array,
		count: number,
		width: number,
		height: number,
		dpr: number,
		over: Float32Array | null = null,
	): boolean {
		const on = this.#on;
		if (on === null || width <= 0 || height <= 0) return false;
		const meter = this.#meter;
		const { root } = on.gpu;
		meter?.begin();
		this.#surface.resize(width, height, dpr);
		const total = count + (over ? over.length / RECT_FLOATS : 0);
		if (total > on.capacity) {
			on.instances?.destroy();
			on.capacity = Math.max(1024, 2 ** Math.ceil(Math.log2(total)));
			on.instances = root.createBuffer(rectLayout.schemaForCount(on.capacity)).$usage('vertex');
			on.bound = on.pipeline.with(rectLayout, on.instances);
			on.held = null;
		}
		if (on.instances) {
			if (on.held !== rects) {
				if (count > 0) writeVertices(root, on.instances, rects.subarray(0, count * RECT_FLOATS));
				on.held = rects;
			}
			if (over && over.length > 0)
				writeVertices(
					root,
					on.instances,
					over,
					count * RECT_FLOATS * Float32Array.BYTES_PER_ELEMENT,
				);
		}
		const bound = on.bound;
		this.#surface.render({ r: 0, g: 0, b: 0, a: 0 }, (pass) => {
			if (total > 0 && bound) bound.with(pass).draw(6, total);
		});
		if (meter) {
			meter.count('rectangles', total);
			meter.calls(total > 0 ? 1 : 0);
		}
		return true;
	}

	/** Give the canvas back: a time axis that unmounts releases its buffer; the device stays the app's. */
	close(): void {
		this.#on?.instances?.destroy();
		this.#on = null;
		this.#surface.close();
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
