<script lang="ts">
	/**
	 * gpu-graph — a self-contained WebGPU node-link renderer for the graphs the panels lay out
	 * (`./force-layout.ts`), a surface on the app's one device (`#lib/gpu/core`): data-space pan and cursor-anchored
	 * wheel zoom, one coalesced frame, and one pass that draws, in this order, the edges (instanced ribbons, thicker
	 * by weight, each with an arrowhead where it is long enough to carry one), their names, the nodes (instanced
	 * discs sized by their degree), their types' icons, and their names.
	 *
	 * What is written, and what is not (`./graph-names.ts`): at most NODE_NAMES node names and EDGE_NAMES relationship
	 * names a frame, none over another; ICONS icons, in nodes drawn at ICON_FROM px or more. A hovered node is ringed
	 * and named, its neighbours and their edges lit and the rest dimmed; the selected one is ringed in the accent and
	 * its neighbours always named (`./graph-look.ts`).
	 *
	 * Hover and pick are a CPU nearest-node search (cheap at this scale, no grid):
	 *   • onPick(index | null) — a drag-free click
	 *   • onOpen(index)        — a second click on the same node, wherever the graph has moved it to meanwhile
	 *   • onMenu(index, x, y)  — a secondary click on a node, at client x, y
	 * `cursor` is the node the keyboard is on, drawn as the pointer's (`GraphCanvas.svelte`, which reads the keys).
	 *
	 * A graph changed in place (`LaidOut.from`) keeps the camera, unless a node now lies outside the canvas, and its new
	 * nodes ease from the node they grow out of to their own places, as the camera eases, and at once under reduced
	 * motion.
	 *
	 * A lost device is restored by the app (`#lib/gpu/core/host.ts`): the pipelines and the buffers are made again on the
	 * new one from the props this holds, with the camera where the reader left it.
	 */
	import { appearance } from '@ui-kit/core/appearance';
	import { Button } from '@ui-kit/core/button';
	import { untrack } from 'svelte';
	import { frameIn } from '#lib/element-size.ts';
	import {
		CameraEase,
		eased,
		heldOnResize,
		RESIZE_STEP,
		type Camera,
	} from '#lib/gpu/camera-ease.ts';
	import { inkOn } from '#lib/gpu/categorical.ts';
	import { vertexBufferFor, writeBytes, type VertexBuffer } from '#lib/gpu/core/buffers.ts';
	import { pipelinesOf } from '#lib/gpu/core/pipelines.ts';
	import { d, type RenderPipeline, type Root, type Uniform } from '#lib/gpu/core/shaders.ts';
	import { MAX_CANVAS_RATIO, Surface, type SurfaceGpu } from '#lib/gpu/core/surface.ts';
	import type { GraphDrawn } from '#lib/gpu/core/test-hooks.ts';
	import { perfMeter } from '#lib/gpu/perf.ts';
	import PerfReadout from '#lib/gpu/PerfReadout.svelte';
	import { RASTER_BYTES } from '#lib/gpu/text/text-atlas.ts';
	import { TextLayer, type Drawn } from '#lib/gpu/text/text-layer.ts';
	import { themeRgba } from '#lib/gpu/theme-colours.svelte.ts';
	import { viewTransitions } from '#lib/view-transition.svelte.ts';
	import ZoomControls from '#lib/media/image/ZoomControls.svelte';
	import type { LaidOut } from './force-layout.ts';
	import { Adjacency, EDGE, lookOf, NODE, type Look } from './graph-look.ts';
	import {
		EDGE_NAMES,
		EDGE_NAMES_FROM,
		EDGE_PX,
		graphNames,
		NAME_PX,
		NODE_NAMES,
		shortName,
	} from './graph-names.ts';
	import { cameraOnRoute } from './route-camera.ts';
	import {
		colourLayout,
		EDGE_FLOATS,
		edgeLayout,
		edgeLookLayout,
		graphLayout,
		GraphUniforms as Uniforms,
		lookLayout,
		positionLayout,
		program,
		sizeLayout,
	} from './graph.pipeline.ts';
	import { TYPE_ICONS, type TypeIconName } from './type-icons.ts';

	type FitBounds = { minX: number; minY: number; maxX: number; maxY: number };

	let {
		laid,
		names,
		icons = null,
		relations,
		weights,
		nodeRgb,
		shown = null,
		fitBounds,
		width,
		height,
		background,
		onPick,
		onOpen,
		onMenu,
		onfit,
		markerIndex = null,
		cursor = null,
		along = null,
	}: {
		/** The graph as it was laid out; another one is another graph, and the camera is fitted to it. */
		laid: LaidOut;
		/** Each node's name. */
		names: readonly string[];
		/** Each node's icon; null draws none (a plain table's groups are not kinds of thing). */
		icons?: readonly TypeIconName[] | null;
		/** Each drawn edge's name, empty for none, and its weight. */
		relations: readonly string[];
		weights: ArrayLike<number>;
		nodeRgb: Uint8Array; // 3 bytes/node, its type's hue
		/** Whether each node is of the type isolated in the legend; null isolates none. */
		shown?: Uint8Array | null;
		fitBounds: FitBounds; // data extent; swap identity to refit
		width: number; // css px
		height: number; // css px
		background: string; // css hex
		onPick?: (index: number | null) => void;
		onOpen?: (index: number) => void;
		onMenu?: (index: number, x: number, y: number) => void;
		/** The reader asked for a fit: the graph may be laid out again first, for the shape the canvas has now. */
		onfit?: () => void;
		markerIndex?: number | null; // the selected node, ringed
		cursor?: number | null;
		/** A path followed, by its nodes in order. */
		along?: readonly number[] | null;
	} = $props();

	/** Device pixels to a CSS pixel: the canvas's own window's ratio (`Surface.ratio`), at most `MAX_CANVAS_RATIO`. The
	 *  camera's `scale` is in device pixels, so a change of it rescales the camera to show the same. */
	let dpr = $state(1);
	function ratioChanged(next: number): void {
		ease.stop();
		scale *= next / dpr;
		fitScale *= next / dpr;
		dpr = next;
		text?.rescale(next);
		requestDraw();
	}
	/** How far past a node's rim the pointer still finds it, CSS px. */
	const PICK_PAST = 8;
	/** The share of its colour a dimmed node or edge keeps. */
	const DIMMED = 0.2;
	/** The opacity of an edge at rest: found at a glance, and quieter than the nodes. */
	const EDGE_ALPHA = 0.5;
	/** An edge's width, CSS px, from the lightest to the heaviest of the graph's. */
	const THIN = 1.2;
	const THICK = 4;
	/** The most icons drawn, and the smallest node that carries one, CSS px across. */
	const ICONS = 400;
	const ICON_FROM = 15;
	/** The sizes icons are rasterised at: a node takes the nearest, so a zoom makes a few rasters and not one a step. */
	const ICON_SIZES = [9, 11, 13, 16, 20, 25];
	/** The closest a fit comes, CSS px to a unit of the layout: a graph of a few nodes is not blown up to fill a wall. */
	const FIT_CLOSEST = 1.5;
	/** The room a fit leaves at the bottom for the legend and the zoom controls, CSS px. */
	const FIT_FOOT = 44;
	/** The zoom, in fits, from which a node that relates to nothing is named where there is room. */
	const ALONE_NAMED_FROM = 2.5;

	/** The performance readout's meter, only while `perf=1` is on (`#lib/gpu/perf.ts`); null costs a check a frame. */
	const meter = perfMeter('graph');
	$effect(() => () => meter?.dispose());

	let gpuCanvas = $state<HTMLCanvasElement | null>(null);
	let gpuError = $state<string | null>(null);
	/** Whether the graph has drawn on the device it holds: with no page transition covering it, it takes the pointer
	 *  (`data-ready`, as the atlas's canvas has it). */
	let drawnOnce = $state(false);

	// camera (data coords at canvas centre + device-px per data unit)
	let center = $state.raw<[number, number]>([0, 0]);
	let scale = $state(1);
	/** The scale of the last fit, in device pixels: what the zoom's percent is of. */
	let fitScale = $state(1);
	/** Whether the camera is still at its fit: a resized canvas (a panel resized, an entity's detail opening
	 *  beside it) is fitted again, until the reader pans or zooms. */
	let fitted = true;
	const ease = new CameraEase();
	/** The node under the pointer. */
	let hovered = $state<number | null>(null);
	/** Where each node is drawn now, data units: its place, or on its way there. */
	let at: { x: Float32Array; y: Float32Array } = { x: new Float32Array(0), y: new Float32Array(0) };
	let growing: (() => void) | null = null;
	/** Where the last pick was made, CSS px: the graph it opens starts from there. */
	let picked: { x: number; y: number } | null = null;

	// GPU handles (plain refs; not reactive)
	let surface: Surface | null = null;
	let gpu: GpuHandles | null = null;
	/** Whether the camera was fitted on a first device: one set up after a loss keeps the reader's. */
	let opened = false;
	let posBuffer: VertexBuffer<typeof positionLayout> | null = null;
	let sizeBuffer: VertexBuffer<typeof sizeLayout> | null = null;
	let colorBuffer: VertexBuffer<typeof colourLayout> | null = null;
	let lookBuffer: VertexBuffer<typeof lookLayout> | null = null;
	let edgeBuffer: VertexBuffer<typeof edgeLayout> | null = null;
	let edgeLookBuffer: VertexBuffer<typeof edgeLookLayout> | null = null;
	let text: TextLayer | null = null;
	let ready = false;

	let lastLaid: LaidOut | null = null;
	let lastWeights: ArrayLike<number> | null = null;
	let lastRgb: Uint8Array | null = null;
	let lastLook: Look | null = null;
	let lastFit: FitBounds | null = null;

	const nodeCount = $derived(laid.x.length);
	const edgeCount = $derived(laid.edges.length / 2);
	const adjacency = $derived(new Adjacency(laid.x.length, laid.edges));
	/** The nodes best connected first: the order they are named in. */
	const ranked = $derived(
		Array.from(laid.degree, (_, i) => i).sort((a, b) => laid.degree[b]! - laid.degree[a]! || a - b),
	);
	const look = $derived(
		lookOf(adjacency, {
			shown,
			hover: hovered !== null && hovered < nodeCount ? hovered : null,
			cursor: cursor !== null && cursor < nodeCount ? cursor : null,
			along,
			selected:
				markerIndex !== null && markerIndex >= 0 && markerIndex < nodeCount ? markerIndex : null,
		}),
	);

	/** Told what each frame drew, in a build for the browser suite or for development only. */
	let told: ((drawn: GraphDrawn) => void) | undefined;
	if (import.meta.env.DEV || import.meta.env.MODE === 'e2e') {
		void import('#lib/gpu/core/test-hooks.ts').then((hooks) => {
			told = hooks.graphDrawn;
			requestDraw();
		});
	}

	function clearRgb(hex: string): GPUColor {
		let h = hex.trim().replace('#', '');
		if (h.length === 3) h = h[0]! + h[0]! + h[1]! + h[1]! + h[2]! + h[2]!;
		const n = Number.parseInt(h, 16);
		if (!Number.isFinite(n)) return { r: 0, g: 0, b: 0, a: 1 };
		return { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255, a: 1 };
	}

	type GpuHandles = {
		root: Root;
		nodePipeline: RenderPipeline;
		edgePipeline: RenderPipeline;
		uniforms: Uniform<typeof Uniforms>;
	};

	// One uniform of its own, read by the device's two pipelines (edges drawn first, beneath) through one bind group.
	function initGpu(on: SurfaceGpu): GpuHandles {
		const uniforms = on.root.createUniform(Uniforms);
		const group = on.root.createBindGroup(graphLayout, { u: uniforms, view: on.view });
		const { edgePipeline, nodePipeline } = pipelinesOf(on, program);
		return {
			root: on.root,
			edgePipeline: edgePipeline.with(group),
			nodePipeline: nodePipeline.with(group),
			uniforms,
		};
	}

	/** Run `work`'s uploads, made outside a frame, as this canvas's own (`#lib/gpu/frame.ts`). */
	function upload(work: () => void): void {
		if (surface) surface.uploading(work);
	}

	function uploadNodes(): void {
		if (!gpu) return;
		const { root } = gpu;
		const n = nodeCount;
		const places = new Float32Array(n * 2);
		for (let i = 0; i < n; i++) {
			places[i * 2] = at.x[i]!;
			places[i * 2 + 1] = at.y[i]!;
		}
		posBuffer = vertexBufferFor(positionLayout, posBuffer, n, (schema) =>
			root.createBuffer(schema).$usage('vertex'),
		);
		sizeBuffer = vertexBufferFor(sizeLayout, sizeBuffer, n, (schema) =>
			root.createBuffer(schema).$usage('vertex'),
		);
		if (n === 0) return;
		writeBytes(root, posBuffer, places);
		writeBytes(root, sizeBuffer, laid.size);
	}

	function uploadColor(): void {
		if (!gpu) return;
		const { root } = gpu;
		const n = nodeCount;
		const rgba = new Uint8Array(n * 4);
		for (let i = 0; i < n; i++) rgba.set(nodeRgb.subarray(i * 3, i * 3 + 3), i * 4);
		colorBuffer = vertexBufferFor(colourLayout, colorBuffer, n, (schema) =>
			root.createBuffer(schema).$usage('vertex'),
		);
		if (n > 0) writeBytes(root, colorBuffer, rgba);
	}

	/** Each edge's width, by its weight among the graph's: all alike where the weights are. */
	const widths = $derived.by((): Float32Array => {
		let least = Infinity;
		let most = -Infinity;
		for (let e = 0; e < edgeCount; e++) {
			least = Math.min(least, weights[e] ?? 0);
			most = Math.max(most, weights[e] ?? 0);
		}
		const span = most - least;
		return Float32Array.from({ length: edgeCount }, (_, e) =>
			span > 0 ? THIN + (THICK - THIN) * Math.sqrt(((weights[e] ?? 0) - least) / span) : THIN,
		);
	});

	function uploadEdges(): void {
		if (!gpu) return;
		const { root } = gpu;
		const m = edgeCount;
		const packed = new Float32Array(m * EDGE_FLOATS);
		for (let e = 0; e < m; e++) {
			const a = laid.edges[e * 2]!;
			const b = laid.edges[e * 2 + 1]!;
			const ends = [at.x[a]!, at.y[a]!, at.x[b]!, at.y[b]!];
			packed.set([...ends, laid.size[a]!, laid.size[b]!, widths[e]!, 0], e * EDGE_FLOATS);
		}
		edgeBuffer = vertexBufferFor(edgeLayout, edgeBuffer, m, (schema) =>
			root.createBuffer(schema).$usage('vertex'),
		);
		if (m > 0) writeBytes(root, edgeBuffer, packed);
	}

	/** One byte an instance, each padded to the four a vertex attribute takes. */
	const padded = (bytes: Uint8Array): Uint8Array => {
		const out = new Uint8Array(bytes.length * 4);
		bytes.forEach((v, i) => (out[i * 4] = v));
		return out;
	};

	function uploadLook(): void {
		if (!gpu) return;
		const { root } = gpu;
		lookBuffer = vertexBufferFor(lookLayout, lookBuffer, nodeCount, (schema) =>
			root.createBuffer(schema).$usage('vertex'),
		);
		edgeLookBuffer = vertexBufferFor(edgeLookLayout, edgeLookBuffer, edgeCount, (schema) =>
			root.createBuffer(schema).$usage('vertex'),
		);
		if (nodeCount > 0) writeBytes(root, lookBuffer, padded(look.nodes));
		if (edgeCount > 0) writeBytes(root, edgeLookBuffer, padded(look.edges));
	}

	/** Draw every node in its place. */
	function settleNodes(): void {
		growing?.();
		growing = null;
		at = { x: laid.x, y: laid.y };
	}

	/** Take the nodes of a graph changed in place from where they start to their places; another graph's are there. */
	function growNodes(): void {
		settleNodes();
		const [from, to] = [laid.from, { x: laid.x, y: laid.y }];
		const node = gpuCanvas;
		if (from === undefined || node === null || !drawnOnce) return;
		if (from.x.every((x, i) => x === to.x[i] && from.y[i] === to.y[i])) return;
		at = { x: from.x.slice(), y: from.y.slice() };
		growing = eased(node, (t) => {
			for (let i = 0; i < to.x.length; i++) {
				at.x[i] = from.x[i]! + (to.x[i]! - from.x[i]!) * t;
				at.y[i] = from.y[i]! + (to.y[i]! - from.y[i]!) * t;
			}
			if (t === 1) settleNodes();
			upload(() => {
				uploadNodes();
				uploadEdges();
			});
			requestDraw();
		});
	}

	/** Whether every node is inside the canvas, clear of its edges. */
	function inView(): boolean {
		const edge = 12;
		return laid.x.every((px, i) => {
			const left = ((px - center[0]) * scale) / dpr + width / 2;
			const top = ((laid.y[i]! - center[1]) * scale) / dpr + height / 2;
			return left > edge && top > edge && left < width - edge && top < height - edge;
		});
	}

	/** Where node `i` is drawn, in the page's own pixels: what a menu opened by a key stands at. */
	export function clientPlace(i: number): { x: number; y: number } | null {
		const rect = gpuCanvas?.getBoundingClientRect();
		if (!rect || at.x[i] === undefined) return null;
		return {
			x: rect.left + ((at.x[i]! - center[0]) * scale) / dpr + width / 2,
			y: rect.top + ((at.y[i]! - center[1]) * scale) / dpr + height / 2,
		};
	}

	/** The camera that fits the graph above the canvas's foot. */
	function fitCamera(): Camera {
		const { minX, minY, maxX, maxY } = fitBounds;
		const w = Math.max(1, width);
		const h = Math.max(1, height - FIT_FOOT);
		const css = Math.min(FIT_CLOSEST, w / (maxX - minX || 1), h / (maxY - minY || 1));
		return {
			x: (minX + maxX) / 2,
			y: (minY + maxY) / 2 + FIT_FOOT / 2 / css,
			scale: css * dpr,
		};
	}

	/** `camera`, or the nearest to it that shows the path followed whole, no further out than a graph fitted at `fitted`
	 *  can be zoomed. */
	function withRoute(camera: Camera, fitted = fitScale): Camera {
		const layer = text;
		if (along === null || !layer || along.some((i) => laid.x[i] === undefined)) return camera;
		const grow = growthAt(camera.scale);
		const route = along.map((i) => ({
			x: laid.x[i]!,
			y: laid.y[i]!,
			radius: (laid.size[i]! * grow) / 2,
			name: layer.measure(shortName(names[i] ?? ''), NAME_PX),
		}));
		const furthest = fitted / ZOOM_OUT;
		const view = { width, height, ratio: dpr, furthest, overlays: overlays() };
		return cameraOnRoute(camera, route, view) ?? camera;
	}

	function setCamera(camera: Camera): void {
		center = [camera.x, camera.y];
		scale = camera.scale;
	}

	/** Fit at once, or eased from where the camera is (or from `from`). */
	function fit(eased = false, from: Camera = { x: center[0], y: center[1], scale }): void {
		const whole = fitCamera();
		fitScale = whole.scale;
		const to = withRoute(whole);
		fitted = true;
		if (eased && gpuCanvas) ease.go(gpuCanvas, from, to, setCamera);
		else {
			ease.stop();
			setCamera(to);
		}
	}

	/** Whether the camera shows what a fit would. */
	function atFit(): boolean {
		const whole = fitCamera();
		const to = withRoute(whole, whole.scale);
		const off = Math.max(Math.abs(to.x - center[0]), Math.abs(to.y - center[1])) * scale;
		return off < dpr && Math.abs(to.scale / scale - 1) < 1e-3;
	}

	/** Zoom by `factor` about the canvas's middle, eased: the controls' steps. */
	function zoomBy(factor: number): void {
		if (!gpuCanvas) return;
		fitted = false;
		const [x, y] = center;
		ease.go(gpuCanvas, { x, y, scale }, { x, y, scale: clampScale(scale * factor) }, setCamera);
	}

	const ZOOM_STEP = 1.5;
	/** How far out of the fit, and into it, the camera goes. */
	const ZOOM_OUT = 8;
	const ZOOM_IN = 40;
	const clampScale = (next: number): number =>
		Math.max(fitScale / ZOOM_OUT, Math.min(fitScale * ZOOM_IN, next));
	const zoom = {
		get scale() {
			return scale / fitScale;
		},
		zoomIn: () => zoomBy(ZOOM_STEP),
		zoomOut: () => zoomBy(1 / ZOOM_STEP),
		resetView: () => {
			onfit?.();
			fit(true);
		},
	};

	function requestDraw(): void {
		surface?.requestFrame();
	}

	/** How much larger than their own size nodes are drawn: they grow with the zoom, but slower than the space between
	 *  them, so a closer look spreads them apart. */
	const growthAt = (at: number): number => Math.min(1.9, Math.max(0.5, Math.sqrt(at / dpr)));
	const growth = (): number => growthAt(scale);

	/** What is written on the graph with this camera, handed to the text layer in the order it is drawn; how many of it
	 *  each kind is. */
	function write(
		layer: TextLayer,
		grow: number,
	): {
		relations: number;
		icons: number;
		names: string[];
		boxes: number[][];
		written: string[];
	} {
		const n = nodeCount;
		const x = new Float32Array(n);
		const y = new Float32Array(n);
		const diameter = new Float32Array(n);
		for (let i = 0; i < n; i++) {
			x[i] = ((at.x[i]! - center[0]) * scale) / dpr + width / 2;
			y[i] = ((at.y[i]! - center[1]) * scale) / dpr + height / 2;
			diameter[i] = laid.size[i]! * grow;
		}
		const near = scale / fitScale;
		const alone = near >= ALONE_NAMED_FROM || edgeCount === 0;
		const every = Array.from({ length: edgeCount }, (_, e) => e);
		const { nodes: nodeNames, edges: edgeNames } = graphNames(
			{ width, height, x, y, diameter, edges: laid.edges, overlays: overlays() },
			{
				named: look.named,
				ranked: alone ? ranked : ranked.filter((i) => laid.degree[i]! > 0),
				open: (i) => look.nodes[i] !== NODE.dimmed,
				name: (i) => names[i] ?? '',
				lit: every.filter((e) => look.edges[e] === EDGE.lit),
				others: near >= EDGE_NAMES_FROM ? every.filter((e) => look.edges[e] === EDGE.normal) : [],
				relation: (e) => relations[e] ?? '',
				measure: (words, px) => layer.measure(words, px),
			},
		);
		const page = themeRgba('--background', background);
		const ink = themeRgba('--foreground', '#888888');
		const quiet = themeRgba('--muted-foreground', '#888888');
		const head = new Set(
			look.named.slice(0, 2).filter((i) => (look.nodes[i]! & ~NODE.dimmed) !== 0),
		);
		const drawnIcons: Drawn[] = [];
		if (icons)
			for (let i = 0; i < n && drawnIcons.length < ICONS; i++) {
				const across = diameter[i]!;
				if (across < ICON_FROM) continue;
				if (x[i]! < -across || y[i]! < -across || x[i]! > width + across || y[i]! > height + across)
					continue;
				const icon = icons[i] ?? 'other';
				const rgb = { r: nodeRgb[i * 3]!, g: nodeRgb[i * 3 + 1]!, b: nodeRgb[i * 3 + 2]! };
				const on = inkOn(rgb);
				const alpha = look.nodes[i] === NODE.dimmed ? 0.35 : 0.95;
				drawnIcons.push({
					x: x[i]!,
					y: y[i]!,
					what: { icon, paths: TYPE_ICONS[icon] },
					px: ICON_SIZES.findLast((px) => px <= across * 0.62) ?? ICON_SIZES[0]!,
					ink: [on.r / 255, on.g / 255, on.b / 255, alpha],
				});
			}
		layer.set(
			[
				...edgeNames.map((e): Drawn => ({
					x: e.x,
					y: e.y,
					what: { text: e.text },
					px: EDGE_PX,
					ink: look.edges[e.edge] === EDGE.lit ? ink : quiet,
					halo: page,
					turn: e.turn,
				})),
				...drawnIcons,
				...nodeNames.map((name): Drawn => ({
					x: name.x,
					y: name.y,
					what: { text: name.text },
					px: NAME_PX,
					ink: head.has(name.node) || laid.degree[name.node]! > 0 ? ink : quiet,
					halo: page,
				})),
			],
			dpr,
		);
		return {
			relations: edgeNames.length,
			icons: drawnIcons.length,
			names: nodeNames.map((name) => name.text),
			boxes: nodeNames.map(({ x, y, width: w, height: h }) => [x - w / 2, y - h / 2, w, h]),
			written: edgeNames.map((e) => e.text),
		};
	}

	/** What the page lays over the canvas beside it (the legend, the zoom controls), CSS px from its top left. */
	function overlays(): { left: number; top: number; width: number; height: number }[] {
		const origin = gpuCanvas?.getBoundingClientRect();
		const over = gpuCanvas?.parentElement?.querySelectorAll('[data-over-canvas]') ?? [];
		if (!origin) return [];
		return Array.from(over, (el) => {
			const box = el.getBoundingClientRect();
			return {
				left: box.left - origin.left,
				top: box.top - origin.top,
				width: box.width,
				height: box.height,
			};
		});
	}

	/** How many edges are long enough on the canvas to carry an arrowhead, as the shader decides it. */
	function arrowsAt(grow: number): number {
		let drawn = 0;
		for (let e = 0; e < edgeCount; e++) {
			const [a, b] = [laid.edges[e * 2]!, laid.edges[e * 2 + 1]!];
			const apart = (Math.hypot(at.x[b]! - at.x[a]!, at.y[b]! - at.y[a]!) * scale) / dpr;
			const open = apart - ((laid.size[a]! + laid.size[b]!) / 2) * grow - 2;
			if (open > 2.5 * (5 + 2.2 * widths[e]!)) drawn += 1;
		}
		return drawn;
	}

	function draw(): void {
		const s = surface;
		const layer = text;
		if (!gpu || !s || !layer) {
			// Nothing can be drawn: the ask this frame answered is not left to stretch a later frame's wait.
			meter?.withdraw();
			return;
		}
		const { nodePipeline, edgePipeline, uniforms } = gpu;
		meter?.begin();
		s.resize(width, height, dpr);
		const grow = growth();
		const colour = (token: string, fallback: string, alpha = 1) =>
			d.vec4f(...themeRgba(token, fallback, alpha));
		uniforms.write({
			center: d.vec2f(center[0], center[1]),
			scale,
			ratio: dpr,
			grow,
			dimmed: DIMMED,
			// Fainter the smaller the graph is drawn: its edges crowd as its nodes do.
			edge: colour(
				'--muted-foreground',
				'#888888',
				EDGE_ALPHA * Math.min(1, Math.max(0.55, (1.3 * scale) / dpr)),
			),
			lit: colour('--primary', '#6a7fd4'),
			page: colour('--background', background),
			ink: colour('--foreground', '#dddddd'),
		});
		const wrote = write(layer, grow);

		let calls = 0;
		s.render(clearRgb(background), (pass) => {
			if (edgeCount > 0 && edgeBuffer && edgeLookBuffer) {
				edgePipeline
					.with(edgeLayout, edgeBuffer)
					.with(edgeLookLayout, edgeLookBuffer)
					.with(pass)
					.draw(12, edgeCount);
				calls += 1;
			}
			layer.draw(pass, 0, wrote.relations);
			if (nodeCount > 0 && posBuffer && sizeBuffer && colorBuffer && lookBuffer) {
				nodePipeline
					.with(positionLayout, posBuffer)
					.with(sizeLayout, sizeBuffer)
					.with(colourLayout, colorBuffer)
					.with(lookLayout, lookBuffer)
					.with(pass)
					.draw(6, nodeCount);
				calls += 1;
			}
			layer.draw(pass, wrote.relations);
			calls += (wrote.relations > 0 ? 1 : 0) + (layer.count > wrote.relations ? 1 : 0);
		});
		drawnOnce = true;
		if (meter) {
			meter.count('nodes', nodeCount);
			meter.count('edges', edgeCount);
			meter.count('names', wrote.names.length);
			meter.count('names budget', NODE_NAMES);
			meter.count('relationship names', wrote.relations);
			meter.count('relationship names budget', EDGE_NAMES);
			meter.count('icons', wrote.icons);
			meter.count('icons budget', ICONS);
			meter.count('text MiB', RASTER_BYTES / 2 ** 20);
			meter.calls(calls);
		}
		told?.({
			nodes: nodeCount,
			edges: edgeCount,
			arrows: arrowsAt(grow),
			icons: wrote.icons,
			names: wrote.names,
			boxes: wrote.boxes,
			relations: wrote.written,
			dimmed: look.nodes.reduce((sum, v) => sum + (v === NODE.dimmed ? 1 : 0), 0),
			lit: look.edges.reduce((sum, v) => sum + (v === EDGE.lit ? 1 : 0), 0),
			zoom: scale / fitScale,
			places: Array.from(at.x, (px, i) => [
				((px - center[0]) * scale) / dpr + width / 2,
				((at.y[i]! - center[1]) * scale) / dpr + height / 2,
			]),
		});
	}

	function screenToData(cssX: number, cssY: number): [number, number] {
		const resW = width * dpr;
		const resH = height * dpr;
		return [
			(cssX * dpr - resW * 0.5) / scale + center[0],
			(cssY * dpr - resH * 0.5) / scale + center[1],
		];
	}

	/** The node at a css-px point: the nearest whose rim is within PICK_PAST of it, else null. */
	function nodeAt(cssX: number, cssY: number): number | null {
		const grow = growth();
		let best: number | null = null;
		let nearest = PICK_PAST;
		for (let i = 0; i < nodeCount; i++) {
			const x = ((at.x[i]! - center[0]) * scale) / dpr + width / 2;
			const y = ((at.y[i]! - center[1]) * scale) / dpr + height / 2;
			const past = Math.hypot(x - cssX, y - cssY) - (laid.size[i]! * grow) / 2;
			if (past < nearest) {
				nearest = past;
				best = i;
			}
		}
		return best;
	}

	/** Every buffer made on the device: what a loss drops and an unmount releases. */
	function dropBuffers(release: boolean): void {
		if (release) {
			for (const b of [posBuffer, sizeBuffer, colorBuffer, lookBuffer, edgeBuffer, edgeLookBuffer])
				b?.destroy();
			gpu?.uniforms.buffer.destroy();
			text?.destroy();
		}
		gpu = null;
		text = null;
		drawnOnce = false;
		posBuffer = sizeBuffer = colorBuffer = lookBuffer = edgeBuffer = edgeLookBuffer = null;
		ready = false;
	}

	$effect(() => {
		const canvas = gpuCanvas;
		if (!canvas) return;
		const opening = Surface.open(canvas, {
			maxRatio: MAX_CANVAS_RATIO,
			ratioChanged,
			meter,
			draw,
			refused: (reason) => (gpuError = reason),
			// Set up at open and again on the device made after a loss, from what the props hold.
			ready: (on) => {
				gpuError = null;
				gpu = initGpu(on);
				text = new TextLayer(on, dpr, requestDraw);
				ready = true;
				settleNodes();
				upload(() => {
					uploadNodes();
					uploadColor();
					uploadEdges();
					uploadLook();
				});
				lastLaid = laid;
				lastWeights = weights;
				lastRgb = nodeRgb;
				lastLook = look;
				lastFit = fitBounds;
				if (!opened) fit();
				opened = true;
			},
			lost: () => dropBuffers(false),
		});
		dpr = opening.ratio;
		surface = opening;
		return () => {
			ease.stop();
			growing?.();
			dropBuffers(true);
			opening.close();
			surface = null;
			opened = false;
		};
	});

	// Another graph, or the same one's weights, colours or looks: what changed is written again.
	$effect(() => {
		// Each is read here, before anything else is asked, so the effect follows every one from its first run.
		const now = { laid, weights, nodeRgb, look };
		if (!ready) return;
		const graph = now.laid !== lastLaid;
		const changed = {
			graph,
			edges: graph || now.weights !== lastWeights,
			colour: graph || now.nodeRgb !== lastRgb,
			look: graph || now.look !== lastLook,
		};
		[lastLaid, lastWeights, lastRgb, lastLook] = [now.laid, now.weights, now.nodeRgb, now.look];
		if (graph) growNodes();
		upload(() => {
			if (changed.graph) uploadNodes();
			if (changed.colour) uploadColor();
			if (changed.edges) uploadEdges();
			if (changed.look) uploadLook();
		});
		requestDraw();
	});

	// The parent swaps the fitBounds object with another graph: the camera is fitted to it. Where the reader picked the
	// node it is around, it starts with that node under the pointer and eases from there, so the eye never loses it.
	$effect(() => {
		void fitBounds;
		if (!ready || fitBounds === lastFit) return;
		lastFit = fitBounds;
		untrack(() => {
			hovered = null;
			const spot = picked;
			picked = null;
			if (laid.from !== undefined) {
				// Changed in place: the reader's camera stays, unless it would leave a node out.
				fitScale = fitCamera().scale;
				if (inView()) fitted &&= atFit();
				else fit(true);
				return;
			}
			if (spot === null || markerIndex === null || laid.x[markerIndex] === undefined) return fit();
			const { scale: to } = fitCamera();
			fit(true, {
				x: laid.x[markerIndex]! - ((spot.x - width / 2) * dpr) / to,
				y: laid.y[markerIndex]! - ((spot.y - height / 2) * dpr) / to,
				scale: to,
			});
		});
		requestDraw();
	});

	// A node selected elsewhere (a neighbour in the detail) that lies off the canvas, or at its very edge, is brought to
	// the middle; one in view stays where it is, and so does the camera.
	$effect(() => {
		const i = cursor ?? markerIndex;
		const [x, y] = i === null ? [] : [laid.x[i], laid.y[i]];
		if (!ready || x === undefined || y === undefined) return;
		untrack(() => {
			if (!gpuCanvas || ease.running) return;
			const left = ((x - center[0]) * scale) / dpr + width / 2;
			const top = ((y - center[1]) * scale) / dpr + height / 2;
			if (left > 24 && top > 24 && left < width - 24 && top < height - 24) return;
			fitted = false;
			ease.go(gpuCanvas, { x: center[0], y: center[1], scale }, { x, y, scale }, setCamera);
		});
	});

	// The canvas resized: a camera at its fit goes to the new one, and the reader's own stays, every node where it was.
	let seen = { width: 0, height: 0 };
	$effect(() => {
		const size = { width, height };
		const was = seen;
		seen = size;
		if (!ready) return;
		untrack(() => {
			const by = Math.max(Math.abs(size.width - was.width), Math.abs(size.height - was.height));
			const held = heldOnResize({ x: center[0], y: center[1], scale }, was, size, dpr);
			if (!fitted) return setCamera(held);
			if (by < RESIZE_STEP || !drawnOnce) return fit();
			setCamera(held);
			fit(true, held);
		});
	});

	// A path followed is read whole (`./route-camera.ts`): chosen in the list, the one followed already too, or the canvas
	// made another size by the list opening, it is brought into view with its names from wherever the camera is, or is on
	// its way to.
	$effect(() => {
		void width;
		void height;
		if (!ready || along === null || along.some((i) => laid.x[i] === undefined)) return;
		untrack(() => {
			if (!gpuCanvas) return;
			const from = { x: center[0], y: center[1], scale };
			const heading = ease.target ?? from;
			const to = withRoute(heading);
			if (to !== heading) ease.go(gpuCanvas, from, to, setCamera);
		});
	});

	$effect(() => {
		void center;
		void scale;
		void width;
		void height;
		void background;
		void names;
		void icons;
		void relations;
		void appearance.resolved;
		if (ready) requestDraw();
	});

	// ── pointer gestures: drag pans, drag-free click picks ────────────────────
	type Drag = { startX: number; startY: number; lastX: number; lastY: number; moved: boolean };
	let drag: Drag | null = null;
	const CLICK_SLOP = 4;

	let hoverRaf: (() => void) | null = null;
	let pendingHover: number | null = null;
	function flushHover(): void {
		hoverRaf = null;
		hovered = pendingHover;
	}

	function localCss(e: PointerEvent | WheelEvent): [number, number] {
		const rect = gpuCanvas?.getBoundingClientRect();
		if (!rect) return [0, 0];
		return [e.clientX - rect.left, e.clientY - rect.top];
	}

	/** The last click: another one this soon, this near, is of the same node, though the graph may have moved under it (a
	 *  detail opened beside it by the first). */
	let clicked: { of: LaidOut; node: number; x: number; y: number; at: number } | null = null;
	const TWICE_MS = 400;

	function onContextMenu(e: MouseEvent): void {
		const rect = gpuCanvas?.getBoundingClientRect();
		const node = rect && nodeAt(e.clientX - rect.left, e.clientY - rect.top);
		if (node === null || node === undefined || !onMenu) return;
		e.preventDefault();
		onMenu(node, e.clientX, e.clientY);
	}

	function onPointerDown(e: PointerEvent): void {
		if (e.button !== 0) return;
		const [cx, cy] = localCss(e);
		gpuCanvas?.setPointerCapture(e.pointerId);
		ease.stop();
		drag = { startX: cx, startY: cy, lastX: cx, lastY: cy, moved: false };
	}

	function onPointerMove(e: PointerEvent): void {
		const [cx, cy] = localCss(e);
		if (drag) {
			const dxCss = cx - drag.lastX;
			const dyCss = cy - drag.lastY;
			drag.lastX = cx;
			drag.lastY = cy;
			if (Math.abs(cx - drag.startX) > CLICK_SLOP || Math.abs(cy - drag.startY) > CLICK_SLOP)
				drag.moved = true;
			center = [center[0] - (dxCss * dpr) / scale, center[1] - (dyCss * dpr) / scale];
			fitted = false;
			return;
		}
		pendingHover = nodeAt(cx, cy);
		hoverRaf ??= frameIn(gpuCanvas, flushHover);
	}

	function onPointerUp(e: PointerEvent): void {
		const d = drag;
		drag = null;
		if (gpuCanvas?.hasPointerCapture(e.pointerId)) gpuCanvas.releasePointerCapture(e.pointerId);
		if (!d || d.moved) return;
		const [cx, cy] = localCss(e);
		const last = clicked;
		clicked = null;
		if (
			last !== null &&
			e.timeStamp - last.at < TWICE_MS &&
			Math.hypot(e.clientX - last.x, e.clientY - last.y) <= CLICK_SLOP &&
			last.of === laid
		) {
			onOpen?.(last.node);
			return;
		}
		const node = nodeAt(cx, cy);
		if (node !== null) clicked = { of: laid, node, x: e.clientX, y: e.clientY, at: e.timeStamp };
		picked = node === null ? null : { x: cx, y: cy };
		onPick?.(node);
	}

	function onPointerLeave(): void {
		if (hoverRaf !== null) {
			hoverRaf();
			hoverRaf = null;
		}
		pendingHover = null;
		hovered = null;
	}

	function onPointerCancel(): void {
		drag = null;
	}

	function onWheel(e: WheelEvent): void {
		e.preventDefault();
		ease.stop();
		const [cx, cy] = localCss(e);
		const [dx, dy] = screenToData(cx, cy);
		const next = clampScale(scale * Math.exp(-e.deltaY * 0.001));
		const resW = width * dpr;
		const resH = height * dpr;
		scale = next;
		fitted = false;
		center = [dx - (cx * dpr - resW * 0.5) / next, dy - (cy * dpr - resH * 0.5) / next];
	}

	$effect(() => () => {
		hoverRaf?.();
	});
