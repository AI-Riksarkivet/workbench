/**
 * The performance readout every canvas reports through (#51): opt-in by `perf=1` in the address, and nothing at all
 * without it.
 *
 * **Opt-in.** `startPerf` reads the address once, when the app starts (`hooks.client.ts`): `perf=1` turns the readout
 * on and `perf=0` off, and either is kept in this tab's sessionStorage, so the readout survives the sign-in round trip
 * (which lands the app on the issuer's callback, an address without the parameter) and in-app navigation, and a new tab
 * starts without it. `perf` is not part of a dataset's link (`#lib/dock/link.ts` leaves it as a page parameter of its
 * own) and never of a saved view.
 *
 * **Zero cost when off.** `perfMeter` answers null, so a canvas holds no meter and its every call is `meter?.…`: one
 * null check per frame, its arguments never evaluated, no timer, no allocation, no timestamp query, no DOM. The device
 * a canvas creates is requested exactly as before (`webgpu.ts` asks for `timestamp-query` only when this is on).
 *
 * **What is measured.** A canvas draws on demand, so a frame is one draw it was asked for:
 * - frame time: from the start of the work that produces the frame to the GPU reporting the submitted work done
 *   (`GPUQueue.onSubmittedWorkDone`) on the canvas's own device, split in two. "Prepare" is the CPU's part before the
 *   GPU is handed the frame: for a TypeGPU canvas the draw up to its submit, for a pixi stage the app's own rebuild that
 *   led to the render (`prepare()`, from the top of the annotation layer's sync or the stage's redraw) up to pixi's
 *   render. "Render" is the rest: for pixi its own render (scene walk, batching, encoding) and the GPU's work; for
 *   TypeGPU the GPU's work after the submit. A pixi render no rebuild led to (a pan that only moves the stage) is still
 *   a frame, its prepare zero. Each includes the delivery of the completion callback, so it is an upper bound, and
 *   none includes the compositor showing the frame on screen. When frames are submitted faster than the GPU finishes
 *   them, each one's render includes the wait behind the ones before it: the backlog, reported as the most frames in
 *   flight at once.
 * - GPU time: the render pass's own begin and end timestamps (`timestamp-query`), where the adapter offers the feature
 *   and the renderer's pass takes timestamp writes (the TypeGPU canvases; pixi's passes take none). Sampled on the
 *   frames whose pass carried the writes: while one read is in flight the next frames carry none.
 * - what was drawn and the draw calls: counted by the canvas, where it knows them.
 */
import type { Application, WebGPURenderer } from 'pixi.js';
import type { TgpuQuerySet, TgpuRoot } from 'typegpu';
import { distribution, frameRate, Ring, WINDOW, type Distribution } from './perf-stats.ts';

const STORAGE_KEY = 'workbench.perf';

let enabled = false;

/** Read the readout's switch from the address the app started at, or from this tab's earlier choice. */
export function startPerf(url: URL): void {
	const asked = url.searchParams.get('perf');
	try {
		if (asked === '1') sessionStorage.setItem(STORAGE_KEY, '1');
		else if (asked === '0') sessionStorage.removeItem(STORAGE_KEY);
		enabled = asked === '1' || (asked !== '0' && sessionStorage.getItem(STORAGE_KEY) === '1');
	} catch {
		// Storage refused (a private window, blocked site data): the address alone decides.
		enabled = asked === '1';
	}
}

/** Whether the readout is on. */
export function perfEnabled(): boolean {
	return enabled;
}

/** The GPU adapter a canvas's device is on, as the browser describes it. */
export interface AdapterReading {
	vendor: string;
	architecture: string;
	device: string;
	description: string;
	/** The browser's own word, where it gives one (`GPUAdapterInfo.isFallbackAdapter`). */
	isFallbackAdapter: boolean | null;
	/** Whether the adapter renders on the CPU, and what says so. */
	software: boolean;
	softwareBy: string | null;
}

