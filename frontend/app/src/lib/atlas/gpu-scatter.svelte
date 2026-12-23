<script module lang="ts">
	import type { Spot } from '#lib/gpu/map-pointer.svelte.ts';

	/** What the pointer is on. */
	export interface Pointed {
		/** The data under it. */
		x: number;
		y: number;
		at: Spot;
		/** The picture there: the point it is of, which is hovered and picked as its dot is, and how many it stands for. */
		over: { index: number; count: number } | null;
		/** Whether a place of the data lies in a cell whose dots are left out under its picture: none is there to find. */
		covered: (x: number, y: number) => boolean;
	}
</script>

<script lang="ts">
	import { untrack } from 'svelte';
	import { vertexBufferWith, writeBytes, type VertexBuffer } from '#lib/gpu/core/buffers.ts';
	import { d, type RenderPipeline } from '#lib/gpu/core/shaders.ts';
	import { Surface, type SurfaceGpu } from '#lib/gpu/core/surface.ts';
	import { pipelinesCompiled, pipelinesOf } from '#lib/gpu/core/pipelines.ts';
	import type { Camera } from '#lib/gpu/camera-ease.ts';
	import { MapCamera, type Extent } from '#lib/gpu/map-camera.svelte.ts';
	import { MapPointer, type MapDrag } from '#lib/gpu/map-pointer.svelte.ts';
	import { boxesOver, type Box } from '#lib/gpu/over-canvas.ts';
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
	 *   • onHover(on)          — where the pointer rests, once a frame (`Pointed`)
	 *   • onHoverEnd()         — it left the canvas, or drags
	 *   • onPick(on)           — a click
	 *   • onLasso(around, pictured) — a lasso let go: its corners, and the cells of the pictures inside it
	 *
	 * The camera and the pointer are those of every flat map (`#lib/gpu/map-camera.svelte.ts`, `map-pointer.svelte.ts`).
	 * The lasso draws on a separate 2D overlay so the GPU surface is never disturbed mid-gesture.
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
	type Insets = { top: number; right: number; bottom: number; left: number };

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
		onView,
		arrivals = null,
		spans = null,
	}: {
		xBits: Uint16Array; // raw float16 bits, length count — GPU position X
		yBits: Uint16Array; // raw float16 bits, length count — GPU position Y
		fitBounds: Extent; // data extent (from decoded f32 in AtlasMap) for fit()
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
		onHover: (on: Pointed) => void;
		onHoverEnd: () => void;
		onPick: (on: Pointed) => void;
		/** The lasso's corners, data units, and the cells (by centre, `side` across) of the pictures inside it. */
		onLasso: (around: Pt[], pictured: { cells: Pt[]; side: number }) => void;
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

	/** Whether the camera is where a request centred it (`focus`), and the reader has not moved it since: a resize keeps
	 *  the point in the middle. */
	let centred = false;
	const camera = new MapCamera({
		canvas: () => gpuCanvas,
		size: () => ({ width, height }),
		seen: () => drawnOnce,
		clamp: (scale) => Math.min(1e7, Math.max(1e-4, scale)),
		fit: () => {
			onMoved?.();
			fit(true);
		},
		onmoved: () => {
			centred = false;
			onMoved?.();
		},
	});
	function ratioChanged(next: number): void {
		camera.rescale(next);
		text?.rescale(next);
		thumbLayer?.rescale(next);
		if (thumbs) scheduleRest(0);
		requestDraw();
	}

	/** The performance readout's meter, only while `perf=1` is on (`#lib/gpu/perf.ts`); null costs a check a frame. */
	const meter = perfMeter('atlas');
	$effect(() => () => meter?.dispose());

	let gpuCanvas = $state<HTMLCanvasElement | null>(null);
	let overlayCanvas = $state<HTMLCanvasElement | null>(null);
	let gpuError = $state<string | null>(null);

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
	// outgrows it (`vertexBufferWith`). The hot path (a filterAlpha slider tick) touches NO vertex buffer at all, it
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
	/** Write the positions of `ranges` alone into the buffer that holds every point's. */
	function uploadPositionRanges(ranges: readonly (readonly [number, number])[]): void {
		densityStale = true;
		if (!gpu || !posBuffer) return;
		for (const [from, to] of ranges) {
			const interleaved = new Uint16Array((to - from) * 2);
			for (let i = from; i < to; i++) {
				interleaved[(i - from) * 2] = xBits[i]!;
				interleaved[(i - from) * 2 + 1] = yBits[i]!;
			}
			// Two float16 a point: four bytes.
			writeBytes(gpu.on.root, posBuffer, interleaved, from * 4);
		}
	}

	/** Interleave the raw f16 x and y bits into one Uint16Array(n * 2), the GPU's float16x2 positions (half a float32x2
	 *  buffer). */
	function uploadPositions(): void {
		densityStale = true;
		if (!gpu) return;
		const n = Math.min(xBits.length, yBits.length);
		count = n;
		const interleaved = new Uint16Array(n * 2);
		for (let i = 0; i < n; i++) {
			interleaved[i * 2] = xBits[i]!;
			interleaved[i * 2 + 1] = yBits[i]!;
		}
		posBuffer = vertexBufferWith(gpu.on.root, positionLayout, posBuffer, n, interleaved);
	}

	/** Upload the per-point base RGB (the category hue). Always unorm8x4 on the
	 *  GPU (the shader reads .rgb; the alpha byte is unused). Accepts a packed
	 *  3-byte/point source and expands, or a 4-byte/point source uploaded as-is.
	 *  Rebuilt rarely (colorBy / theme change), so the expand cost is negligible. */
	function uploadBase(): void {
		densityStale = true;
		if (!gpu) return;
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
		colorBuffer = vertexBufferWith(gpu.on.root, colourLayout, colorBuffer, n, rgba4);
	}

	/** Upload the per-point state enum. The source is one byte per point; the
	 *  GPU attribute is uint8x4 (a vertex buffer's stride is a multiple of 4), so
	 *  each byte is expanded into `.x` with the rest zero. */
	function uploadState(): void {
		densityStale = true;
		if (!gpu) return;
		const n = count;
		const padded = new Uint8Array(n * 4);
		for (let i = 0; i < n; i++) padded[i * 4] = pointState[i] ?? 0;
		stateBuffer = vertexBufferWith(gpu.on.root, stateLayout, stateBuffer, n, padded);
	}

	const NOWHERE: Extent = { minX: 0, minY: 0, maxX: 1, maxY: 1 };
	/** The camera that shows every point in the middle of what the overlays leave free. The extent is AtlasMap's, from the
	 *  decoded f32 x and y its grid uses (only the raw f16 bits are held here), so the fit is of the positions drawn. */
	const fitCamera = (): Camera =>
		camera.around(Number.isFinite(fitBounds.minX) ? fitBounds : NOWHERE, insets, { share: 0.9 });

	function fit(eased = false): void {
		const to = fitCamera();
		camera.fitScale = to.scale;
		camera.moved = false;
		centred = false;
		if (eased) camera.ease(to);
		else camera.jump(to);
	}

	/** Centre the camera on data `(x, y)`: the point at the canvas's middle, which lies inside the area the overlays leave
	 *  free (they sit at its edges), so the ring is where the eye lands first. The zoom is kept, floored at the fit's: at
	 *  the fit's zoom the whole cloud is in view and the ring marks the point among its neighbours, which a zoom-in would
	 *  push off screen; only a person's own zoom-out past the fit is undone, since the cloud is then a speck around the
	 *  point. The camera counts as moved, so no later fit on an overlay's resize or a growing extent takes the person off
	 *  the point. */
	function centreOn(x: number, y: number): void {
		camera.moved = true;
		centred = true;
		camera.ease({ x, y, scale: Math.max(camera.scale, camera.fitScale) });
	}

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
		const zoomed = camera.zoom.scale;
		const drawnAs = pointLook(held, width * height, zoomed);
		meter?.begin();
		s.resize(width, height, camera.ratio);

		const page = themeRgba('--background', '#000000');
		// Byte alphas → 0..1 here. A slider tick changes only filterAlpha and is
		// picked up on the next draw — no vertex buffer re-upload.
		uniforms.write({
			center: d.vec2f(...camera.center),
			scale: camera.scale,
			ratio: camera.ratio,
			pointSize: (pointSize > 0 ? Math.max(1.5, pointSize) : drawnAs.size) * camera.ratio,
			opacity: drawnAs.opacity,
			// Under a few joined points the rest is the ground they are read against, not points to pick from.
			filterAlpha: (filterAlpha / 255) * (near ? NEAR_DIMS : 1),
			noiseAlpha: noiseAlpha / 255,
			page: d.vec4f(...page),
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
		s.render(page, (pass) => {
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
				camera: camera.now,
				names: written,
				density: shaded,
				pointSize: pointSize > 0 ? pointSize : drawnAs.size,
				marker: marker ? [camera.left(marker.x), camera.top(marker.y)] : null,
				hovered: hovered ? [camera.left(hovered.x), camera.top(hovered.y)] : null,
				near: (near?.marks ?? []).map((mark) => [camera.left(mark.x), camera.top(mark.y)]),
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
		marksBuffer = vertexBufferWith(on.root, marksLayout, marksBuffer, marks.length, packed);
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
		spokesBuffer = vertexBufferWith(on.root, spokesLayout, spokesBuffer, near.marks.length, packed);
		return near.marks.length;
	}

	/** Lay the names out for this camera and hand them to the text layer; what is written. The active point's name is
	 *  placed first, then the regions', the larger group's first; none lies under an overlay. */
	function writeNames(layer: TextLayer): string[] {
		const short = (name: string): string =>
			name.length <= MAP_NAME_CHARS ? name : `${name.slice(0, MAP_NAME_CHARS - 1).trimEnd()}…`;
		const ink = themeRgba('--foreground', '#dddddd');
		const quiet = themeRgba('--muted-foreground', '#999999');
		const halo = themeRgba('--background', '#000000', 0.85);
		const placer = new LabelPlacer({ width, height });
		for (const box of boxesOver(gpuCanvas)) placer.hold(box);
		const list: Drawn[] = [];
		const written: string[] = [];
		if (marker && marker.name !== '') {
			const name = short(marker.name);
			const at = { x: camera.left(marker.x), y: camera.top(marker.y) };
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
				const reach = (name.spread * camera.scale) / camera.ratio;
				return { name, reach, opacity: nameOpacity(reach * 4, Math.min(width, height)) };
			})
			.filter(({ opacity }) => opacity > 0)
			.sort((a, b) => b.name.count - a.name.count);
		// A number that only tells two clusters of one name apart stands after it, smaller and quieter.
		const asks = regions.map(({ name, reach }) => {
			const word = layer.measure(short(name.text), MAP_NAME_PX);
			const mark = name.number ? layer.measure(name.number, MAP_NUMBER_PX) : null;
			return {
				x: camera.left(name.x),
				y: camera.top(name.y),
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
		layer.set(list, camera.ratio);
		return written;
	}

	const sameColour = (a: readonly number[], b: readonly number[]): boolean =>
		a.every((v, i) => v === b[i]);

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
		const [x0, y0] = camera.dataAt(0, 0);
		const [x1, y1] = camera.dataAt(width, height);
		return { minX: x0, minY: y0, maxX: x1, maxY: y1 };
	}

	function startThumbs(input: ThumbsInput): void {
		const handles = gpu;
		if (!handles) return;
		upload(() => (thumbLayer = new ThumbLayer(handles.on, handles.uniforms, camera.ratio)));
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
		cellSideNow = cellSide(camera.scale, camera.ratio);
		const view = viewRect();
		// Below the zoom floor nothing is laid out, so the fitted view draws as it does with the switch off.
		const near = camera.zoom.scale >= ZOOM_FLOOR;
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
			clearOf(boxesOver(gpuCanvas)),
		);
		const wants = cells.map((cell) => input.want(cell.rep));
		cellKeys = wants.map((w) => w?.key ?? null);
		loader.want(wants.filter((w): w is ThumbWant => w !== null));
		rested?.();
		markThumbs();
	}

	/** Whether a picture centred at data `(dataX, dataY)`, `halfSide` data units each way, lies wholly on the canvas and
	 *  clear of what stands `over` it, so neither it nor its count is cut. */
	const clearOf =
		(over: readonly Box[]) =>
		(dataX: number, dataY: number, halfSide: number): boolean => {
			const half = (halfSide * camera.scale) / camera.ratio;
			const [x, y] = [camera.left(dataX), camera.top(dataY)];
			if (x < half || y < half || x + half > width || y + half > height) return false;
			return over.every(
				(o) =>
					x + half <= o.left ||
					x - half >= o.left + o.width ||
					y + half <= o.top ||
					y - half >= o.top + o.height,
			);
		};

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
		pointer.again();
		writeCover(next.flatMap((t) => t.cells));
	}

	/** The picture drawn over data `(x, y)`: its point and how many it stands for; null when none is. */
	function thumbAt(x: number, y: number): Pointed['over'] {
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
			text = new TextLayer(on, camera.ratio, requestDraw);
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
		camera.ratio = opening.ratio;
		surface = opening;
		return () => {
			camera.stop();
			pointer.stop();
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
	let lastFit: Extent | null = null;
	$effect(() => {
		void fitBounds;
		if (!ready || fitBounds === lastFit) return;
		const grown = fitGrows && lastFit !== null;
		lastFit = fitBounds;
		densityStale = true;
		if (grown && camera.moved) return;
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
			if (camera.moved && !centred) return camera.hold(was, marker);
			const to = centred ? camera.heading : fitCamera();
			if (!centred) camera.fitScale = to.scale;
			camera.follow(to, was);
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
		void camera.now;
		void width;
		void height;
		void pointSize;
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
		void camera.now;
		void width;
		void height;
		untrack(() => {
			// What a camera on its way passes under the pointer is not what the reader points at.
			if (!camera.easing) pointer.again();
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
	const panning: MapDrag = { move: (_, by) => camera.pan(by.x, by.y) };
	const pointer = new MapPointer({
		canvas: () => gpuCanvas,
		hover: (at) => (at === null ? onHoverEnd() : onHover(pointedAt(at))),
		press: (at, e) => {
			camera.stop();
			if (e.button === 1 || (e.button === 0 && (e.shiftKey || mode === 'pan'))) return panning;
			return e.button === 0 ? lasso(at) : null;
		},
		click: (at) => onPick(pointedAt(at)),
	});
	function pointedAt(at: Spot): Pointed {
		const [x, y] = camera.dataAt(at.x, at.y);
		return { x, y, at, over: thumbAt(x, y), covered: coveredAt };
	}

	/** A lasso drawn from `from`: what lies inside it is picked once it is let go. */
	function lasso(from: Spot): MapDrag {
		const line = [from];
		return {
			move: (to) => {
				line.push(to);
				drawLasso(line);
			},
			drop: () => {
				clearLasso();
				if (line.length < 3) return;
				const around: Pt[] = line.map((at) => {
					const [x, y] = camera.dataAt(at.x, at.y);
					return { x, y };
				});
				// A picture inside the lasso brings every point it stands for, as its dots would be were they drawn.
				const within = drawnThumbs.filter((t) => pointInPolygon(t.drawX, t.drawY, around));
				onLasso(around, { cells: within.flatMap((t) => t.cells), side: cellSideNow });
			},
			cancel: clearLasso,
		};
	}

	function onWheel(e: WheelEvent): void {
		e.preventDefault();
		camera.wheel(e.deltaY, pointer.spot(e));
	}

	/** Draw the lasso on a 2D canvas of its own, so the map under it is not drawn again for it. */
	function drawLasso(line: readonly Spot[]): void {
		const c = overlayCanvas;
		const ctx2d = c?.getContext('2d');
		if (!c || !ctx2d) return;
		const { ratio } = camera;
		if (c.width !== Math.round(width * ratio)) c.width = Math.round(width * ratio);
		if (c.height !== Math.round(height * ratio)) c.height = Math.round(height * ratio);
		ctx2d.clearRect(0, 0, c.width, c.height);
		ctx2d.save();
		ctx2d.scale(ratio, ratio);
		ctx2d.lineWidth = 1.5;
		const css = (alpha: number): string => {
			const [r, g, b] = themeRgba('--primary', '#6a7fd4');
			return `rgb(${r * 255} ${g * 255} ${b * 255} / ${alpha})`;
		};
		ctx2d.strokeStyle = css(0.95);
		ctx2d.fillStyle = css(0.12);
		ctx2d.beginPath();
		for (const { x, y } of line) ctx2d.lineTo(x, y);
		ctx2d.closePath();
		ctx2d.fill();
		ctx2d.stroke();
		ctx2d.restore();
	}

	function clearLasso(): void {
		const c = overlayCanvas;
		c?.getContext('2d')?.clearRect(0, 0, c.width, c.height);
	}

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
	onpointerdown={pointer.down}
	onpointermove={pointer.move}
	onpointerup={pointer.up}
	onpointerleave={pointer.leave}
	onpointercancel={pointer.cancel}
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
	<PerfReadout {meter} class="absolute right-2 bottom-14 z-20" />
{/if}
{#if !gpuError}<ZoomControls target={camera.zoom} keys={false} />{/if}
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
