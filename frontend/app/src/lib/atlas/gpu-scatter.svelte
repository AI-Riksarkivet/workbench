<script lang="ts">
	import { frameIn } from '#lib/element-size.ts';
	import { untrack } from 'svelte';
	import { vertexBufferFor, writeBytes, type VertexBuffer } from '#lib/gpu/core/buffers.ts';
	import { d, type RenderPipeline } from '#lib/gpu/core/shaders.ts';
	import { MAX_CANVAS_RATIO, Surface, type SurfaceGpu } from '#lib/gpu/core/surface.ts';
	import { pipelinesCompiled, pipelinesOf } from '#lib/gpu/core/pipelines.ts';
	import { CameraEase, heldOnResize, RESIZE_STEP, type Camera } from '#lib/gpu/camera-ease.ts';
	import { LabelPlacer } from '#lib/gpu/text/placement.ts';
	import { RASTER_BYTES } from '#lib/gpu/text/text-atlas.ts';
	import { TextLayer, type Drawn } from '#lib/gpu/text/text-layer.ts';
	import { themeRgba } from '#lib/gpu/theme-colours.svelte.ts';
	import ZoomControls from '#lib/media/image/ZoomControls.svelte';
	import { DensityLayer } from './atlas-density.ts';
	import { DENSITY_BYTES } from './atlas-density.pipeline.ts';
	import { densityOpacity, pointLook } from './atlas-look.ts';
	import {
		MARK_FLOATS,
		markLayout,
		marksLayout,
		program as marksProgram,
	} from './atlas-marks.pipeline.ts';
	import {
		SPOKE_FLOATS,
		spokesLayout,
		program as spokesProgram,
		type Mark,
		type NearMarks,
	} from './atlas-spokes.pipeline.ts';
	import { nameOpacity, type MapName } from './atlas-names.ts';
	import { appearance } from '@ui-kit/core/appearance';
	import { Button } from '@ui-kit/core/button';
	import { perfMeter } from '#lib/gpu/perf.ts';
	import PerfReadout from '#lib/gpu/PerfReadout.svelte';
	import { viewTransitions } from '#lib/view-transition.svelte.ts';
	import { pointInPolygon, type Pt } from './atlas-geometry.ts';
	import { ThumbLayer, type DrawnThumb } from './atlas-thumb-layer.ts';
	import { ThumbLoader, type ThumbsInput, type ThumbWant } from './atlas-thumb-loader.ts';
	import {
		cellGrid,
		cellSide,
		declutter,
		pictureAt,
		placeCells,
		REST_MS,
		TILE_BYTES,
		TILE_CAP,
		TileLru,
		ZOOM_FLOOR,
		type CellGrid,
		type PlacedCell,
		type Rect,
		type ThumbPlacement,
	} from './atlas-thumbs.ts';
	import {
		colourLayout,
		COVER_WORDS,
		pointsInputs,
		pointsLayout,
		positionLayout,
		program,
		stateLayout,
		type PointsInputs,
	} from './atlas-points.pipeline.ts';
	/**
	 * gpu-scatter — a self-contained WebGPU point-scatter renderer for the atlas.
	 *
	 * Modern WebGPU only, a surface on the app's one device (`#lib/gpu/core`), through
	 * TypeGPU (its schemas lay out the uniforms and the vertex buffers; the pipeline is
	 * `atlas-points.pipeline.ts`): the point renderer uses instanced quads (WebGPU has no
	 * point-size primitive) shaded into round, premultiplied-alpha sprites. The
	 * component owns ONLY pixels + camera + pointer gestures; all data/colour/
	 * selection logic stays in AtlasMap, which feeds us split GPU data and
	 * receives DATA-space callbacks.
	 *
	 * DATA SPLIT (for cheap slider dimming — see #2): instead of one premultiplied
	 * RGBA buffer rebuilt on every filterAlpha tick, AtlasMap feeds:
	 *   • xBits/yBits — raw float16 position bits (the GPU vertex buffer, #3);
	 *   • baseRgb     — per-point category hue (rebuilt only on colorBy/theme);
	 *   • state       — 1 byte/point membership enum (rebuilt only on filter/
	 *                   selection/hidden); 0=NORMAL 1=NOISE 2=DIMMED 3=HIDDEN;
	 *   • filterAlpha/noiseAlpha — uniforms the shader applies per state.
	 * A slider drag writes the uniforms only, never a vertex buffer.
	 *
	 * Drawn in one pass, in this order: the density under the points (`atlas-density.ts`), the spokes to an item's listed neighbours, the points, sized and faded
	 * by how many share the view (`atlas-look.ts`), their pictures, the hovered and the active point ringed, and the
	 * names of the regions (at most MAP_NAMES, the larger group's where two would meet, `atlas-names.ts`). A hovered
	 * point's own group stays lit and the others dim.
	 *
	 *   • onHover(dataX, dataY, over, covered) — rAF-throttled cursor → data coords, the picture under it (its point
	 *                                   and how many points it stands for), and whether a data position lies in a cell
	 *                                   whose dots are left out under its picture (no dot is drawn there to find)
	 *   • onHoverEnd()           — pointer left the canvas
	 *   • onPick(dataX, dataY, over, covered) — a click (drag-free) at data coords, the picture it hit, and the same
	 *   • onLasso(flatDataXY, pictured) — lasso polygon vertices in DATA coords, and the cells of the pictures inside it
	 *
	 * Camera is data-space pan/zoom (cursor-anchored wheel). The lasso draws on a
	 * separate 2D overlay so the GPU surface is never disturbed mid-gesture.
	 *
	 * `data-ready` on the canvas is true once the map has drawn and no page transition covers it: while one runs the
	 * browser hit-tests every pointer and wheel event to the document root (`#lib/view-transition.svelte.ts`), so a
	 * gesture made then never reaches the map.
	 *
	 * A lost device is restored by the app (`#lib/gpu/core/host.ts`): the pipelines, the buffers and the pictures are made
	 * again on the new one from the props this holds, with the camera where the reader left it.
	 */

	/** How much of their opacity the dimmed points keep while an item's neighbours are lit. */
	const NEAR_DIMS = 0.35;
	/** The least radius a marked point is drawn at, and a listed neighbour, CSS px: neighbours crowd where they are near. */
	const MARK_RADIUS = 4;
	const NEAR_RADIUS = 2.5;

	type Mode = 'lasso' | 'pan';
	type FitBounds = { minX: number; minY: number; maxX: number; maxY: number };
	type Insets = { top: number; right: number; bottom: number; left: number };
	type Box = { left: number; top: number; width: number; height: number };
	type PictureHit = { index: number; count: number };
	/** Whether data `(x, y)` lies in a cell whose dots are left out under its picture. */
	type Covered = (x: number, y: number) => boolean;

	let {
		xBits,
		yBits,
		fitBounds,
		fitGrows = false,
		baseRgb,
		// aliased: a bare `state` binding shadows the `$state` rune (svelte error).
		state: pointState,
		filterAlpha,
		noiseAlpha,
		pointSize,
		width,
		height,
		background,
		onHover,
		onHoverEnd,
		onPick,
		onLasso,
		mode,
		marker = null,
		hovered = null,
		near = null,
		names = [],
		density = true,
		focus = null,
		onFocused,
		onMoved,
		insets = { top: 0, right: 0, bottom: 0, left: 0 },
		thumbs = null,
		thumbPlacement = 'grid',
		obstacles = () => [],
		onView,
		arrivals = null,
		spans = null,
	}: {
		xBits: Uint16Array; // raw float16 bits, length count — GPU position X
		yBits: Uint16Array; // raw float16 bits, length count — GPU position Y
		fitBounds: FitBounds; // data extent (from decoded f32 in AtlasMap) for fit()
		/** Whether `fitBounds` is the extent of the points arrived so far, which grows as more arrive: refitted to while
		 *  the reader has not moved the camera, never after. */
		fitGrows?: boolean;
		baseRgb: Uint8Array; // length 3*count or 4*count, per-point category RGB hue
		state: Uint8Array; // length count, membership enum (0 NORMAL / 1 NOISE / 2 DIMMED / 3 HIDDEN)
		filterAlpha: number; // 0..120 byte-scale opacity of DIMMED points (slider)
		noiseAlpha: number; // 0..255 byte-scale opacity of NOISE points (const)
		pointSize: number; // CSS px diameter, drawn at the canvas's ratio; 0 sizes them by how many share the view
		width: number; // css px
		height: number; // css px
		background: string; // css hex, e.g. '#0a0a0a'
		/** `over`: the picture under the cursor, whose point a hover and a pick act on as on its dot. */
		onHover: (dataX: number, dataY: number, over: PictureHit | null, covered: Covered) => void;
		onHoverEnd: () => void;
		onPick: (dataX: number, dataY: number, over: PictureHit | null, covered: Covered) => void;
		/** flat [x0,y0,x1,y1,...] in DATA coords, and the cells (by centre, `side` across) of the pictures inside it. */
		onLasso: (
			polyDataXY: number[],
			pictured: { cells: { x: number; y: number }[]; side: number },
		) => void;
		mode: Mode;
		/** The active point, ringed in the accent, and its name beside it; and the hovered one, ringed in the text's
		 *  colour, whose group stays lit while the rest dims. */
		marker?: (Mark & { name: string }) | null;
		hovered?: Mark | null;
		/** The listed neighbours of a point: each ringed in the accent and joined to it by a spoke, the nearer the
		 *  stronger. */
		near?: NearMarks | null;
		/** The regions' names, any order. */
		names?: readonly MapName[];
		/** Whether the density is drawn under the points, where there are enough of them. */
		density?: boolean;
		/** A point to centre the camera on once, in DATA coords, numbered so each request moves the camera once. */
		focus?: { seq: number; x: number; y: number } | null;
		/** Told the request it moved the camera for. */
		onFocused?: (seq: number) => void;
		/** Told each time the person pans or zooms the camera. */
		onMoved?: () => void;
		/** Css px the overlays drawn over the map cover at each edge: the fit keeps the points out of them. */
		insets?: Insets;
		/** Draw the points as their pictures where they are large enough on screen; null draws dots only. */
		thumbs?: ThumbsInput | null;
		/** Where a picture is drawn: at its cell's centre, or at its point's own position. */
		thumbPlacement?: ThumbPlacement;
		/** The overlays drawn over the map, in css px from the canvas's top left: no picture is laid out under one. */
		obstacles?: () => Box[];
		/** Told the box of data the canvas shows, each time the camera or the canvas changes: what its points' chunks
		 *  are fetched for. */
		onView?: (box: { minX: number; minY: number; maxX: number; maxY: number }) => void;
		/** The ranges of points whose positions alone changed since the last `xBits` (a chunk of them arriving into
		 *  arrays of the same length), numbered so each is written once: only those are written to the GPU. */
		arrivals?: { seq: number; ranges: readonly (readonly [number, number])[] } | null;
		/** The runs of points to draw, each `[from, to)`, in order; null draws every point. A point whose chunk has not
		 *  arrived is in none, so it costs the GPU no vertex: on a software adapter a frame's cost is its instances. */
		spans?: readonly (readonly [number, number])[] | null;
	} = $props();

	/** Device pixels to a CSS pixel: the canvas's own window's ratio (`Surface.ratio`), at most `MAX_CANVAS_RATIO`. The
	 *  camera's `scale` is in device pixels, so a change of it rescales the camera to show the same. */
	let dpr = $state(1);
	function ratioChanged(next: number): void {
		const by = next / dpr;
		dpr = next;
		ease.stop();
		scale *= by;
		fitScale *= by;
		text?.rescale(next);
		thumbLayer?.rescale(dpr);
		if (thumbs) scheduleRest(0);
		requestDraw();
	}

	/** The performance readout's meter, only while `perf=1` is on (`#lib/gpu/perf.ts`); null costs a check a frame. */
	const meter = perfMeter('atlas');
	$effect(() => () => meter?.dispose());

	let gpuCanvas = $state<HTMLCanvasElement | null>(null);
	let overlayCanvas = $state<HTMLCanvasElement | null>(null);
	let gpuError = $state<string | null>(null);

	// ── camera (data coords at canvas centre + device-px per data unit) ───────
	let center = $state.raw<[number, number]>([0, 0]);
	let scale = $state(1);
	/** Whether the reader moved the camera since the last fit: a fit on an overlay's resize never undoes their view. */
	let moved = false;
	/** Whether the camera is where a request centred it (`focus`), and the reader has not moved it since: a resize keeps
	 *  the point in the middle. */
	let centred = false;
	/** The scale of the last fit, which the pictures' zoom floor and the zoom's percent are measured from. */
	let fitScale = $state(1);
	const ease = new CameraEase();
	/** The most names drawn on the regions, their size, CSS px, and how long one is drawn, in characters. */
	const MAP_NAMES = 64;
	const MAP_NAME_PX = 13;
	const MAP_NUMBER_PX = 10;
	/** How much of the room around a name and its number is shared, CSS px, so they stand a space apart. */
	const NUMBER_OVERLAP = 3;
	const MAP_NAME_CHARS = 36;
	/** A group of fewer points than this is named beside its points, not over them. */
	const NAMED_OVER = 60;

	// ── GPU handles (plain refs; not reactive) ────────────────────────────────
	let surface: Surface | null = null;
	let gpu: GpuHandles | null = null;
	/** Whether the camera was fitted on a first device: one set up after a loss keeps the reader's. */
	let opened = false;
	// Each vertex buffer is reused across recolours/repositions (a write only) and replaced ONLY when the data
	// outgrows it (`vertexBufferFor`). The hot path (a filterAlpha slider tick) touches NO vertex buffer at all, it
	// writes the uniform, and a selection change re-uploads only the state buffer.
	let posBuffer: VertexBuffer<typeof positionLayout> | null = null;
	let colorBuffer: VertexBuffer<typeof colourLayout> | null = null;
	let stateBuffer: VertexBuffer<typeof stateLayout> | null = null;
	let count = 0;
	let text: TextLayer | null = null;
	let marksPipeline: RenderPipeline | null = null;
	let marksBuffer: VertexBuffer<typeof marksLayout> | null = null;
	let spokesPipeline: RenderPipeline | null = null;
	let spokesBuffer: VertexBuffer<typeof spokesLayout> | null = null;
	let densityLayer: DensityLayer | null = null;
	/** Whether the points, their colours, their states or which are drawn changed since the density was made. */
	let densityStale = true;
	let ready = false; // device + pipeline initialised
	/** Bumped each time a device is set up, so what is built on it (the pictures) is built again. */
	let gpuGeneration = $state(0);
	/** Whether the map has drawn on the device it holds: with no page transition covering it, it takes the pointer. */
	let drawnOnce = $state(false);

	// identity tracking so we re-upload only when a prop's buffer actually swaps
	let lastXBits: Uint16Array | null = null;
	let lastBaseRgb: Uint8Array | null = null;
	let lastState: Uint8Array | null = null;

	// ── clear colour parsed from the background hex (0..1, opaque) ────────────
	function clearRgb(hex: string): GPUColor {
		let h = hex.trim().replace('#', '');
		if (h.length === 3) h = h[0]! + h[0]! + h[1]! + h[1]! + h[2]! + h[2]!;
		const n = Number.parseInt(h, 16);
		if (!Number.isFinite(n)) return { r: 0, g: 0, b: 0, a: 1 };
		return { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255, a: 1 };
	}

	type GpuHandles = PointsInputs & { on: SurfaceGpu; pipeline: RenderPipeline };

	/** The map's own inputs, and the device's dot pipeline reading them and the surface's view through a bind group. */
	function initGpu(on: SurfaceGpu, dots: RenderPipeline): GpuHandles {
		const inputs = pointsInputs(on);
		const group = on.root.createBindGroup(pointsLayout, {
			u: inputs.uniforms,
			view: on.view,
			cv: inputs.cover,
			bits: inputs.coverBits,
		});
		return { on, pipeline: dots.with(group), ...inputs };
	}

	/** Run `work`'s uploads, made outside a frame, as this canvas's own (`#lib/gpu/frame.ts`). */
	function upload(work: () => void): void {
		if (surface) surface.uploading(work);
	}

	// ── data → GPU buffers ────────────────────────────────────────────────────
	/** Interleave the raw f16 x/y bits into ONE Uint16Array(n*2), the GPU's
	 *  float16x2 positions (half a float32x2 buffer). */
	/** Write the positions of `ranges` alone into the buffer that holds every point's. */
	function uploadPositionRanges(ranges: readonly (readonly [number, number])[]): void {
		densityStale = true;
		if (!gpu || !posBuffer) return;
		const { root } = gpu.on;
		for (const [from, to] of ranges) {
			const interleaved = new Uint16Array((to - from) * 2);
			for (let i = from; i < to; i++) {
				interleaved[(i - from) * 2] = xBits[i]!;
				interleaved[(i - from) * 2 + 1] = yBits[i]!;
			}
			// Two float16 a point: four bytes.
			writeBytes(root, posBuffer, interleaved, from * 4);
		}
	}

	function uploadPositions(): void {
		densityStale = true;
		if (!gpu) return;
		const { root } = gpu.on;
		const n = Math.min(xBits.length, yBits.length);
		count = n;
		const interleaved = new Uint16Array(n * 2);
		for (let i = 0; i < n; i++) {
			interleaved[i * 2] = xBits[i]!;
			interleaved[i * 2 + 1] = yBits[i]!;
		}
		posBuffer = vertexBufferFor(positionLayout, posBuffer, n, (schema) =>
			root.createBuffer(schema).$usage('vertex'),
		);
		if (n > 0) writeBytes(root, posBuffer, interleaved);
	}

	/** Upload the per-point base RGB (the category hue). Always unorm8x4 on the
	 *  GPU (the shader reads .rgb; the alpha byte is unused). Accepts a packed
	 *  3-byte/point source and expands, or a 4-byte/point source uploaded as-is.
	 *  Rebuilt rarely (colorBy / theme change), so the expand cost is negligible. */
	function uploadBase(): void {
		densityStale = true;
		if (!gpu) return;
		const { root } = gpu.on;
		const n = count;
		let rgba4: Uint8Array;
		if (baseRgb.length >= n * 4) {
			rgba4 = baseRgb.subarray(0, n * 4);
		} else {
			rgba4 = new Uint8Array(n * 4);
			for (let i = 0; i < n; i++) {
				rgba4[i * 4] = baseRgb[i * 3] ?? 0;
				rgba4[i * 4 + 1] = baseRgb[i * 3 + 1] ?? 0;
				rgba4[i * 4 + 2] = baseRgb[i * 3 + 2] ?? 0;
			}
		}
		colorBuffer = vertexBufferFor(colourLayout, colorBuffer, n, (schema) =>
			root.createBuffer(schema).$usage('vertex'),
		);
		if (n > 0) writeBytes(root, colorBuffer, rgba4);
	}

	/** Upload the per-point state enum. The source is one byte per point; the
	 *  GPU attribute is uint8x4 (a vertex buffer's stride is a multiple of 4), so
	 *  each byte is expanded into `.x` with the rest zero. */
	function uploadState(): void {
		densityStale = true;
		if (!gpu) return;
		const { root } = gpu.on;
		const n = count;
		const padded = new Uint8Array(n * 4);
		for (let i = 0; i < n; i++) padded[i * 4] = pointState[i] ?? 0;
		stateBuffer = vertexBufferFor(stateLayout, stateBuffer, n, (schema) =>
			root.createBuffer(schema).$usage('vertex'),
		);
		if (n > 0) writeBytes(root, stateBuffer, padded);
	}

	/** Fit the camera so the whole point cloud is visible & centred. The data
	 *  extent is computed by AtlasMap from the SAME decoded f32 x/y the grid uses
	 *  (we only hold the raw f16 bits here), so the initial fit matches the
	 *  rendered f16 positions. */
	function fitCamera(): Camera {
		let { minX, minY, maxX, maxY } = fitBounds;
		if (!Number.isFinite(minX)) {
			minX = 0;
			minY = 0;
			maxX = 1;
			maxY = 1;
		}
		const spanX = maxX - minX || 1;
		const spanY = maxY - minY || 1;
		const w = Math.max(1, width);
		const h = Math.max(1, height);
		// The points fit the area the overlays leave free, centred in it: the camera's centre is the canvas's,
		// so the data's midpoint is placed off it by the free area's offset from the canvas centre.
		const freeW = Math.max(1, w - insets.left - insets.right);
		const freeH = Math.max(1, h - insets.top - insets.bottom);
		const to = 0.9 * Math.min((freeW * dpr) / spanX, (freeH * dpr) / spanY);
		const offsetX = insets.left + freeW / 2 - w / 2;
		const offsetY = insets.top + freeH / 2 - h / 2;
		return {
			x: (minX + maxX) / 2 - (offsetX * dpr) / to,
			y: (minY + maxY) / 2 - (offsetY * dpr) / to,
			scale: to,
		};
	}

	function setCamera(camera: Camera): void {
		center = [camera.x, camera.y];
		scale = camera.scale;
	}

	/** Take the camera to `to`: eased once the reader has seen the map, at once before. */
	function moveTo(to: Camera, eased: boolean): void {
		if (eased && gpuCanvas && drawnOnce)
			ease.go(gpuCanvas, { x: center[0], y: center[1], scale }, to, setCamera);
		else {
			ease.stop();
			setCamera(to);
		}
	}

	function fit(eased = false): void {
		const to = fitCamera();
		fitScale = to.scale;
		moved = false;
		centred = false;
		moveTo(to, eased);
	}

	/** Centre the camera on data `(x, y)`: the point at the canvas's middle, which lies inside the area the overlays leave
	 *  free (they sit at its edges), so the ring is where the eye lands first. The zoom is kept, floored at the fit's: at
	 *  the fit's zoom the whole cloud is in view and the ring marks the point among its neighbours, which a zoom-in would
	 *  push off screen; only a person's own zoom-out past the fit is undone, since the cloud is then a speck around the
	 *  point. The camera counts as moved, so no later fit on an overlay's resize or a growing extent takes the person off
	 *  the point. */
	function centreOn(x: number, y: number): void {
		moved = true;
		centred = true;
		moveTo({ x, y, scale: Math.max(scale, fitScale) }, true);
	}

	const ZOOM_STEP = 1.5;
	/** Zoom by `factor` about the canvas's middle: the controls' steps. */
	function zoomBy(factor: number): void {
		moved = true;
		centred = false;
		onMoved?.();
		moveTo(
			{ x: center[0], y: center[1], scale: Math.min(1e7, Math.max(1e-4, scale * factor)) },
			true,
		);
	}
	const zoom = {
		get scale() {
			return scale / fitScale;
		},
		zoomIn: () => zoomBy(ZOOM_STEP),
		zoomOut: () => zoomBy(1 / ZOOM_STEP),
		resetView: () => {
			onMoved?.();
			fit(true);
		},
	};

	// ── coalesced redraw (one animation frame, the surface's; never a synchronous loop) ───
	function requestDraw(): void {
		surface?.requestFrame();
	}

	function draw(): void {
		const s = surface;
		if (!gpu || !s) {
			// Nothing can be drawn: the ask this frame answered is not left to stretch a later frame's wait.
			meter?.withdraw();
			return;
		}
		const { pipeline, uniforms } = gpu;
		const runs = (spans ?? [[0, count] as const])
			.map(([from, to]) => [from, Math.min(to, count)] as const)
			.filter(([from, to]) => to > from);
		const held = runs.reduce((sum, [from, to]) => sum + to - from, 0);
		const zoomed = scale / fitScale;
		const drawnAs = pointLook(held, width * height, zoomed);
		meter?.begin();
		s.resize(width, height, dpr);

		// Byte alphas → 0..1 here. A slider tick changes only filterAlpha and is
		// picked up on the next draw — no vertex buffer re-upload.
		uniforms.write({
			center: d.vec2f(center[0], center[1]),
			scale,
			ratio: dpr,
			pointSize: (pointSize > 0 ? Math.max(1.5, pointSize) : drawnAs.size) * dpr,
			opacity: drawnAs.opacity,
			// Under a few joined points the rest is the ground they are read against, not points to pick from.
			filterAlpha: (filterAlpha / 255) * (near ? NEAR_DIMS : 1),
			noiseAlpha: noiseAlpha / 255,
			page: d.vec4f(...themeRgba('--background', background)),
			near: hovered
				? d.vec4f(hovered.rgb[0] / 255, hovered.rgb[1] / 255, hovered.rgb[2] / 255, 1)
				: d.vec4f(0, 0, 0, 0),
		});
		const shade = density ? densityOpacity(held, zoomed) * (hovered ? 0.5 : 1) : 0;
		if (shade > 0) makeDensity(gpu, runs, held);
		densityLayer?.fade(shade);
		const marked = writeMarks(gpu);
		const spokes = writeSpokes(gpu);
		const written = text ? writeNames(text) : [];

		// Every picture that landed, and every change to what is drawn, since the last frame: one rebuild.
		if (thumbsDirty) {
			thumbsDirty = false;
			rebuildThumbs();
		}

		let drawn = 0;
		let calls = 0;
		let shaded = false;
		s.render(clearRgb(background), (pass) => {
			shaded = densityLayer?.draw(pass, shade) ?? false;
			if (shaded) calls += 1;
			if (spokes > 0 && spokesPipeline && spokesBuffer) {
				spokesPipeline.with(spokesLayout, spokesBuffer).with(pass).draw(6, spokes);
				calls += 1;
			}
			if (count > 0 && posBuffer && colorBuffer && stateBuffer) {
				const points = pipeline
					.with(positionLayout, posBuffer)
					.with(colourLayout, colorBuffer)
					.with(stateLayout, stateBuffer)
					.with(pass);
				for (const [from, to] of runs) {
					points.draw(6, to - from, 0, from);
					drawn += to - from;
					calls += 1;
				}
			}
			thumbLayer?.draw(pass);
			if (marked > 0 && marksPipeline && marksBuffer) {
				marksPipeline.with(marksLayout, marksBuffer).with(pass).draw(6, marked);
				calls += 1;
			}
			text?.draw(pass);
			if (written.length > 0) calls += 1;
		});
		if (!drawnOnce) drawnOnce = true;
		if (meter) {
			const pictures = thumbLayer?.count ?? 0;
			meter.count('points', drawn);
			meter.count('pictures', pictures);
			meter.count('names', written.length);
			meter.count('names budget', MAP_NAMES);
			meter.count('text MiB', RASTER_BYTES / 2 ** 20);
			meter.count('density MiB', densityLayer ? DENSITY_BYTES / 2 ** 20 : 0);
			meter.count('picture tiles MiB', thumbLayer ? TILE_BYTES / 2 ** 20 : 0);
			meter.count('picture tiles held', lru?.size ?? 0);
			meter.calls(calls + (pictures > 0 ? 1 : 0));
		}
		// Test hook: expose how many instanced points and pictures the last frame drew, and with which camera, so an
		// e2e check can assert the WebGPU scatter actually rendered (pointsDrawn > 0), which pictures it drew, and wait
		// for a gesture to have reached the camera.
		if (typeof window !== 'undefined') {
			(window as unknown as { __atlasStats?: AtlasStats }).__atlasStats = {
				pointsDrawn: drawn,
				thumbsDrawn: thumbLayer?.count ?? 0,
				thumbsWanted: cells.length,
				thumbsFailed: failedShown,
				thumbPlacement: placementNow,
				thumbsOffCentre: offCentre,
				camera: { x: center[0], y: center[1], scale },
				names: written,
				density: shaded,
				pointSize: pointSize > 0 ? pointSize : drawnAs.size,
				marker: marker ? [onCanvasX(marker.x), onCanvasY(marker.y)] : null,
				hovered: hovered ? [onCanvasX(hovered.x), onCanvasY(hovered.y)] : null,
				near: (near?.marks ?? []).map((mark) => [onCanvasX(mark.x), onCanvasY(mark.y)]),
				spokes,
			};
		}
	}

	/** Make the density again if what it is of changed since. */
	function makeDensity(
		{ on, uniforms }: GpuHandles,
		runs: readonly (readonly [number, number])[],
		held: number,
	): void {
		if (!densityStale || !posBuffer || !colorBuffer || !stateBuffer) return;
		densityLayer ??= new DensityLayer(on, uniforms);
		densityLayer.make({
			positions: posBuffer,
			colours: colorBuffer,
			states: stateBuffer,
			spans: runs,
			count: held,
			box: fitBounds,
		});
		densityStale = false;
	}

	/** Write the marked points, the farthest neighbour first and the active one last, over the others; how many there
	 *  are. */
	function writeMarks({ on }: GpuHandles): number {
		const accent = themeRgba('--primary', '#6a7fd4');
		const marks = [
			...(near?.marks ?? [])
				.map((at) => ({ at, ring: accent, strength: at.strength, least: NEAR_RADIUS }))
				.reverse(),
			near?.of ? { at: near.of, ring: accent, strength: 1, least: MARK_RADIUS } : null,
			hovered
				? {
						at: hovered,
						ring: themeRgba('--foreground', '#dddddd'),
						strength: 1,
						least: MARK_RADIUS,
					}
				: null,
			marker ? { at: marker, ring: accent, strength: 1, least: MARK_RADIUS } : null,
		].filter((mark) => mark !== null);
		if (marks.length === 0) return 0;
		const packed = new Float32Array(marks.length * MARK_FLOATS);
		marks.forEach(({ at, ring, strength, least }, i) => {
			const [r, g, b] = at.rgb;
			packed.set(
				[at.x, at.y, strength, least, r / 255, g / 255, b / 255, 1, ...ring],
				i * MARK_FLOATS,
			);
		});
		marksBuffer = vertexBufferFor(marksLayout, marksBuffer, marks.length, (schema) =>
			on.root.createBuffer(schema).$usage('vertex'),
		);
		writeBytes(on.root, marksBuffer, packed);
		return marks.length;
	}

	/** Write the spokes from the item to its neighbours, the farthest first; how many there are. */
	function writeSpokes({ on }: GpuHandles): number {
		const from = near?.of;
		if (!near || !from || near.marks.length === 0) return 0;
		const [r, g, b] = themeRgba('--primary', '#6a7fd4');
		const packed = new Float32Array(near.marks.length * SPOKE_FLOATS);
		near.marks.toReversed().forEach((to, i) => {
			packed.set([from.x, from.y, to.x, to.y, r, g, b, 0.6 * to.strength], i * SPOKE_FLOATS);
		});
		spokesBuffer = vertexBufferFor(spokesLayout, spokesBuffer, near.marks.length, (schema) =>
			on.root.createBuffer(schema).$usage('vertex'),
		);
		writeBytes(on.root, spokesBuffer, packed);
		return near.marks.length;
	}

	/** Lay the names out for this camera and hand them to the text layer; what is written. The active point's name is
	 *  placed first, then the regions', the larger group's first; none lies under an overlay. */
	function writeNames(layer: TextLayer): string[] {
		const short = (name: string): string =>
			name.length <= MAP_NAME_CHARS ? name : `${name.slice(0, MAP_NAME_CHARS - 1).trimEnd()}…`;
		const ink = themeRgba('--foreground', '#dddddd');
		const quiet = themeRgba('--muted-foreground', '#999999');
		const halo = themeRgba('--background', background, 0.85);
		const placer = new LabelPlacer({ width, height });
		for (const o of overlays()) placer.hold(o);
		const list: Drawn[] = [];
		const written: string[] = [];
		if (marker && marker.name !== '') {
			const name = short(marker.name);
			const at = { x: onCanvasX(marker.x), y: onCanvasY(marker.y) };
			const [placed] = placer.place(
				[{ ...at, ...layer.measure(name, MAP_NAME_PX), gap: 12, pinned: true }],
				{ sides: ['above', 'below', 'right', 'left'], budget: 1 },
			);
			if (placed) {
				list.push({
					x: placed.left + placed.width / 2,
					y: placed.top + placed.height / 2,
					what: { text: name },
					px: MAP_NAME_PX,
					ink,
					halo,
				});
				written.push(name);
			}
		}
		const regions = names
			.map((name) => {
				const reach = (name.spread * scale) / dpr;
				return { name, reach, opacity: nameOpacity(reach * 4, Math.min(width, height)) };
			})
			.filter(({ opacity }) => opacity > 0)
			.sort((a, b) => b.name.count - a.name.count);
		// A number that only tells two clusters of one name apart stands after it, smaller and quieter.
		const asks = regions.map(({ name, reach }) => {
			const word = layer.measure(short(name.text), MAP_NAME_PX);
			const mark = name.number ? layer.measure(name.number, MAP_NUMBER_PX) : null;
			return {
				x: onCanvasX(name.x),
				y: onCanvasY(name.y),
				width: word.width + (mark ? mark.width - NUMBER_OVERLAP : 0),
				height: word.height,
				// A few points are named beside them: a name over their middle would cover them.
				gap: name.count < NAMED_OVER ? reach * 1.3 + 8 : 0,
				word,
				mark,
			};
		});
		const over = asks.filter((ask) => ask.gap === 0);
		const beside = asks.filter((ask) => ask.gap > 0);
		for (const [group, sides] of [
			[over, ['centre']],
			[beside, ['above', 'below']],
		] as const)
			for (const placed of placer.place(group, { sides, budget: MAP_NAMES - written.length })) {
				const ask = group[placed.ask]!;
				const { name, opacity } = regions[asks.indexOf(ask)]!;
				const alpha = opacity * (hovered !== null && !sameColour(name.rgb, hovered.rgb) ? 0.35 : 1);
				const y = placed.top + placed.height / 2;
				const faded = ([r, g, b, a]: readonly number[]) => [r!, g!, b!, a! * alpha] as const;
				if (ask.mark && name.number)
					list.push({
						x: placed.left + placed.width - ask.mark.width / 2,
						// On the word's own baseline.
						y: y + 1,
						what: { text: name.number },
						px: MAP_NUMBER_PX,
						ink: faded(quiet),
						halo: faded(halo),
					});
				list.push({
					x: placed.left + ask.word.width / 2,
					y,
					what: { text: short(name.text) },
					px: MAP_NAME_PX,
					ink: faded(ink),
					halo: faded(halo),
				});
				written.push(name.number ? `${name.text} ${name.number}` : name.text);
			}
		layer.set(list, dpr);
		return written;
	}

	const sameColour = (a: readonly number[], b: readonly number[]): boolean =>
		a.every((v, i) => v === b[i]);

	// ── coord helpers ─────────────────────────────────────────────────────────
	/** CSS-px (relative to canvas) → data coords. */
	function screenToData(cssX: number, cssY: number): [number, number] {
		const resW = width * dpr;
		const resH = height * dpr;
		const dx = (cssX * dpr - resW * 0.5) / scale + center[0];
		const dy = (cssY * dpr - resH * 0.5) / scale + center[1];
		return [dx, dy];
	}

	/** Data x and y → CSS px from the canvas's top left. */
	const onCanvasX = (x: number): number => ((x - center[0]) * scale) / dpr + width / 2;
	const onCanvasY = (y: number): number => ((y - center[1]) * scale) / dpr + height / 2;

	// ── pictures (#45): laid out at rest, fetched by the loader, drawn by the thumbnail layer ─────────
	type AtlasStats = {
		pointsDrawn: number;
		thumbsDrawn: number;
		thumbsWanted: number;
		thumbsFailed: number;
		/** Where the pictures drawn are placed, and how many of them away from their cell's centre. */
		thumbPlacement: ThumbPlacement;
		thumbsOffCentre: number;
		camera: Camera;
		/** The names drawn, whether the density was, and how large a point is, CSS px. */
		names: string[];
		density: boolean;
		pointSize: number;
		/** Where the active and the hovered point's rings are drawn, CSS px from the canvas's top left. */
		marker: [number, number] | null;
		hovered: [number, number] | null;
		/** Where the listed neighbours' rings are, nearest first, and how many spokes join them to their item. */
		near: [number, number][];
		spokes: number;
	};
	/** A quad drawn, with where it is drawn and the centre of the cell whose points it stands for (both data units). */
	type DrawnPicture = DrawnThumb & {
		rep: number;
		drawX: number;
		drawY: number;
		cellX: number;
		/** The centres of every cell whose points the picture stands for, its own first. */
		cells: { x: number; y: number }[];
		cellY: number;
	};
	/** The performance readout's chip and the zoom controls: pictures and names keep clear of them as of the map's other
	 *  overlays. */
	let perfEl = $state<HTMLDivElement | null>(null);
	let zoomEl = $state<HTMLDivElement | null>(null);
	let thumbLayer: ThumbLayer | null = null;
	let loader: ThumbLoader | null = null;
	let lru: TileLru | null = null;
	/** The pictures in a tile, by key: which tile and the share of it they fill. */
	const tileOf = new Map<string, { tile: number; uvW: number; uvH: number }>();
	/** The cells laid out at the last rest, in draw order, and the key of each one's picture (null: its point names
	 *  none). */
	let cells: PlacedCell[] = [];
	let cellKeys: (string | null)[] = [];
	/** The side of those cells, in data units, and the placement they were laid out with. */
	let cellSideNow = 1;
	let placementNow: ThumbPlacement = 'grid';
	/** What is drawn, in draw order, with the cell and point each quad stands for, for hover, pick and the cover. */
	let drawnThumbs: DrawnPicture[] = [];
	/** How many drawn pictures lie away from their cell's centre, for the test hook. */
	let offCentre = 0;
	/** How many laid-out cells have a picture that failed, for the test hook. */
	let failedShown = 0;
	/** Told of each rest that laid the cells out, in a build for the browser suite or for development only
	 *  (`#lib/gpu/core/test-hooks.ts`, `__workbenchRests`): a test waits for the next rest after a gesture before it
	 *  reads what the rest decided, rather than for the rest's delay. */
	let rested: (() => void) | undefined;
	if (import.meta.env.DEV || import.meta.env.MODE === 'e2e') {
		void import('#lib/gpu/core/test-hooks.ts').then((hooks) => {
			rested = hooks.rested;
		});
	}
	/** The cell grid of the last layout, for the cover the dot pass reads; null when nothing is laid out. */
	let coverGrid: CellGrid | null = null;
	/** The cover as last written for the dot pass (its grid, side and bits); null while it reads none. */
	let coverRead: { grid: CellGrid; side: number; words: Uint32Array } | null = null;
	/** Whether what is drawn changed since the last frame, rebuilt once in the next one. */
	let thumbsDirty = false;
	let restTimer: ReturnType<typeof setTimeout> | null = null;
	/** Pictures decoded while the camera moved, placed when it rests. */
	const arrived: { key: string; bitmap: ImageBitmap }[] = [];

	/** The data rectangle the canvas shows. */
	function viewRect(): Rect {
		const [x0, y0] = screenToData(0, 0);
		const [x1, y1] = screenToData(width, height);
		return { minX: x0, minY: y0, maxX: x1, maxY: y1 };
	}

	function startThumbs(input: ThumbsInput): void {
		const handles = gpu;
		if (!handles) return;
		upload(() => (thumbLayer = new ThumbLayer(handles.on, handles.uniforms, dpr)));
		lru = new TileLru(TILE_CAP);
		loader = new ThumbLoader({
			sign: input.sign,
			holds: (key) => tileOf.has(key),
			loaded: (key, bitmap) => {
				// While the camera moves, a picture waits for it to rest: a gesture's frames upload nothing.
				if (restTimer !== null) arrived.push({ key, bitmap });
				else upload(() => placeAndClose(key, bitmap));
			},
			failed: markThumbs,
		});
		scheduleRest(0);
	}

	/** Release every picture: the loader's requests, the tiles and the layer's GPU memory. */
	function stopThumbs(): void {
		if (restTimer !== null) clearTimeout(restTimer);
		restTimer = null;
		for (const { bitmap } of arrived.splice(0)) bitmap.close();
		loader?.stop();
		loader = null;
		thumbLayer?.destroy();
		thumbLayer = null;
		lru = null;
		tileOf.clear();
		cells = [];
		cellKeys = [];
		drawnThumbs = [];
		failedShown = 0;
		offCentre = 0;
		coverGrid = null;
		thumbsDirty = false;
		upload(() => writeCover([]));
		if (ready) requestDraw();
	}

	/** What is drawn changed: rebuilt once, in the next frame. */
	function markThumbs(): void {
		thumbsDirty = true;
		requestDraw();
	}

	function placeAndClose(key: string, bitmap: ImageBitmap): void {
		try {
			placePicture(key, bitmap);
		} finally {
			bitmap.close();
		}
	}

	function placePicture(key: string, bitmap: ImageBitmap): void {
		if (!thumbLayer || !lru) return;
		const pinned = new Set(cellKeys.filter((k): k is string => k !== null));
		const claimed = lru.claim(key, pinned);
		if (claimed === null) return;
		if (claimed.evicted !== null) tileOf.delete(claimed.evicted);
		const filled = thumbLayer.upload(claimed.tile, bitmap);
		tileOf.set(key, { tile: claimed.tile, ...filled });
		markThumbs();
	}

	/** The camera rested (or the states changed): lay the cells out again and ask for their pictures. */
	function rest(): void {
		restTimer = null;
		const input = thumbs;
		if (!input || !loader || !ready) return;
		upload(() => {
			for (const { key, bitmap } of arrived.splice(0)) placeAndClose(key, bitmap);
		});
		cellSideNow = cellSide(scale, dpr);
		const view = viewRect();
		// Below the zoom floor nothing is laid out, so the fitted view draws as it does with the switch off.
		const near = scale >= fitScale * ZOOM_FLOOR;
		coverGrid = near ? cellGrid(view, cellSideNow) : null;
		const laid = near
			? declutter(input.grid, input.xs, input.ys, pointState, view, cellSideNow, TILE_CAP)
			: [];
		placementNow = thumbPlacement;
		cells = placeCells(
			laid,
			input.xs,
			input.ys,
			pointState,
			placementNow,
			cellSideNow,
			clearOnScreen,
		);
		const wants = cells.map((cell) => input.want(cell.rep));
		cellKeys = wants.map((w) => w?.key ?? null);
		loader.want(wants.filter((w): w is ThumbWant => w !== null));
		rested?.();
		markThumbs();
	}

	/** Whether a picture centred at data `(dataX, dataY)`, `halfSide` data units each way, lies wholly on the canvas and
	 *  under no overlay, so neither it nor its count is cut. */
	function clearOnScreen(dataX: number, dataY: number, halfSide: number): boolean {
		const half = (halfSide * scale) / dpr;
		const x = ((dataX - center[0]) * scale) / dpr + width / 2;
		const y = ((dataY - center[1]) * scale) / dpr + height / 2;
		const box = { left: x - half, top: y - half, right: x + half, bottom: y + half };
		if (box.left < 0 || box.top < 0 || box.right > width || box.bottom > height) return false;
		return overlays().every(
			(o) =>
				box.right <= o.left ||
				box.left >= o.left + o.width ||
				box.bottom <= o.top ||
				box.top >= o.top + o.height,
		);
	}

	/** Every overlay over the canvas, in css px from its top left: the map's own, the performance readout's chip while it
	 *  is shown (`perf=1`) and the zoom controls. */
	function overlays(): Box[] {
		const origin = gpuCanvas?.getBoundingClientRect();
		if (!origin) return obstacles();
		const own = [perfEl, zoomEl].flatMap((el) => (el ? [...el.children] : []));
		return [
			...obstacles(),
			...own.flatMap((el) => {
				const box = el.getBoundingClientRect();
				if (box.width === 0) return [];
				const [left, top] = [box.left - origin.left, box.top - origin.top];
				return [{ left, top, width: box.width, height: box.height }];
			}),
		];
	}

	/** Write the cells whose picture is drawn into the cover the dot pass reads: their dots are left out. */
	function writeCover(drawn: readonly { x: number; y: number }[]): void {
		if (!gpu) return;
		const grid = coverGrid;
		const words = new Uint32Array(COVER_WORDS);
		const fits = grid !== null && grid.cols * grid.rows <= COVER_WORDS * 32 && drawn.length > 0;
		if (grid !== null && fits) {
			for (const t of drawn) {
				const lx = Math.floor(t.x / cellSideNow) - grid.c0x;
				const ly = Math.floor(t.y / cellSideNow) - grid.c0y;
				if (lx < 0 || ly < 0 || lx >= grid.cols || ly >= grid.rows) continue;
				const idx = ly * grid.cols + lx;
				words[idx >>> 5]! |= 1 << (idx & 31);
			}
		}
		gpu.cover.write({
			origin: d.vec2f(grid?.c0x ?? 0, grid?.c0y ?? 0),
			side: cellSideNow,
			cols: grid?.cols ?? 0,
			rows: grid?.rows ?? 0,
			on: fits ? 1 : 0,
		});
		gpu.on.device.queue.writeBuffer(gpu.on.root.unwrap(gpu.coverBits), 0, words);
		coverRead = grid !== null && fits ? { grid, side: cellSideNow, words } : null;
	}

	/** Whether data `(x, y)` lies in a cell whose dots the dot pass leaves out, read from the cover written at the last
	 *  rest as the shader reads it: one lookup, so a hover or a pick asks it of each point it considers. */
	function coveredAt(x: number, y: number): boolean {
		if (coverRead === null) return false;
		const { grid, side, words } = coverRead;
		const lx = Math.floor(x / side) - grid.c0x;
		const ly = Math.floor(y / side) - grid.c0y;
		if (lx < 0 || ly < 0 || lx >= grid.cols || ly >= grid.rows) return false;
		const idx = ly * grid.cols + lx;
		return ((words[idx >>> 5]! >>> (idx & 31)) & 1) === 1;
	}

	function scheduleRest(delay = REST_MS): void {
		if (restTimer !== null) clearTimeout(restTimer);
		restTimer = setTimeout(rest, delay);
	}

	/** The quads for the laid-out cells whose picture is in a tile, written to the layer. */
	function rebuildThumbs(): void {
		if (!thumbLayer || !lru) return;
		const next: DrawnPicture[] = [];
		let failed = 0;
		let away = 0;
		cells.forEach((cell, index) => {
			const key = cellKeys[index];
			if (!key) return;
			if (loader?.hasFailed(key)) failed += 1;
			const held = tileOf.get(key);
			if (!held || lru?.use(key) === undefined) return;
			const wide = held.uvW >= held.uvH;
			const half = cell.half;
			const stride = baseRgb.length >= count * 4 ? 4 : 3;
			const o = cell.rep * stride;
			if (cell.drawX !== cell.x || cell.drawY !== cell.y) away += 1;
			next.push({
				x: cell.drawX,
				y: cell.drawY,
				drawX: cell.drawX,
				drawY: cell.drawY,
				cellX: cell.x,
				cells: cell.cells,
				cellY: cell.y,
				halfX: wide ? half : (half * held.uvW) / held.uvH,
				halfY: wide ? (half * held.uvH) / held.uvW : half,
				tile: held.tile,
				uvW: held.uvW,
				uvH: held.uvH,
				state: pointState[cell.rep] ?? 0,
				count: cell.count,
				rgb: [baseRgb[o] ?? 0, baseRgb[o + 1] ?? 0, baseRgb[o + 2] ?? 0],
				rep: cell.rep,
			});
		});
		drawnThumbs = next;
		failedShown = failed;
		offCentre = away;
		thumbLayer.setInstances(next);
		hoverAgain();
		writeCover(next.flatMap((t) => t.cells));
	}

	/** The picture drawn over data `(x, y)`: its point and how many it stands for; null when none is. */
	function thumbAt(x: number, y: number): PictureHit | null {
		const hit = pictureAt(drawnThumbs, x, y);
		return hit === null ? null : { index: hit.rep, count: hit.count };
	}

	/** The camera moved: no picture is asked for until it rests, and those whose cell left the view are abandoned. */
	function cameraMoved(): void {
		if (!loader) return;
		const view = viewRect();
		const pad = cellSideNow;
		const inView = new Set<string>();
		cells.forEach((cell, index) => {
			const key = cellKeys[index];
			if (
				key &&
				cell.x + pad >= view.minX &&
				cell.x - pad <= view.maxX &&
				cell.y + pad >= view.minY &&
				cell.y - pad <= view.maxY
			) {
				inView.add(key);
			}
		});
		loader.hold((key) => inView.has(key));
		scheduleRest();
	}

	// ── lifecycle: a surface once the canvas mounts, set up again after a loss ──
	/** Drop everything made on the device: released on an unmount, merely forgotten on a loss (it went with it). */
	function dropGpu(release: boolean): void {
		const held = gpu;
		gpu = null;
		ready = false;
		stopThumbs();
		if (release) {
			posBuffer?.destroy();
			colorBuffer?.destroy();
			stateBuffer?.destroy();
			held?.uniforms.buffer.destroy();
			held?.cover.buffer.destroy();
			held?.coverBits.buffer.destroy();
			text?.destroy();
			densityLayer?.destroy();
			marksBuffer?.destroy();
			spokesBuffer?.destroy();
		}
		text = null;
		densityLayer = null;
		marksPipeline = null;
		marksBuffer = null;
		spokesPipeline = null;
		spokesBuffer = null;
		drawnOnce = false;
		posBuffer = null;
		colorBuffer = null;
		stateBuffer = null;
	}

	$effect(() => {
		const canvas = gpuCanvas;
		if (!canvas) return;
		const opening = Surface.open(canvas, {
			meter,
			draw,
			maxRatio: MAX_CANVAS_RATIO,
			ratioChanged,
			refused: (reason) => (gpuError = reason),
			// Set up at open and again on the device made after a loss, from what the props hold, once the dot pipeline
			// is compiled: off the frame (`pipelinesCompiled`), which the atlas started when it began to read
			// (`compileAhead`), so the first frame to draw points does not wait on the driver.
			ready: (on) => {
				gpuError = null;
				pipelinesCompiled(on, program).then(
					(dots) => {
						// Closed, lost or set up again on another device while it compiled.
						if (opening.gpu === on) setUp(on, dots);
					},
					(error: unknown) => {
						if (opening.gpu === on)
							gpuError = error instanceof Error ? error.message : String(error);
					},
				);
			},
			lost: () => dropGpu(false),
		});
		/** What `ready` does once the dot pipeline is there. */
		function setUp(on: SurfaceGpu, dots: RenderPipeline): void {
			gpu = initGpu(on, dots);
			text = new TextLayer(on, dpr, requestDraw);
			marksPipeline = pipelinesOf(on, marksProgram).with(
				on.root.createBindGroup(markLayout, { u: gpu.uniforms, view: on.view }),
			);
			spokesPipeline = pipelinesOf(on, spokesProgram).with(
				on.root.createBindGroup(markLayout, { u: gpu.uniforms, view: on.view }),
			);
			ready = true;
			upload(() => {
				uploadPositions();
				uploadBase();
				uploadState();
			});
			lastXBits = xBits;
			lastBaseRgb = baseRgb;
			lastState = pointState;
			if (!opened) {
				fit();
				lastFit = fitBounds;
			}
			opened = true;
			gpuGeneration += 1;
			requestDraw();
		}
		dpr = opening.ratio;
		surface = opening;
		return () => {
			ease.stop();
			dropGpu(true);
			opening.close();
			surface = null;
			opened = false;
		};
	});

	/** The arrival whose ranges were last written, so a later identity swap of the same arrays writes them all. */
	let lastArrival: number | null = null;
	// Re-upload when the position bits swap identity (a space's points, or a chunk of them arriving). Identity keys on
	// xBits (x and y always swap together).
	$effect(() => {
		void xBits;
		void yBits;
		if (!ready || xBits === lastXBits) return;
		const written = untrack(() => arrivals);
		if (written && written.seq !== lastArrival && posBuffer && xBits.length === count) {
			const ranges = written.ranges;
			upload(() => uploadPositionRanges(ranges));
		} else upload(uploadPositions);
		lastArrival = written?.seq ?? null;
		lastXBits = xBits;
		requestDraw();
	});

	// Refit when the extent swaps (another space or dataset): the manifest gives it before any point arrives, so the
	// camera stays where the reader put it while the points come in.
	let lastFit: FitBounds | null = null;
	$effect(() => {
		void fitBounds;
		if (!ready || fitBounds === lastFit) return;
		const grown = fitGrows && lastFit !== null;
		lastFit = fitBounds;
		densityStale = true;
		if (grown && untrack(() => moved)) return;
		untrack(() => fit());
		requestDraw();
	});

	// A focus request moves the camera once, on the device's first set-up or as soon as the request comes after it;
	// a pan or zoom after it is the person's and stays.
	let lastFocus: number | null = null;
	$effect(() => {
		void gpuGeneration;
		const at = focus;
		if (!ready || at === null || at.seq === lastFocus) return;
		lastFocus = at.seq;
		untrack(() => centreOn(at.x, at.y));
		requestDraw();
		onFocused?.(at.seq);
	});

	// The fit is made for the canvas's size and the area its overlays leave free, and either changes after it: the
	// canvas as its panel or window is resized or a pane opens beside it (a popout's window is first laid out before the
	// page's styles it copies apply), the overlays as they measure after the map mounts and as the toolbar wraps. The
	// camera goes to its new fit, unless the reader has moved it since: theirs stays, every point where it was, and only
	// a point just picked that the new edge would hide is brought to the middle. Every input is read here, before the
	// `ready` check (a plain flag, not state), so the effect follows each of them from its first run.
	let seen = { width: 0, height: 0 };
	$effect(() => {
		const size = { width, height };
		void insets.top;
		void insets.right;
		void insets.bottom;
		void insets.left;
		const was = seen;
		seen = size;
		if (!ready) return;
		untrack(() => {
			const now = { x: center[0], y: center[1], scale };
			const by = Math.max(Math.abs(size.width - was.width), Math.abs(size.height - was.height));
			const held = heldOnResize(now, was, size, dpr);
			let to = held;
			if (!moved) {
				to = fitCamera();
				fitScale = to.scale;
			} else if (centred) to = now;
			else if (marker) {
				const x = ((marker.x - held.x) * scale) / dpr + width / 2;
				const y = ((marker.y - held.y) * scale) / dpr + height / 2;
				if (x < 24 || y < 24 || x > width - 24 || y > height - 24)
					to = { x: marker.x, y: marker.y, scale };
			}
			const eased = by >= RESIZE_STEP && drawnOnce;
			if (eased) setCamera(held);
			moveTo(to, eased);
		});
		requestDraw();
	});

	// Re-upload the base hue only when it swaps identity (colorBy / theme change).
	$effect(() => {
		void baseRgb;
		if (!ready || baseRgb === lastBaseRgb) return;
		upload(uploadBase);
		lastBaseRgb = baseRgb;
		requestDraw();
	});

	// Re-upload the membership state only when it swaps identity (filter /
	// selection / hidden change) — n bytes, 8× smaller than the old RGBA buffer.
	$effect(() => {
		void pointState;
		if (!ready || pointState === lastState) return;
		upload(uploadState);
		lastState = pointState;
		requestDraw();
	});

	// A filterAlpha (or noiseAlpha) slider tick: draw() reads it into the uniform
	// every frame, so just request a redraw — ZERO 145k JS, ZERO buffer upload.
	$effect(() => {
		void filterAlpha;
		void noiseAlpha;
		if (ready) requestDraw();
	});

	// Redraw on any camera / size / point-size change.
	$effect(() => {
		void center;
		void scale;
		void width;
		void height;
		void pointSize;
		void background;
		void marker;
		void hovered;
		void near;
		void names;
		void density;
		void appearance.resolved;
		if (ready) requestDraw();
	});
	// Which points are drawn changed (a chunk arrived, or was let go).
	$effect(() => {
		void spans;
		densityStale = true;
		if (ready) requestDraw();
	});

	// The camera or the canvas changed: the pictures wait for it to rest.
	$effect(() => {
		void center;
		void scale;
		void width;
		void height;
		untrack(() => {
			hoverAgain();
			cameraMoved();
			if (ready && onView) {
				const view = viewRect();
				onView({
					minX: Math.min(view.minX, view.maxX),
					minY: Math.min(view.minY, view.maxY),
					maxX: Math.max(view.minX, view.maxX),
					maxY: Math.max(view.minY, view.maxY),
				});
			}
		});
	});

	// The switch: on, the pictures are set up on the scatter's device; off, or another dataset's points, every one
	// is released.
	$effect(() => {
		const input = thumbs;
		void gpuGeneration;
		if (!input) return;
		untrack(() => startThumbs(input));
		return stopThumbs;
	});

	// A filter, a selection or what is hidden changes which point each cell shows: laid out again at once; a
	// recolour only re-frames what is drawn.
	$effect(() => {
		void pointState;
		untrack(() => {
			if (loader) scheduleRest(0);
		});
	});
	$effect(() => {
		void baseRgb;
		untrack(markThumbs);
	});
	// Another placement draws the same cells' pictures elsewhere: laid out again at once, nothing asked for anew.
	$effect(() => {
		void thumbPlacement;
		untrack(() => {
			if (loader) scheduleRest(0);
		});
	});

	// ── pointer gestures ──────────────────────────────────────────────────────
	type Drag = {
		kind: 'pan' | 'lasso';
		startX: number; // css px
		startY: number;
		lastX: number;
		lastY: number;
		moved: boolean;
		lassoPts: [number, number][]; // css px vertices
	};
	let drag: Drag | null = null;
	const CLICK_SLOP = 4; // css px; below this a drag counts as a click

	// rAF-throttled hover (never write reactive state per raw pointer event)
	let hoverRaf: (() => void) | null = null;
	let pendingHover: [number, number] | null = null;
	/** Where the pointer rests over the canvas (css px), null while it is elsewhere. */
	let pointerCss: [number, number] | null = null;
	/**
	 * What lies under a resting pointer changed (the camera moved under it, or other pictures are drawn): the hover is
	 * asked again where the pointer is, so its card never names a point or a picture no longer there. During a drag the
	 * hover ends: a pan's card would follow nothing.
	 */
	function hoverAgain(): void {
		if (pointerCss === null) return;
		if (drag) {
			hoverRaf?.();
			hoverRaf = null;
			pendingHover = null;
			onHoverEnd();
			return;
		}
		pendingHover = screenToData(pointerCss[0], pointerCss[1]);
		hoverRaf ??= frameIn(gpuCanvas, flushHover);
	}
	function flushHover(): void {
		hoverRaf = null;
		if (pendingHover)
			onHover(
				pendingHover[0],
				pendingHover[1],
				thumbAt(pendingHover[0], pendingHover[1]),
				coveredAt,
			);
	}

	function localCss(e: PointerEvent | WheelEvent): [number, number] {
		const rect = gpuCanvas?.getBoundingClientRect();
		if (!rect) return [0, 0];
		return [e.clientX - rect.left, e.clientY - rect.top];
	}

	function onPointerDown(e: PointerEvent): void {
		ease.stop();
		const [cx, cy] = localCss(e);
		gpuCanvas?.setPointerCapture(e.pointerId);
		// Pan when: middle button, OR shift+left, OR pan-mode left.
		const wantPan = e.button === 1 || (e.button === 0 && (e.shiftKey || mode === 'pan'));
		drag = {
			kind: wantPan ? 'pan' : 'lasso',
			startX: cx,
			startY: cy,
			lastX: cx,
			lastY: cy,
			moved: false,
			lassoPts: wantPan ? [] : [[cx, cy]],
		};
	}

	function onPointerMove(e: PointerEvent): void {
		const [cx, cy] = localCss(e);
		pointerCss = [cx, cy];
		if (drag) {
			const dxCss = cx - drag.lastX;
			const dyCss = cy - drag.lastY;
			drag.lastX = cx;
			drag.lastY = cy;
			if (Math.abs(cx - drag.startX) > CLICK_SLOP || Math.abs(cy - drag.startY) > CLICK_SLOP) {
				drag.moved = true;
			}
			if (drag.kind === 'pan') {
				// center -= deltaDevicePx / scale
				center = [center[0] - (dxCss * dpr) / scale, center[1] - (dyCss * dpr) / scale];
				moved = true;
				centred = false;
				onMoved?.();
			} else {
				drag.lassoPts.push([cx, cy]);
				drawLassoOverlay();
			}
			return;
		}
		// plain hover (rAF-coalesced)
		const [dx, dy] = screenToData(cx, cy);
		pendingHover = [dx, dy];
		hoverRaf ??= frameIn(gpuCanvas, flushHover);
	}

	function onPointerUp(e: PointerEvent): void {
		const d = drag;
		drag = null;
		if (gpuCanvas?.hasPointerCapture(e.pointerId)) gpuCanvas.releasePointerCapture(e.pointerId);
		clearLassoOverlay();
		if (!d) return;
		const [cx, cy] = localCss(e);
		if (!d.moved) {
			// a click → pick at data coords
			const [dx, dy] = screenToData(cx, cy);
			onPick(dx, dy, thumbAt(dx, dy), coveredAt);
			return;
		}
		if (d.kind === 'lasso' && d.lassoPts.length >= 3) {
			const flat: number[] = [];
			for (const [px, py] of d.lassoPts) {
				const [dx, dy] = screenToData(px, py);
				flat.push(dx, dy);
			}
			// A picture inside the lasso brings every point it stands for, as its dots would be were they drawn.
			const poly: Pt[] = [];
			for (let i = 0; i + 1 < flat.length; i += 2) poly.push({ x: flat[i]!, y: flat[i + 1]! });
			const within = drawnThumbs.filter((t) => pointInPolygon(t.drawX, t.drawY, poly));
			onLasso(flat, { cells: within.flatMap((t) => t.cells), side: cellSideNow });
		}
	}

	function onPointerLeave(): void {
		pointerCss = null;
		if (hoverRaf !== null) {
			hoverRaf();
			hoverRaf = null;
		}
		pendingHover = null;
		onHoverEnd();
	}

	// OS-interrupted gesture (incoming call, browser takeover): abandon the drag
	// WITHOUT committing a pick or lasso — a cancel is not an up.
	function onPointerCancel(): void {
		drag = null;
		clearLassoOverlay();
	}

	function onWheel(e: WheelEvent): void {
		e.preventDefault();
		ease.stop();
		const [cx, cy] = localCss(e);
		// data point under the cursor before zoom
		const [dx, dy] = screenToData(cx, cy);
		const next = Math.max(1e-4, Math.min(1e7, scale * Math.exp(-e.deltaY * 0.001)));
		// adjust center so (dx,dy) stays under the cursor after the scale change
		const resW = width * dpr;
		const resH = height * dpr;
		const cxDev = cx * dpr - resW * 0.5;
		const cyDev = cy * dpr - resH * 0.5;
		scale = next;
		center = [dx - cxDev / next, dy - cyDev / next];
		moved = true;
		centred = false;
		onMoved?.();
	}

	// ── lasso overlay (2D canvas, kept off the GPU surface) ───────────────────
	function drawLassoOverlay(): void {
		const c = overlayCanvas;
		const d = drag;
		if (!c || !d || d.kind !== 'lasso') return;
		if (c.width !== Math.round(width * dpr)) c.width = Math.round(width * dpr);
		if (c.height !== Math.round(height * dpr)) c.height = Math.round(height * dpr);
		const ctx2d = c.getContext('2d');
		if (!ctx2d) return;
		ctx2d.clearRect(0, 0, c.width, c.height);
		if (d.lassoPts.length < 2) return;
		ctx2d.save();
		ctx2d.scale(dpr, dpr);
		ctx2d.lineWidth = 1.5;
		const css = (alpha: number): string => {
			const [r, g, b] = themeRgba('--primary', '#6a7fd4');
			return `rgb(${r * 255} ${g * 255} ${b * 255} / ${alpha})`;
		};
		ctx2d.strokeStyle = css(0.95);
		ctx2d.fillStyle = css(0.12);
		ctx2d.beginPath();
		const first = d.lassoPts[0]!;
		ctx2d.moveTo(first[0], first[1]);
		for (let i = 1; i < d.lassoPts.length; i++) ctx2d.lineTo(d.lassoPts[i]![0], d.lassoPts[i]![1]);
		ctx2d.closePath();
		ctx2d.fill();
		ctx2d.stroke();
		ctx2d.restore();
	}

	function clearLassoOverlay(): void {
		const c = overlayCanvas;
		if (!c) return;
		const ctx2d = c.getContext('2d');
		ctx2d?.clearRect(0, 0, c.width, c.height);
	}

	$effect(() => () => {
		hoverRaf?.();
	});

	const cursor = $derived(mode === 'pan' ? 'grab' : 'crosshair');