/** One canvas's readings. */
export interface CanvasReading {
	name: string;
	renderer: 'typegpu' | 'pixi' | null;
	/** What its frame time is measured from and to. */
	frameTime: string;
	canvas: { cssWidth: number; cssHeight: number; width: number; height: number } | null;
	adapter: AdapterReading | null;
	/** What its last frame drew, by name. */
	drawn: Record<string, number>;
	drawCalls: number | null;
	/** Why there is no draw-call count, when there is none. */
	drawCallsNote: string | null;
	/** Frames since the canvas started. */
	frames: number;
	/** Frames a second while it produces them; null while it is idle. */
	rate: number | null;
	/** The distribution of the last `window` frame times, in milliseconds. */
	frameMs: Distribution | null;
	/** What "prepare" and "render" cover on this canvas. */
	prepareTime: string;
	renderTime: string;
	/** The two parts of each frame time, over the same window, in milliseconds. */
	prepareMs: Distribution | null;
	renderMs: Distribution | null;
	/** That a frame's time includes waiting behind the frames before it. */
	queueing: string;
	/** The most frames submitted and not yet done at once, over the window: 1 means none waited behind another. */
	backlogMax: number | null;
	/** The distribution of the GPU's own times, in milliseconds; null when there are none. */
	gpuMs: Distribution | null;
	/** Where the GPU time comes from, or why it is not available. */
	gpuTime: string;
}

/** Every reading of the page, as "Copy readings" copies it. */
export interface PageReadings {
	taken: string;
	commit: string | null;
	commitNote: string | null;
	userAgent: string;
	devicePixelRatio: number;
	/** How many frames each distribution is over, at most. */
	window: number;
	canvases: CanvasReading[];
}

/** Named in an adapter's description when it renders on the CPU. */
const SOFTWARE = /swiftshader|llvmpipe|lavapipe|softpipe|software|basic render/i;

function adapterOf(device: GPUDevice): AdapterReading | null {
	const info: GPUAdapterInfo | undefined = device.adapterInfo;
	if (!info) return null;
	const fallback = typeof info.isFallbackAdapter === 'boolean' ? info.isFallbackAdapter : null;
	const named = SOFTWARE.exec(
		[info.vendor, info.architecture, info.device, info.description].join(' '),
	);
	return {
		vendor: info.vendor,
		architecture: info.architecture,
		device: info.device,
		description: info.description,
		isFallbackAdapter: fallback,
		software: fallback === true || named !== null,
		softwareBy:
			fallback === true ? 'isFallbackAdapter' : named !== null ? `named "${named[0]}"` : null,
	};
}

const TYPEGPU_FRAME =
	'from the start of the draw to the GPU reporting the work done (queue.onSubmittedWorkDone), which includes the callback’s delivery and not the time to the screen';
const TYPEGPU_PREPARE =
	'the CPU from the start of the draw to its submit: uniforms, buffers and encoding';
const TYPEGPU_RENDER = 'from the submit to the GPU reporting the work done';
const PIXI_FRAME =
	'from the start of the app’s rebuild that led to the render (the annotation layer’s sync, the stage’s redraw), or of pixi’s render when none did, to the GPU reporting the work done on pixi’s device (queue.onSubmittedWorkDone), which includes the callback’s delivery and not the time to the screen';
const PIXI_PREPARE =
	'the app’s own rebuild before pixi renders, on the CPU: the annotation layer’s culling, its Graphics rebuilt per group and colour with every shape drawn into them and its mask pass, or the stage’s transform; zero for a render no rebuild led to';
const PIXI_RENDER =
	'pixi’s render (its scene walk, batching and encoding on the CPU) and the GPU’s work, to the work done';
const QUEUEING =
	'a frame’s time includes waiting behind the frames submitted before it: when frames come faster than the GPU finishes them, the times grow with the backlog (backlogMax), which is a real cost, not a measuring error';

/** The timestamp writes a pass carries: its begin into query 0, its end into query 1. */
interface PassTimestamps {
	querySet: TgpuQuerySet<'timestamp'>;
	beginningOfPassWriteIndex: number;
	endOfPassWriteIndex: number;
}

