<script module lang="ts">
	import type { Spot } from '@workbench/gpu/map-pointer';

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
		/** How far off a point is still under the pointer, in data units: a dot's own radius, and a little for the hand. */
		reach: number;
		/** How far off the nearest point may be to be meant all the same, in data units. */
		near: number;
	}
</script>

<script lang="ts">
	import { untrack } from 'svelte';
	import { on } from 'svelte/events';
	import { ownWindow } from '@ui-kit/core/element-size';
	import PointerCard from '@workbench/gpu/PointerCard.svelte';
	import {
		storageBufferWith,
		vertexBufferWith,
		writeBytes,
		type VertexBuffer,
	} from '@workbench/gpu/buffers';
	import { d, type RenderPipeline } from '@workbench/gpu/shaders';
	import { Surface, type SurfaceGpu } from '@workbench/gpu/surface';
	import { pipelinesCompiled, pipelinesOf } from '@workbench/gpu/pipelines';
	import type { Camera } from '@workbench/gpu/camera-ease';
	import { MapCamera, type Extent } from '@workbench/gpu/map-camera';
	import { MapPointer, type MapDrag } from '@workbench/gpu/map-pointer';
	import { boxesOver, type Box } from '@workbench/gpu/over-canvas';
	import { LabelPlacer, type PlacedLabel } from '@workbench/gpu/text/placement';
	import { RASTER_BYTES } from '@workbench/gpu/text/text-atlas';
	import { TextLayer, type Drawn } from '@workbench/gpu/text/text-layer';
	import { themeRgba } from '@workbench/gpu/theme-colours';
	import DeviceRefused from '@workbench/gpu/DeviceRefused.svelte';
	import { DeviceRefusal } from '@workbench/gpu/device-refusal';
	import ZoomControls from '@workbench/gpu/ZoomControls.svelte';
	import { litLook, pointLook } from './atlas-look.ts';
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
	import { levelAt, nameOpacity, saidOf, type MapName } from './atlas-names.ts';
	import { appearance } from '@ui-kit/core/appearance';
	import { rested } from '@workbench/gpu/rests';
	import { perfMeter } from '@workbench/gpu/perf';
	import PerfReadout from '@workbench/gpu/PerfReadout.svelte';
	import { pointInPolygon, type Pt } from './atlas-geometry.ts';
	import { ThumbLayer, type DrawnThumb } from './atlas-thumb-layer.ts';
	import { tellDrawn } from './drawn.ts';
	import { ThumbLoader, type ThumbsInput, type Picture } from './atlas-thumb-loader.ts';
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
		COLOUR,
		COVER_WORDS,
		orderLayout,
		pointsInputs,
		pointsLayout,
		POSITION,
		program,
		type ColourBuffer,
		type PointsInputs,
		type PositionBuffer,
	} from './atlas-points.pipeline.ts';
	import { drawOrder, litIn } from './atlas-order.ts';
	/**
	 * gpu-scatter — a self-contained WebGPU point-scatter renderer for the atlas.
	 *
	 * Modern WebGPU only, a surface on the app's one device (`@workbench/gpu`), through
	 * TypeGPU (its schemas lay out the uniforms and the vertex buffers; the pipeline is
	 * `atlas-points.pipeline.ts`): the point renderer uses instanced quads (WebGPU has no
	 * point-size primitive) shaded into round, premultiplied-alpha sprites. The
	 * component owns ONLY pixels + camera + pointer gestures; all data/colour/
	 * selection logic stays in AtlasMap, which feeds us split GPU data and
	 * receives DATA-space callbacks.
	 *
	 * DATA SPLIT (for cheap slider dimming — see #2): instead of one premultiplied
	 * RGBA buffer rebuilt on every filterAlpha tick, AtlasMap feeds:
	 *   • x/y         — each point's position, in the data's own units;
	 *   • baseRgb     — per-point category hue (rebuilt only on colorBy/theme);
	 *   • state       — 1 byte/point membership enum (rebuilt only on filter/
	 *                   selection/hidden, `atlas-order.ts`), which says the order they are drawn in;
	 *   • filterAlpha — a uniform the shader applies to the dimmed.
	 * A slider drag writes the uniforms only, never a vertex buffer.
	 *
	 * Drawn in one pass, in this order: the spokes to an item's listed neighbours, the points, sized and faded by how many
	 * share the view (`atlas-look.ts`), their pictures, the hovered and the active point ringed, and the names of the
	 * regions (at most MAP_NAMES, the larger group's where two would meet, `atlas-names.ts`). A hovered point's own group
	 * stays lit and the others dim.
	 *
	 *   • onHover(on)          — where the pointer rests, once a frame (`Pointed`)
	 *   • onHoverEnd()         — it left the canvas, or drags
	 *   • onPick(on)           — a click
	 *   • onLasso(around, pictured) — a lasso let go: its corners, and the cells of the pictures inside it
	 *
	 * The camera and the pointer are those of every flat map (`@workbench/gpu/map-camera`, `map-pointer.svelte.ts`).
	 * The lasso draws on a separate 2D overlay so the GPU surface is never disturbed mid-gesture.
	 *
	 * `data-ready` on the canvas is true once the map has drawn.
	 *
	 * A lost device is restored by the app (`@workbench/gpu/host`): the pipelines, the buffers and the pictures are made
	 * again on the new one from the props this holds, with the camera where the reader left it.
	 */

	/** How much of their opacity the dimmed points keep while an item's neighbours are lit. */
	const NEAR_DIMS = 0.35;
	/** The least radius a marked point is drawn at, and a listed neighbour, CSS px: neighbours crowd where they are near. */
	const MARK_RADIUS = 4;
	const NEAR_RADIUS = 2.5;
	/** The least a point is under the pointer from, CSS px. */
	const REACH = 5;
	/** How far off, CSS px, the nearest point is still meant by a pointer on none. */
	const NEAR = 32;

	type Mode = 'pan' | 'lasso';
	type Insets = { top: number; right: number; bottom: number; left: number };

	let {
		x: xs,
		y: ys,
		home,
		whole,
		label,
		baseRgb,
		// aliased: a bare `state` binding shadows the `$state` rune (svelte error).
		state: pointState,
		filterAlpha,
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
		focus = null,
		onFocused,
		onMoved,
		insets = { top: 0, right: 0, bottom: 0, left: 0 },
		thumbs = null,
		thumbPlacement = 'grid',
		onView,
		onFit,
		arrivals = null,
		spans = null,
	}: {
		x: Float32Array; // length count
		y: Float32Array; // length count
		/** What a fit shows, and which points it is of: another box of the same points (more of them arrived) is eased to
		 *  while the reader has not moved the camera, never after. */
		home: { of: string; box: Extent };
		/** The box every point known lies in. */
		whole: Extent;
		/** The map in words. */
		label: string;
		baseRgb: Uint8Array; // length 4*count, each point's hue; the fourth byte is unused
		state: Uint8Array; // length count, membership enum (0 NORMAL / 1 NOISE / 2 DIMMED / 3 HIDDEN)
		filterAlpha: number; // 0..120 byte-scale opacity of DIMMED points (slider)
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
		hovered?: (Mark & { grouped: boolean }) | null;
		/** The listed neighbours of a point: each ringed in the accent and joined to it by a spoke, the nearer the
		 *  stronger. */
		near?: NearMarks | null;
		/** The regions' names, a level each of how fine they are, the broadest first; those of a level in any order. */
		names?: readonly (readonly MapName[])[];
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
		/** What the canvas shows at its fit, told as that changes: more than the box it is fitted to. */
		onFit?: (box: Extent) => void;
		/** The ranges of points whose positions alone changed since the last `x` (a chunk of them arriving into
		 *  arrays of the same length), numbered so each is written once: only those are written to the GPU. */
		arrivals?: { seq: number; ranges: readonly (readonly [number, number])[] } | null;
		/** The runs of points to draw, each `[from, to)`, in order; null draws every point. A point whose chunk has not
		 *  arrived is in none, so it costs the GPU no vertex: on a software adapter a frame's cost is its instances. */
		spans?: readonly (readonly [number, number])[] | null;
	} = $props();

	/** Whether the camera is where a request centred it (`focus`), and the reader has not moved it since: a resize keeps
	 *  the point in the middle. */
	let centred = false;
	/** How far into the fit the camera goes: past it a step between two positions is seen, which are 32-bit floats. */
	const CLOSEST = 1e4;
	/** How much of the view every point takes, those the fit leaves out too, where the camera is farthest off. */
	const WIDEST_SHARE = 0.5;
	const widest = (): number =>
		Math.min(camera.fitScale, camera.around(whole, insets, { share: WIDEST_SHARE }).scale);
	const camera: MapCamera = new MapCamera({
		canvas: () => gpuCanvas,
		size: () => ({ width, height }),
		seen: () => drawnOnce,
		clamp: (scale) => Math.max(widest(), Math.min(camera.fitScale * CLOSEST, scale)),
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

	/** The performance readout's meter, only while `perf=1` is on (`@workbench/gpu/perf`); null costs a check a frame. */
	const meter = perfMeter('atlas');
	$effect(() => () => meter?.dispose());

	let gpuCanvas = $state<HTMLCanvasElement | null>(null);
	let overlayCanvas = $state<HTMLCanvasElement | null>(null);
	const refusal = new DeviceRefusal();

	/** The most names drawn on the regions, their size, CSS px, and how long one is drawn, in characters. */
	const MAP_NAMES = 24;
	const MAP_NAME_PX = 13;
	const MAP_NUMBER_PX = 10;
	/** A cluster called by nothing but its number says little: it is written smaller, and in the muted colour. */
	const UNNAMED_PX = 11;
	/** The space between a name moved off its place and the line it left, CSS px. */
	const LINES_APART = 4;
	/** How much of the room around a name and its number is shared, CSS px, so they stand a space apart. */
	const NUMBER_OVERLAP = 3;
	const MAP_NAME_CHARS = 36;
	/** What it is cut to where there is no room for that. */
	const SHORT_NAME_CHARS = 20;
	/** A group of fewer points than this is named beside its points, not over them. */
	const NAMED_OVER = 60;

	// ── GPU handles (plain refs; not reactive) ────────────────────────────────
	let surface: Surface | null = null;
	let gpu: GpuHandles | null = null;
	/** Whether the camera was fitted on a first device: one set up after a loss keeps the reader's. */
	let opened = false;
	// Each vertex buffer is reused across recolours/repositions (a write only) and replaced ONLY when the data
	// outgrows it (`vertexBufferWith`). The hot path (a filterAlpha slider tick) touches NO vertex buffer at all, it
	// writes the uniform, and a selection change writes the order alone.
	let posBuffer: PositionBuffer | null = null;
	let colorBuffer: ColourBuffer | null = null;
	let orderBuffer: VertexBuffer<typeof orderLayout> | null = null;
	/** The dot pipeline reading those two; null until both are there, and once either is another. */
	let dots: RenderPipeline | null = null;
	let count = 0;
	/** How large a dot was last drawn, CSS px across. */
	let dotSize = 0;
	/** How many of the points drawn were lit among others; null while none is left out. */
	let lit: number | null = null;
	/** How many points are drawn, and whether which they are or their states changed since: put in order in the next
	 *  frame, once however many arrivals and selections it holds. */
	let ordered = 0;
	let orderStale = true;
	let text: TextLayer | null = null;
	let marksPipeline: RenderPipeline | null = null;
	let marksBuffer: VertexBuffer<typeof marksLayout> | null = null;
	let spokesPipeline: RenderPipeline | null = null;
	let spokesBuffer: VertexBuffer<typeof spokesLayout> | null = null;
	let ready = false; // device + pipeline initialised
	/** Bumped each time a device is set up, so what is built on it (the pictures) is built again. */
	let gpuGeneration = $state(0);
	/** Whether the map has drawn on the device it holds: with no page transition covering it, it takes the pointer. */
	let drawnOnce = $state(false);

	// identity tracking so we re-upload only when a prop's buffer actually swaps
	let lastXs: Float32Array | null = null;
	let lastBaseRgb: Uint8Array | null = null;

	type GpuHandles = PointsInputs & { on: SurfaceGpu; pipeline: RenderPipeline };

	/** The dot pipeline reading this map's inputs, its points and the surface's view through a bind group. */
	function dotsOf(from: GpuHandles, places: PositionBuffer, colours: ColourBuffer): RenderPipeline {
		const { on, uniforms: u, cover: cv, coverBits: bits } = from;
		return from.pipeline.with(
			on.root.createBindGroup(pointsLayout, { u, view: on.view, cv, bits, places, colours }),
		);
	}

	/** Run `work`'s uploads, made outside a frame, as this canvas's own (`@workbench/gpu/frame`). */
	function upload(work: () => void): void {
		if (surface) surface.uploading(work);
	}

	// ── data → GPU buffers ────────────────────────────────────────────────────
	/** Write the positions of `ranges` alone into the buffer that holds every point's. */
	function uploadPositionRanges(ranges: readonly (readonly [number, number])[]): void {
		if (!gpu || !posBuffer) return;
		for (const [from, to] of ranges) {
			const pairs = interleaved(from, to);
			writeBytes(gpu.on.root, posBuffer, pairs, from * 2 * pairs.BYTES_PER_ELEMENT);
		}
	}

	/** Write every point's position. */
	function uploadPositions(): void {
		if (!gpu) return;
		count = Math.min(xs.length, ys.length);
		const was = posBuffer;
		posBuffer = storageBufferWith(gpu.on.root, POSITION, posBuffer, count, interleaved(0, count));
		if (posBuffer !== was) dots = null;
	}

	/** The x and y of the points of `[from, to)`, pair by pair, as the GPU reads them. */
	function interleaved(from: number, to: number): Float32Array {
		const pairs = new Float32Array((to - from) * 2);
		for (let i = from; i < to; i++) {
			pairs[(i - from) * 2] = xs[i]!;
			pairs[(i - from) * 2 + 1] = ys[i]!;
		}
		return pairs;
	}

	/** Upload the points' hues: the bytes as they are, the shader reading r, g and b of the four. */
	function uploadBase(): void {
		if (!gpu) return;
		const was = colorBuffer;
		colorBuffer = storageBufferWith(gpu.on.root, COLOUR, colorBuffer, count, baseRgb);
		if (colorBuffer !== was) dots = null;
	}

	/** Put the points of `runs` in the order they are drawn, those that stand back first. */
	function writeOrder({ on }: GpuHandles, runs: readonly (readonly [number, number])[]): void {
		const order = drawOrder(pointState, runs);
		lit = litIn(order);
		ordered = order.length;
		orderBuffer = vertexBufferWith(on.root, orderLayout, orderBuffer, ordered, order);
		orderStale = false;
	}

	/** The camera that shows the map in the middle of what the overlays leave free. */
	const fitCamera = (): Camera => camera.around(home.box, insets, { share: 0.92 });

	function tellFit({ x, y, scale }: Camera): void {
		const [w, h] = [width, height].map((size) => (size * camera.ratio) / scale / 2) as [
			number,
			number,
		];
		onFit?.({ minX: x - w, minY: y - h, maxX: x + w, maxY: y + h });
	}

	function fit(eased = false): void {
		const to = fitCamera();
		tellFit(to);
		camera.fitScale = to.scale;
		camera.moved = false;
		centred = false;
		if (eased) camera.ease(to);
		else camera.jump(to);
	}

	/** How much of the view a region the reader goes to fills, and how much closer than the fit that may be. */
	const REGION_SHARE = 0.5;
	const REGION_CLOSEST = 12;
	/** What the map was last taken to, said to who does not see it move, each time it is. */
	let wentTo = $state.raw<{ name: string } | null>(null);
	/** Go to the part of the map that `box` is, called `name`, never farther off than the whole of it. */
	export function goTo(box: Extent, name: string): void {
		// What comes to lie under a pointer that did not move is not what the reader points at.
		pointer.leave();
		wentTo = { name };
		const whole = fitCamera();
		const closest = (whole.scale / camera.ratio) * REGION_CLOSEST;
		const to = camera.around(box, insets, { share: REGION_SHARE, closest });
		camera.go(to.scale > whole.scale ? to : whole);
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
		const { uniforms } = gpu;
		const runs = (spans ?? [[0, count] as const])
			.map(([from, to]) => [from, Math.min(to, count)] as const)
			.filter(([from, to]) => to > from);
		if (orderStale) writeOrder(gpu, runs);
		const zoomed = camera.zoom.scale;
		// Those not drawn make room: a few matches alone are read as a few points are.
		const drawnAs = pointLook(ordered, width * height, zoomed);
		dotSize = pointSize > 0 ? Math.max(1.5, pointSize) : drawnAs.size;
		meter?.begin();
		s.resize(width, height, camera.ratio);
		const own = { size: dotSize, opacity: drawnAs.opacity };
		const litAs = lit === null ? own : litLook(lit, width * height, zoomed, own);

		const page = themeRgba('--card', '#000000');
		// Byte alphas → 0..1 here. A slider tick changes only filterAlpha and is
		// picked up on the next draw — no vertex buffer re-upload.
		uniforms.write({
			center: d.vec2f(...camera.center),
			scale: camera.scale,
			ratio: camera.ratio,
			pointSize: dotSize * camera.ratio,
			opacity: drawnAs.opacity,
			litSize: litAs.size * camera.ratio,
			litOpacity: litAs.opacity,
			// Under a few joined points the rest is the ground they are read against, not points to pick from.
			filterAlpha: (filterAlpha / 255) * (near ? NEAR_DIMS : 1),
			back: drawnAs.back,
			page: d.vec4f(...page),
			near: hovered?.grouped
				? d.vec4f(hovered.rgb[0] / 255, hovered.rgb[1] / 255, hovered.rgb[2] / 255, 1)
				: d.vec4f(0, 0, 0, 0),
		});
		if (dots === null && posBuffer && colorBuffer) dots = dotsOf(gpu, posBuffer, colorBuffer);
		const marked = writeMarks(gpu);
		const spokes = writeSpokes(gpu);
		const written = text ? writeNames(text) : [];

		// Every picture that landed, and every change to what is drawn, since the last frame: one rebuild.
		if (thumbsDirty) {
			thumbsDirty = false;
			rebuildThumbs();
		}

		let calls = 0;
		s.render(page, (pass) => {
			if (spokes > 0 && spokesPipeline && spokesBuffer) {
				spokesPipeline.with(spokesLayout, spokesBuffer).with(pass).draw(6, spokes);
				calls += 1;
			}
			if (ordered > 0 && dots && orderBuffer) {
				dots.with(orderLayout, orderBuffer).with(pass).draw(6, ordered);
				calls += 1;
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
			meter.count('points', ordered);
			meter.count('pictures', pictures);
			meter.count('names', written.length);
			meter.count('names budget', MAP_NAMES);
			meter.count('text MiB', RASTER_BYTES / 2 ** 20);
			meter.count('picture tiles MiB', thumbLayer ? TILE_BYTES / 2 ** 20 : 0);
			meter.count('picture tiles held', lru?.size ?? 0);
			meter.calls(calls + (pictures > 0 ? 1 : 0));
		}
		tellDrawn(() => ({
			pointsDrawn: ordered,
			thumbsDrawn: thumbLayer?.count ?? 0,
			thumbsWanted: cells.length,
			thumbsFailed: failedShown,
			thumbPlacement: placementNow,
			thumbsOffCentre: offCentre,
			camera: camera.now,
			names: written,
			pointSize: dotSize,
			marker: marker ? [camera.left(marker.x), camera.top(marker.y)] : null,
			hovered: hovered ? [camera.left(hovered.x), camera.top(hovered.y)] : null,
			near: (near?.marks ?? []).map((mark) => [camera.left(mark.x), camera.top(mark.y)]),
			spokes,
			get still() {
				const place = gpuCanvas?.parentElement;
				const filled = place?.clientWidth === width && place.clientHeight === height;
				return filled && surface?.idle === true && !camera.easing;
			},
		}));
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
		const ink = themeRgba('--foreground', '#dddddd');
		const quiet = themeRgba('--muted-foreground', '#999999');
		const halo = themeRgba('--card', '#000000', 0.85);
		const placer = new LabelPlacer({ width, height });
		for (const box of boxesOver(gpuCanvas)) placer.hold(box);
		const list: Drawn[] = [];
		const written: string[] = [];
		placedNames = [];
		if (marker && marker.name !== '') {
			const name = short(marker.name, MAP_NAME_CHARS);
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
		const near = camera.scale / camera.fitScale;
		const regions = (names[levelAt(near, names.length)] ?? [])
			.map((name) => {
				const px = camera.scale / camera.ratio;
				const { minX, minY, maxX, maxY } = name.box;
				// A few points are named beside them: a name over their middle would cover them.
				const few = name.count < NAMED_OVER;
				const across = few ? Math.max(maxX - minX, maxY - minY) : name.spread * 4;
				return { name, few, px, opacity: nameOpacity(across * px, Math.min(width, height)) };
			})
			.filter(({ opacity }) => opacity > 0)
			// Those over their points first, whose place is theirs alone.
			.sort((a, b) => Number(a.few) - Number(b.few) || b.name.count - a.name.count);
		for (const { name, few, px, opacity } of regions) {
			if (written.length >= MAP_NAMES) break;
			// A number stands after the name, smaller and quieter.
			const mark = name.number ? layer.measure(name.number, MAP_NUMBER_PX) : null;
			const x = camera.left(few ? (name.box.minX + name.box.maxX) / 2 : name.x);
			const y = camera.top(few ? (name.box.minY + name.box.maxY) / 2 : name.y);
			let text = '';
			let wide = 0;
			let placed: PlacedLabel | undefined;
			// Where a larger group's name holds its place it stands a line or two off it, still over its own points, and is cut
			// shorter before it is left out.
			for (const chars of [MAP_NAME_CHARS, SHORT_NAME_CHARS]) {
				const cut = short(name.text, chars);
				if (placed || cut === text) break;
				text = cut;
				const word = layer.measure(text, sizeOf(name));
				wide = word.width;
				[placed] = placer.place(
					[
						{
							x,
							y,
							width: word.width + (mark ? mark.width - NUMBER_OVERLAP : 0),
							height: word.height,
							gap: few ? ((name.box.maxY - name.box.minY) / 2) * px + 8 : 0,
							others: few
								? []
								: [-1, 1, -2, 2]
										.map((lines) => lines * (word.height + LINES_APART))
										.filter((off) => Math.abs(off) <= name.spread * px)
										.map((off) => [x, y + off] as const),
						},
					],
					{ sides: few ? ['above', 'below'] : ['centre'], budget: 1 },
				);
			}
			if (!placed) continue;
			const alpha = opacity * (hovered?.grouped && !sameColour(name.rgb, hovered.rgb) ? 0.35 : 1);
			const middle = placed.top + placed.height / 2;
			const faded = ([r, g, b, a]: readonly number[]) => [r!, g!, b!, a! * alpha] as const;
			if (mark && name.number)
				list.push({
					x: placed.left + placed.width - mark.width / 2,
					// On the word's own baseline.
					y: middle + 1,
					what: { text: name.number },
					px: MAP_NUMBER_PX,
					ink: faded(quiet),
					halo: faded(halo),
				});
			list.push({
				x: placed.left + wide / 2,
				y: middle,
				what: { text },
				px: sizeOf(name),
				ink: faded(unnamed(name) ? quiet : ink),
				halo: faded(halo),
			});
			placedNames.push({ ...placed, name, cut: text !== name.text });
			written.push(name.number ? `${text} ${name.number}` : text);
		}
		layer.set(list, camera.ratio);
		return written;
	}

	const short = (name: string, chars: number): string =>
		name.length <= chars ? name : `${name.slice(0, chars - 1).trimEnd()}…`;
	const unnamed = (name: MapName): boolean => name.text.startsWith('#') && name.number === null;
	const sizeOf = (name: MapName): number => (unnamed(name) ? UNNAMED_PX : MAP_NAME_PX);
	/** The names as they were last drawn. */
	type PlacedName = PlacedLabel & { name: MapName; cut: boolean };
	let placedNames: PlacedName[] = [];
	const nameAt = ({ x, y }: Spot): PlacedName | null =>
		placedNames.find(
			({ left, top, width, height }) =>
				x >= left && x <= left + width && y >= top && y <= top + height,
		) ?? null;

	const sameColour = (a: readonly number[], b: readonly number[]): boolean =>
		a.every((v, i) => v === b[i]);

	// ── pictures (#45): laid out at rest, fetched by the loader, drawn by the thumbnail layer ─────────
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

	function startThumbs(): void {
		const handles = gpu;
		if (!handles) return;
		upload(() => (thumbLayer = new ThumbLayer(handles.on, handles.uniforms, camera.ratio)));
		lru = new TileLru(TILE_CAP);
		loader = new ThumbLoader({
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
		loader.want(wants.filter((w): w is Picture => w !== null));
		rested();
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
			const o = cell.rep * 4;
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
			orderBuffer?.destroy();
			held?.uniforms.buffer.destroy();
			held?.cover.buffer.destroy();
			held?.coverBits.buffer.destroy();
			text?.destroy();
			marksBuffer?.destroy();
			spokesBuffer?.destroy();
		}
		text = null;
		marksPipeline = null;
		marksBuffer = null;
		spokesPipeline = null;
		spokesBuffer = null;
		drawnOnce = false;
		posBuffer = null;
		colorBuffer = null;
		orderBuffer = null;
		dots = null;
		orderStale = true;
	}

	$effect(() => {
		const canvas = gpuCanvas;
		if (!canvas) return;
		const opening = Surface.open(canvas, {
			meter,
			draw,
			ratioChanged,
			refused: (reason) => (refusal.reason = reason),
			// Set up at open and again on the device made after a loss, from what the props hold, once the dot pipeline
			// is compiled: off the frame (`pipelinesCompiled`), which the atlas started when it began to read
			// (`compileAhead`), so the first frame to draw points does not wait on the driver.
			ready: (on) => {
				refusal.reason = null;
				pipelinesCompiled(on, program).then(
					(pipeline) => {
						// Closed, lost or set up again on another device while it compiled.
						if (opening.gpu === on) setUp(on, pipeline);
					},
					(error: unknown) => {
						if (opening.gpu === on)
							refusal.reason = error instanceof Error ? error.message : String(error);
					},
				);
			},
			lost: () => dropGpu(false),
		});
		/** What `ready` does once the dot pipeline is there. */
		function setUp(on: SurfaceGpu, pipeline: RenderPipeline): void {
			gpu = { on, pipeline, ...pointsInputs(on) };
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
			});
			lastXs = xs;
			lastBaseRgb = baseRgb;
			if (!opened) {
				fit();
				lastFit = home;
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
	// Re-upload when the positions swap identity (a space's points, or a chunk of them arriving). Identity keys on x (x
	// and y always swap together).
	$effect(() => {
		void xs;
		void ys;
		if (!ready || xs === lastXs) return;
		const written = untrack(() => arrivals);
		if (written && written.seq !== lastArrival && posBuffer && xs.length === count) {
			const ranges = written.ranges;
			upload(() => uploadPositionRanges(ranges));
		} else upload(uploadPositions);
		lastArrival = written?.seq ?? null;
		lastXs = xs;
		requestDraw();
	});

	// Refit where there are other points, or more of them say better where the map lies: that one is eased to, and leaves a
	// camera the reader moved where it is.
	let lastFit: { of: string } | null = null;
	$effect(() => {
		const to = home;
		if (!ready || to === lastFit) return;
		const same = lastFit?.of === to.of;
		lastFit = to;
		if (same && camera.moved) return;
		untrack(() => fit(same));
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
			tellFit(fitCamera());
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

	// Which points are drawn, or how, changed (a chunk arrived or was let go; a filter, a selection, what is hidden).
	$effect(() => {
		void pointState;
		void spans;
		orderStale = true;
		if (ready) requestDraw();
	});

	// A filterAlpha slider tick: draw() reads it into the uniform every frame, so
	// just request a redraw — ZERO 145k JS, ZERO buffer upload.
	$effect(() => {
		void filterAlpha;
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
		void appearance.resolved;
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

	// The switch: on, the pictures are set up on the scatter's device; off, or other points, every one
	// is released.
	$effect(() => {
		const input = thumbs;
		void gpuGeneration;
		if (!input) return;
		untrack(() => startThumbs());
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
		hover: (at) => {
			// A name lies over the points: what is under the pointer is its region then.
			const name = at === null ? null : nameAt(at);
			overName = at === null || name === null ? null : { ...name, at };
			if (at === null || overName) onHoverEnd();
			else onHover(pointedAt(at));
		},
		press: (at, e) => {
			camera.stop();
			if (e.button === 1) return panning;
			if (e.button !== 0) return null;
			return toolWith(e.shiftKey) === 'pan' ? panning : lasso(at);
		},
		click: (at) => {
			const pressed = nameAt(at);
			if (pressed === null) onPick(pointedAt(at));
			else goTo(pressed.name.box, saidOf(pressed.name));
		},
	});
	function pointedAt(at: Spot): Pointed {
		const [x, y] = camera.dataAt(at.x, at.y);
		const unit = camera.ratio / camera.scale;
		const reach = Math.max(REACH, dotSize / 2) * unit;
		return { x, y, at, over: thumbAt(x, y), covered: coveredAt, reach, near: NEAR * unit };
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

	/** What a drag does with Shift held or not: Shift is the other of the two. */
	const toolWith = (shift: boolean): Mode => ((mode === 'pan') === shift ? 'lasso' : 'pan');
	/** The region's name the pointer rests on, which a press goes to, and where on it. */
	let overName = $state.raw<(PlacedName & { at: Spot }) | null>(null);
	/** Whether Shift is held: told by its key wherever the focus is, and by the pointer as it comes. */
	let shifted = $state(false);
	const shifts = (node: HTMLCanvasElement): (() => void) => {
		const tell = (event: KeyboardEvent): void => {
			if (!pointer.dragging) shifted = event.shiftKey;
		};
		const stops = [
			on(ownWindow(node), 'keydown', tell),
			on(ownWindow(node), 'keyup', tell),
			on(ownWindow(node), 'blur', () => (shifted = false)),
		];
		return () => stops.forEach((stop) => stop());
	};
	const cursor = $derived.by(() => {
		if (pointer.dragging) return toolWith(shifted) === 'lasso' ? 'crosshair' : 'grabbing';
		if (toolWith(shifted) === 'lasso' && !overName) return 'crosshair';
		return hovered === null && !overName ? 'grab' : 'pointer';
	});
</script>

<!-- The canvas stays while there is no device, so Try again (or another canvas's) sets it up on the one that comes.
     Its position is inline as well as a utility class: laid out where the app's stylesheet does not apply (a popped-out
     window before its copied stylesheets load), a canvas in flow would size the box its own size is measured from, and
     grow with it each frame. -->
<div role="img" aria-label={label} style:position="absolute" style:inset="0">
	<canvas
		bind:this={gpuCanvas}
		{@attach shifts}
		data-testid="atlas-canvas"
		class="absolute inset-0 block touch-none"
		style:position="absolute"
		style:width="{width}px"
		style:height="{height}px"
		style:cursor
		data-ready={drawnOnce ? 'true' : 'false'}
		onpointerdown={pointer.down}
		onpointermove={(event) => {
			if (!pointer.dragging) shifted = event.shiftKey;
			pointer.move(event);
		}}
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
</div>
<p class="sr-only" role="status">
	{#key wentTo}{#if wentTo}<span>Showing {wentTo.name}</span>{/if}{/key}
</p>
{#if overName?.cut}
	<PointerCard
		x={overName.at.x}
		y={overName.at.y}
		within={{ width, height }}
		mark={{
			left: overName.left,
			top: overName.top,
			right: overName.left + overName.width,
			bottom: overName.top + overName.height,
		}}
		data-testid="atlas-name"
	>
		<p class="p-2.5 text-sm">{overName.name.text}</p>
	</PointerCard>
{/if}
{#if meter}
	<!-- Bottom right over the zoom controls: the map's legend is top right. -->
	<PerfReadout {meter} class="absolute right-2 bottom-14 z-20" />
{/if}
{#if refusal.reason === null}<ZoomControls
		bind:ref={refusal.controls}
		target={camera.zoom}
		keys={false}
	/>{/if}
<DeviceRefused {refusal} onretry={() => surface?.retry()} />