</script>

<!-- The canvas stays while there is no device, so Try again (or another canvas's) sets it up on the one that comes.
     Its position is inline as well as a utility class: laid out where the app's stylesheet does not apply (a popped-out
     window before its copied stylesheets load), a canvas in flow would size the box its own size is measured from, and
     grow with it each frame. -->
<canvas
	bind:this={gpuCanvas}
	data-testid="graph-canvas"
	class="absolute inset-0 block touch-none"
	style:position="absolute"
	style:width="{width}px"
	style:height="{height}px"
	data-ready={drawnOnce && !viewTransitions.running ? 'true' : 'false'}
	style:cursor={hovered === null ? 'grab' : 'pointer'}
	onpointerdown={onPointerDown}
	oncontextmenu={onContextMenu}
	onpointermove={onPointerMove}
	onpointerup={onPointerUp}
	onpointerleave={onPointerLeave}
	onpointercancel={onPointerCancel}
	onwheel={onWheel}
></canvas>
{#if meter}
	<!-- Top right: the panels lay their legend and their controls along the bottom. -->
	<PerfReadout {meter} class="absolute top-2 right-2 z-20" />
{/if}
{#if !gpuError}<ZoomControls target={zoom} keys={false} />{/if}
{#if gpuError}
	<div
		class="bg-background absolute inset-0 z-30 grid place-items-center p-6 text-center text-sm"
		role="alert"
	>
		<div class="flex flex-col items-center gap-2">
			<p class="text-destructive">{gpuError} — the graph view needs WebGPU.</p>
			<Button variant="secondary" size="sm" onclick={() => surface?.retry()}>Try again</Button>
		</div>
	</div>
{/if}