/** One canvas's meter: its frames, its GPU times and what it drew. Made only while the readout is on. */
export class FrameMeter {
	readonly #frames = new Ring();
	readonly #prepares = new Ring();
	readonly #renders = new Ring();
	readonly #depths = new Ring();
	readonly #starts = new Ring();
	readonly #gpu = new Ring();
	#total = 0;
	/** The frame's start, and where its prepare ends and its render begins (negative: not yet). */
	#t0 = 0;
	#split = -1;
	/** Where an app's rebuild began that no render has consumed yet (negative: none). */
	#prepareAt = -1;
	/** Frames submitted and not yet done. */
	#inFlight = 0;
	#renderer: CanvasReading['renderer'] = null;
	#device: GPUDevice | null = null;
	#canvas: HTMLCanvasElement | null = null;
	#writes: PassTimestamps | null = null;
	/** Whether this frame's pass carries the timestamp writes. */
	#stamped = false;
	/** Whether a timestamp read is in flight: the query set is busy until it ends. */
	#reading = false;
	#gpuNote = 'not available: the canvas has no GPU device yet';
	#drawn: Record<string, number> = {};
	#drawCalls: number | null = null;
	#drawCallsNote: string | null = null;
	#detach: (() => void) | null = null;
	/** Counts read when the readings are taken rather than per frame (a scene graph walked). */
	census: (() => Record<string, number>) | null = null;

	constructor(readonly name: string) {}

