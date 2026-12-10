/**
 * A canvas on the app's one device (`host.ts`; `docs/design/renderer.md` §2.2, §2.3): its context configured on that
 * device, its own size and view (`view.ts`), its own frame scheduler and its one render pass a frame. What it draws is
 * its renderer's: the renderer sets it up in `ready` (at open, and again on the device made after a loss) and drops it in
 * `lost`.
 *
 * A surface never destroys the device; closing it unconfigures its canvas and releases what it made itself (its view
 * and its timestamp queries). The renderer releases what it made.
 */
import {
	d,
	type TgpuQuerySet,
	type TgpuRenderPass,
	type TgpuRoot,
	type TgpuUniform,
} from 'typegpu';
import type { FrameMeter } from '../frame.ts';
import { acquireGpu, deterministicCoverage, host, retryGpu, type Gpu } from './host.ts';
import { View } from './view.ts';

export type { TgpuRenderPass as RenderPass } from 'typegpu';

/** What a renderer sets itself up with: the device's root, the canvas's format and the surface's view. */
export interface SurfaceGpu {
	readonly device: GPUDevice;
	readonly root: TgpuRoot;
	readonly format: GPUTextureFormat;
	/** The view uniform its shaders read as `view`. */
	readonly view: TgpuUniform<typeof View>;
}

export interface SurfaceOptions {
	/** Set up everything the canvas draws with on `gpu` and draw: at open, and on the device made after a loss. */
	ready(gpu: SurfaceGpu): void;
	/** The device is gone, and everything made on it: drop it. */
	lost?(): void;
	/** No device: the reason the canvas says instead of drawing, beside a Try again that calls `retry`. */
	refused(reason: string): void;
	/** Draw a frame: what `requestFrame` asked for, at the next animation frame. */
	draw(): void;
	/** The canvas's performance meter while the readout is on (`perf.ts`); null adds nothing. */
	meter: FrameMeter | null;
}

/** A pass's begin and end on the GPU, read after each frame stamped, where the device offers `timestamp-query`. */
class PassStamps {
	readonly #set: TgpuQuerySet<'timestamp'>;
	#reading = false;

	constructor(root: TgpuRoot) {
		this.#set = root.createQuerySet('timestamp', 2);
	}