</script>

<!-- The canvas stays while there is no device, so Try again (or another canvas's) sets it up on the one that comes.
     Its position is inline as well as a utility class: laid out where the app's stylesheet does not apply (a popped-out
     window before its copied stylesheets load), a canvas in flow would size the box its own size is measured from, and
     grow with it each frame. -->
<canvas
	bind:this={gpuCanvas}
	data-testid="atlas-canvas"
	class="absolute inset-0 block touch-none"
	style:position="absolute"
	style:width="{width}px"
	style:height="{height}px"
	style:cursor
	data-ready={drawnOnce && !viewTransitions.running ? 'true' : 'false'}
	onpointerdown={onPointerDown}
	onpointermove={onPointerMove}
	onpointerup={onPointerUp}
	onpointerleave={onPointerLeave}
	onpointercancel={onPointerCancel}
	onwheel={onWheel}
></canvas>
<canvas
	bind:this={overlayCanvas}
	class="pointer-events-none absolute inset-0 block"
	style:position="absolute"
	style:width="{width}px"
	style:height="{height}px"
></canvas>
{#if meter}
	<!-- Bottom right over the zoom controls: the map's legend is top right. -->
	<div bind:this={perfEl} class="absolute right-2 bottom-14 z-20">
		<PerfReadout {meter} />
	</div>
{/if}
<div bind:this={zoomEl} class="contents">
	{#if !gpuError}<ZoomControls target={zoom} keys={false} />{/if}
</div>
{#if gpuError}
	<div
		class="bg-background absolute inset-0 z-30 grid place-items-center p-6 text-center text-sm"
		role="alert"
	>
		<div class="flex flex-col items-center gap-2">
			<p class="text-destructive">{gpuError} — the embedding map needs WebGPU.</p>
			<Button variant="secondary" size="sm" onclick={() => surface?.retry()}>Try again</Button>
		</div>
	</div>
{/if}