	/** A TypeGPU canvas: its device, and the query set its passes write timestamps into where the device has them. */
	attachRoot(root: TgpuRoot, canvas: HTMLCanvasElement): void {
		this.#writes?.querySet.destroy();
		this.#writes = null;
		this.#renderer = 'typegpu';
		this.#device = root.device;
		this.#canvas = canvas;
		if (root.enabledFeatures.has('timestamp-query')) {
			this.#writes = {
				querySet: root.createQuerySet('timestamp', 2),
				beginningOfPassWriteIndex: 0,
				endOfPassWriteIndex: 1,
			};
			this.#gpuNote = 'timestamp queries: the render pass’s own begin and end on the GPU';
		} else {
			this.#gpuNote = 'not available: the adapter does not offer timestamp-query';
		}
	}

	/** A pixi stage: timed by its renderer's own prerender and postrender steps, waited on through its device. */
	attachPixi(app: Application): void {
		this.#detach?.();
		const renderer = app.renderer;
		this.#renderer = 'pixi';
		this.#canvas = app.canvas;
		this.#device = renderer.name === 'webgpu' ? (renderer as WebGPURenderer).gpu.device : null;
		this.#gpuNote = 'not available: pixi’s render passes take no timestamp writes';
		this.#drawCallsNote = 'pixi 8 reports no draw-call count; what was drawn is counted by the app';
		// Added after pixi's own systems, so `postrender` runs after the encoder system submitted the frame. The frame
		// began where the app's rebuild did, when one led here (`prepare`), else here.
		const hook = {
			prerender: () => {
				const now = performance.now();
				this.#t0 = this.#prepareAt >= 0 ? this.#prepareAt : now;
				this.#split = now;
				this.#prepareAt = -1;
			},
			postrender: () => this.end(),
		};
		renderer.runners.prerender.add(hook);
		renderer.runners.postrender.add(hook);
		this.#detach = () => {
			renderer.runners.prerender.remove(hook);
			renderer.runners.postrender.remove(hook);
		};
	}

	/** A frame begins. */
	begin(): void {
		this.#t0 = performance.now();
		this.#split = -1;
	}

	/** The app begins work that ends in a pixi render: the frame is timed from here. The earliest of nested calls holds. */
	prepare(): void {
		if (this.#prepareAt < 0) this.#prepareAt = performance.now();
	}

	/** The app's render call returned: a rebuild no render consumed (pixi skipped it) is not carried to the next. */
	prepared(): void {
		this.#prepareAt = -1;
	}

	/** The timestamp writes for this frame's render pass, or undefined when the device has none or a read is busy. */
	timestampWrites(): PassTimestamps | undefined {
		if (this.#writes === null || this.#reading) return undefined;
		this.#stamped = true;
		return this.#writes;
	}

	/** The frame was submitted: it is timed when the GPU reports it done. */
	end(): void {
		const t0 = this.#t0;
		const split = this.#split >= 0 ? this.#split : performance.now();
		this.#split = -1;
		this.#total += 1;
		this.#starts.push(t0);
		const device = this.#device;
		if (device !== null) {
			this.#inFlight += 1;
			this.#depths.push(this.#inFlight);
			device.queue.onSubmittedWorkDone().then(
				() => {
					const done = performance.now();
					this.#inFlight -= 1;
					this.#frames.push(done - t0);
					this.#prepares.push(split - t0);
					this.#renders.push(done - split);
				},
				() => (this.#inFlight -= 1),
			);
		}
		if (this.#stamped) {
			this.#stamped = false;
			this.#readTimestamps();
		}
	}

	/** What the frame drew: `value` of `name` (points, pictures, rectangles, shapes). */
	count(name: string, value: number): void {
		this.#drawn[name] = value;
	}

	/** How many draw calls the frame made. */
	calls(value: number): void {
		this.#drawCalls = value;
	}

	#readTimestamps(): void {
		const writes = this.#writes;
		if (writes === null) return;
		this.#reading = true;
		try {
			writes.querySet.resolve();
		} catch {
			this.#reading = false;
			return;
		}
		writes.querySet
			.read()
			.then(([begin = 0n, end = 0n]) => {
				if (end > begin) this.#gpu.push(Number(end - begin) / 1e6);
			})
			.catch(() => {})
			.finally(() => (this.#reading = false));
	}

	/** The readings as they stand at `now`. */
	reading(now: number = performance.now()): CanvasReading {
		const canvas = this.#canvas;
		const pixi = this.#renderer === 'pixi';
		return {
			name: this.name,
			renderer: this.#renderer,
			frameTime: pixi ? PIXI_FRAME : TYPEGPU_FRAME,
			canvas: canvas
				? {
						cssWidth: canvas.clientWidth,
						cssHeight: canvas.clientHeight,
						width: canvas.width,
						height: canvas.height,
					}
				: null,
			adapter: this.#device ? adapterOf(this.#device) : null,
			drawn: { ...this.#drawn, ...this.census?.() },
			drawCalls: this.#drawCalls,
			drawCallsNote: this.#drawCalls === null ? this.#drawCallsNote : null,
			frames: this.#total,
			rate: frameRate(this.#starts.toArray(), now),
			frameMs: distribution(this.#frames.toArray()),
			prepareTime: pixi ? PIXI_PREPARE : TYPEGPU_PREPARE,
			renderTime: pixi ? PIXI_RENDER : TYPEGPU_RENDER,
			prepareMs: distribution(this.#prepares.toArray()),
			renderMs: distribution(this.#renders.toArray()),
			queueing: QUEUEING,
			backlogMax: this.#depths.size > 0 ? Math.max(...this.#depths.toArray()) : null,
			gpuMs: distribution(this.#gpu.toArray()),
			gpuTime: this.#gpuNote,
		};
	}

	/** The canvas is gone: its meter leaves the page's readings. */
	dispose(): void {
		this.#detach?.();
		this.#detach = null;
		this.#writes?.querySet.destroy();
		this.#writes = null;
		this.#device = null;
		live.delete(this);
	}
}

const live = new Set<FrameMeter>();

/** A meter for the canvas `name` while the readout is on; null, and nothing made, while it is off. */
export function perfMeter(name: string): FrameMeter | null {
	if (!enabled) return null;
	const meter = new FrameMeter(name);
	live.add(meter);
	return meter;
}

/** Every canvas's readings on the page, with the browser's and the build's. */
export function pageReadings(): PageReadings {
	const now = performance.now();
	return {
		taken: new Date().toISOString(),
		commit: null,
		commitNote: 'the build does not carry its commit',
		userAgent: navigator.userAgent,
		devicePixelRatio: window.devicePixelRatio,
		window: WINDOW,
		canvases: [...live].map((meter) => meter.reading(now)),
	};
}