	/** The writes for this frame's pass; undefined while the last read is busy. */
	writes() {
		if (this.#reading) return undefined;
		return { querySet: this.#set, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 };
	}

	/** Read the frame just submitted, handing its GPU time to `took`. */
	read(took: (ms: number) => void): void {
		this.#reading = true;
		try {
			this.#set.resolve();
		} catch {
			this.#reading = false;
			return;
		}
		this.#set
			.read()
			.then(([begin = 0n, end = 0n]) => {
				if (end > begin) took(Number(end - begin) / 1e6);
			})
			.catch(() => {})
			.finally(() => (this.#reading = false));
	}

	destroy(): void {
		this.#set.destroy();
	}
}

/** Every surface not closed: what the browser suite reads each one's view from (`test-hooks.ts`). */
const open = new Set<Surface>();

export class Surface {
	/** Each open surface's canvas and its view as its shaders read it, while it is set up on a device. */
	static openViews(): { canvas: HTMLCanvasElement; view: TgpuUniform<typeof View> }[] {
		return [...open].flatMap((surface) =>
			surface.#gpu ? [{ canvas: surface.#canvas, view: surface.#gpu.view }] : [],
		);
	}

	readonly #canvas: HTMLCanvasElement;
	readonly #options: SurfaceOptions;
	readonly #unhost: () => void;
	#gpu: (SurfaceGpu & { context: GPUCanvasContext }) | null = null;
	#stamps: PassStamps | null = null;
	#closed = false;
	#frame = 0;
	/** The window `#frame` was asked of. */
	#frameView: Window = window;
	/** The size last written into the view: CSS pixels, then device pixels. */
	#size = [0, 0, 0, 0];

	private constructor(canvas: HTMLCanvasElement, options: SurfaceOptions) {
		this.#canvas = canvas;
		this.#options = options;
		this.#unhost = host({
			lost: () => this.#lost(),
			ready: (gpu) => this.#ready(gpu),
			refused: ({ reason }) => this.#options.refused(reason),
		});
		open.add(this);
	}

	/** A surface on `canvas`, set up on the app's device as soon as there is one (`options.ready`), or refused. */
	static open(canvas: HTMLCanvasElement, options: SurfaceOptions): Surface {
		const surface = new Surface(canvas, options);
		void acquireGpu().then((gpu) => {
			if (surface.#closed || surface.#gpu !== null) return;
			if ('reason' in gpu) options.refused(gpu.reason);
			else surface.#ready(gpu);
		});
		return surface;
	}

	/** The device, root, format and view while the surface is set up; null before, after a loss and once closed. */
	get gpu(): SurfaceGpu | null {
		return this.#gpu;
	}

	#ready(gpu: Gpu): void {
		if (this.#closed || this.#gpu?.device === gpu.device) return;
		const context = this.#canvas.getContext('webgpu');
		if (!context) {
			this.#options.refused('WebGPU is required (not available in this browser)');
			return;
		}
		context.configure({ device: gpu.device, format: gpu.format, alphaMode: 'premultiplied' });
		const view = gpu.root.createUniform(View);
		this.#size = [0, 0, 0, 0];
		const meter = this.#options.meter;
		const stamped = meter !== null && gpu.device.features.has('timestamp-query');
		this.#stamps = stamped ? new PassStamps(gpu.root) : null;
		meter?.attachSurface(gpu.device, this.#canvas, stamped);
		this.#gpu = { device: gpu.device, root: gpu.root, format: gpu.format, view, context };
		this.#options.ready(this.#gpu);
		this.requestFrame();
	}

	#lost(): void {
		if (this.#gpu === null) return;
		this.#gpu = null;
		this.#stamps = null;
		this.#cancelFrame();
		this.#options.lost?.();
	}

	/** Draw at the next animation frame of the window the canvas is in (a panel popped out into a window of its own is
	 *  paced by that window, not by the page that opened it); several asks before it are one frame. */
	requestFrame(): void {
		if (this.#frame !== 0 || this.#closed) return;
		this.#options.meter?.request();
		const view = this.#canvas.ownerDocument.defaultView ?? window;
		this.#frameView = view;
		this.#frame = view.requestAnimationFrame(() => {
			this.#frame = 0;
			this.#options.draw();
		});
	}

	#cancelFrame(): void {
		if (this.#frame === 0) return;
		this.#frameView.cancelAnimationFrame(this.#frame);
		this.#frame = 0;
		// The ask that frame was to answer is not left to stretch a later frame's wait.
		this.#options.meter?.withdraw();
	}

	/** Ask for the app's device again after a refusal: every surface waiting for one is set up on the device that comes,
	 *  or told again that none did (`host.ts`). */
	retry(): void {
		if (this.#closed) return;
		void retryGpu();
	}

	/** Size the canvas's drawing buffer to `width` x `height` CSS pixels at `dpr`, and write the view when it changed. */
	resize(width: number, height: number, dpr: number): void {
		const gpu = this.#gpu;
		if (!gpu) return;
		const w = Math.max(1, Math.round(width * dpr));
		const h = Math.max(1, Math.round(height * dpr));
		const canvas = this.#canvas;
		if (canvas.width !== w) canvas.width = w;
		if (canvas.height !== h) canvas.height = h;
		const [cw, ch, rw, rh] = this.#size;
		if (cw === width && ch === height && rw === w && rh === h) return;
		this.#size = [width, height, w, h];
		gpu.view.write({
			size: d.vec2f(width, height),
			resolution: d.vec2f(w, h),
			deterministic: deterministicCoverage() ? 1 : 0,
		});
	}

	/** One frame: the canvas cleared to `clear`, `record` draws into the pass, and the commands are submitted. Timed by
	 *  the meter from its `encode` to its `end`; the caller began the frame (`meter.begin`) where its own work did, and
	 *  ends it itself when `ends` is false (the image stage, whose labels' canvas is drawn after the pass). */
	render(clear: GPUColor, record: (pass: TgpuRenderPass) => void, ends = true): boolean {
		const gpu = this.#gpu;
		if (!gpu) return false;
		const meter = this.#options.meter;
		meter?.encode();
		const stamps = this.#stamps;
		const timestampWrites = stamps?.writes();
		const encoder = gpu.root.createCommandEncoder();
		const pass = encoder.beginRenderPass({
			colorAttachments: [
				{ view: gpu.context, clearValue: clear, loadOp: 'clear', storeOp: 'store' },
			],
			timestampWrites,
		});
		record(pass);
		pass.end();
		encoder.submit();
		if (ends) meter?.end();
		if (meter && stamps && timestampWrites) stamps.read((ms) => meter.gpuTime(ms));
		return true;
	}

	/** Run `work`, uploads made outside a frame (data arriving, a picture placed), as this canvas's own. */
	uploading(work: () => void): void {
		const meter = this.#options.meter;
		if (meter) meter.uploading(work);
		else work();
	}

	/** Give the canvas back: no more frames, no more restores. */
	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#cancelFrame();
		this.#unhost();
		open.delete(this);
		const gpu = this.#gpu;
		this.#gpu = null;
		if (gpu) {
			gpu.view.buffer.destroy();
			gpu.context.unconfigure();
		}
		this.#stamps?.destroy();
		this.#stamps = null;
	}
}
