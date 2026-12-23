<script lang="ts">
	/**
	 * gpu-graph — a self-contained WebGPU node-link renderer for the graphs the panels lay out
	 * (`./force-layout.ts`), a surface on the app's one device (`#lib/gpu/core`): the camera and the pointer are the
	 * atlas's too (`#lib/gpu/map-camera.svelte.ts`, `map-pointer.svelte.ts`), and a frame is one pass that draws, in this
	 * order, the edges (instanced ribbons, thicker by weight and fainter by length, the lit ones over the rest; an
	 * arrowhead on each that is long enough for one, of a graph of many edges at rest only from HEADS_FROM on), their
	 * names, the nodes (instanced discs sized by their degree), their types' icons, and their names. The edges and the
	 * nodes are `./graph-layer.ts`'s to draw, and the names and icons `./graph-writing.ts`'s to set.
	 *
	 * What is written, and what is not (`./graph-names.ts`): at most NODE_NAMES node names and EDGE_NAMES relationship
	 * names a frame, none over another; ICONS icons, in nodes drawn at ICON_FROM px or more. A hovered node is ringed
	 * and named, its neighbours and their edges lit and the rest dimmed; the selected one is ringed in the accent and
	 * its neighbours always named (`./graph-look.ts`). An edge the pointer rests on is lit and its two ends named, and what
	 * it says stands in a card beside the pointer (`reading`).
	 *
	 * Hover and pick are a CPU search for the nearest node, then for the nearest edge (cheap at this scale, no grid):
	 *   • onPick(index | null, at) — a click, at a place of the layout
	 *   • onOpen(index)        — a second click on the same node, wherever the graph has moved it to meanwhile
	 *   • onMove(index, by)    — a node dragged and let go, this far; what goes with it (`hanging`) is drawn along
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
	import { untrack, type Snippet } from 'svelte';
	import { on } from 'svelte/events';
	import { ownWindow } from '#lib/element-size.ts';
	import { eased, type Camera } from '#lib/gpu/camera-ease.ts';
	import { d } from '#lib/gpu/core/shaders.ts';
	import { Surface } from '#lib/gpu/core/surface.ts';
	import { INSIDE, MapCamera, type Extent } from '#lib/gpu/map-camera.svelte.ts';
	import { MapPointer, SLOP, type MapDrag, type Spot } from '#lib/gpu/map-pointer.svelte.ts';
	import { boxesOver } from '#lib/gpu/over-canvas.ts';
	import type { graphDrawn } from '#lib/gpu/core/test-hooks.ts';
	import { perfMeter } from '#lib/gpu/perf.ts';
	import PerfReadout from '#lib/gpu/PerfReadout.svelte';
	import PointerCard from '#lib/gpu/PointerCard.svelte';
	import { RASTER_BYTES } from '#lib/gpu/text/text-atlas.ts';
	import { TextLayer } from '#lib/gpu/text/text-layer.ts';
	import { themeRgba } from '#lib/gpu/theme-colours.svelte.ts';
	import { viewTransitions } from '#lib/view-transition.svelte.ts';
	import ZoomControls from '#lib/media/image/ZoomControls.svelte';
	import { FOOT, type LaidOut } from './force-layout.ts';
	import { GraphLayer, type Places } from './graph-layer.ts';
	import {
		Adjacency,
		EDGE,
		edgeShares,
		edgeWidths,
		litShare,
		lookOf,
		namedAtRest,
		NODE,
		type Look,
	} from './graph-look.ts';
	import { EDGE_NAMES, NAME_PX, NODE_NAMES, shortName, type GraphOnCanvas } from './graph-names.ts';
	import type { Place } from './graph-parts.ts';
	import { ICONS, writeGraph } from './graph-writing.ts';
	import { cameraOnRoute } from './route-camera.ts';
	import type { TypeIconName } from './type-icons.ts';

	let {
		laid,
		names,
		icons = null,
		relations,
		weights,
		nodeRgb,
		shown = null,
		fitBounds,
		only = null,
		width,
		height,
		onPick,
		onOpen,
		onMove,
		hanging,
		onMenu,
		onfit,
		markerIndex = null,
		cursor = null,
		along = null,
		reading,
		foot,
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
		fitBounds: Extent; // data extent; swap identity to refit
		/** The node the graph is narrowed to, with its neighbours. */
		only?: string | null;
		width: number; // css px
		height: number; // css px
		onPick?: (index: number | null, at: Place) => void;
		onOpen?: (index: number) => void;
		onMove?: (index: number, by: Place) => void;
		/** The nodes that go where one goes. */
		hanging?: (index: number) => readonly number[];
		onMenu?: (index: number, x: number, y: number) => void;
		/** The reader asked for a fit: the graph may be laid out again first, for the shape the canvas has now. */
		onfit?: () => void;
		markerIndex?: number | null; // the selected node, ringed
		cursor?: number | null;
		/** A path followed, by its nodes in order. */
		along?: readonly number[] | null;
		/** What an edge says, in a card beside the pointer that rests on it. */
		reading?: Snippet<[edge: number]>;
		/** What stands along the foot of the canvas, beside its zoom. */
		foot?: Snippet;
	} = $props();

	/** How far out of the fit, and into it, the camera goes. */
	const ZOOM_OUT = 8;
	const ZOOM_IN = 40;
	const camera: MapCamera = new MapCamera({
		canvas: () => gpuCanvas,
		size: () => ({ width, height }),
		seen: () => drawnOnce,
		clamp: (scale) =>
			Math.max(camera.fitScale / ZOOM_OUT, Math.min(camera.fitScale * ZOOM_IN, scale)),
		fit: () => {
			onfit?.();
			fit(true);
		},
	});
	function ratioChanged(next: number): void {
		camera.rescale(next);
		text?.rescale(next);
		requestDraw();
	}
	/** How far past a node's rim the pointer still finds it, and how far from an edge's middle line, CSS px. */
	const PICK_PAST = 8;
	const EDGE_PAST = 6;
	/** How long the pointer rests on an edge before it is read, ms: one it only crosses changes nothing. */
	const REST_MS = 120;
	/** The share of its colour a dimmed node or edge keeps. */
	const DIMMED = 0.2;
	/** The opacity of an edge at rest between two nodes side by side: found at a glance, and quieter than the nodes. */
	const EDGE_ALPHA = 0.5;
	/** The most edges whose arrowheads are all drawn at the fit, and the zoom, in fits, from which any graph's are: in a
	 *  crowd they pile up round the best connected nodes and say nothing. */
	const HEADS = 60;
	const HEADS_FROM = 1.6;
	/** The closest a fit comes, CSS px to a unit of the layout: a graph of a few nodes is not blown up to fill a wall. */
	const FIT_CLOSEST = 1.5;
	/** The room a graph narrowed to a few leaves at the canvas's head, CSS px. */
	const HEAD = 48;

	/** The performance readout's meter, only while `perf=1` is on (`#lib/gpu/perf.ts`); null costs a check a frame. */
	const meter = perfMeter('graph');
	$effect(() => () => meter?.dispose());

	let gpuCanvas = $state<HTMLCanvasElement | null>(null);
	let gpuError = $state<string | null>(null);
	/** Whether the graph has drawn on the device it holds: with no page transition covering it, it takes the pointer
	 *  (`data-ready`, as the atlas's canvas has it). */
	let drawnOnce = $state(false);

	/** The node under the pointer. */
	let hovered = $state<number | null>(null);
	/** The edge the pointer rests on, read in a card beside it, and where on it the pointer is, CSS px. */
	let rested = $state<number | null>(null);
	let readAt = $state.raw<Spot>({ x: 0, y: 0 });
	/** Where each node is drawn now, data units: its place, or on its way there. */
	let at: Places = { x: new Float32Array(0), y: new Float32Array(0) };
	let growing: (() => void) | null = null;
	/** Where the last pick was made: the graph it opens starts from there. */
	let picked: Spot | null = null;

	// What draws it (plain refs; not reactive): none while there is no device.
	let surface: Surface | null = null;
	let layer: GraphLayer | null = null;
	let text: TextLayer | null = null;
	/** Whether the camera was fitted on a first device: one set up after a loss keeps the reader's. */
	let opened = false;

	let lastLaid: LaidOut | null = null;
	let lastWeights: ArrayLike<number> | null = null;
	let lastRgb: Uint8Array | null = null;
	let lastLook: Look | null = null;
	let lastFit: Extent | null = null;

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
			edge: rested !== null && rested < edgeCount ? rested : null,
			along,
			selected:
				markerIndex !== null && markerIndex >= 0 && markerIndex < nodeCount ? markerIndex : null,
		}),
	);

	/** Told what each frame drew, in a build for the browser suite or for development only. */
	let told: typeof graphDrawn | undefined;
	if (import.meta.env.DEV || import.meta.env.MODE === 'e2e') {
		void import('#lib/gpu/core/test-hooks.ts').then((hooks) => {
			told = hooks.graphDrawn;
			requestDraw();
		});
	}

	/** Run `work`'s uploads, made outside a frame, as this canvas's own (`#lib/gpu/frame.ts`). */
	function upload(work: () => void): void {
		if (surface) surface.uploading(work);
	}

	const widths = $derived(edgeWidths(edgeCount, weights));
	const shares = $derived(edgeShares(laid.edges, laid.x, laid.y));
	const plain = $derived(namedAtRest(shares));

	const litCount = $derived(look.edges.reduce((sum, as) => sum + (as === EDGE.lit ? 1 : 0), 0));
	/** The edges in the order they are drawn: the lit ones last, so nothing at rest crosses them. */
	const drawnEdges = $derived.by((): number[] => {
		const all = Array.from(look.edges, (_, e) => e);
		const isLit = (e: number): boolean => look.edges[e] === EDGE.lit;
		return [...all.filter((e) => !isLit(e)), ...all.filter(isLit)];
	});

	function setNodes(): void {
		layer?.setNodes(at, laid.size);
	}
	function setEdges(): void {
		const { edges, size } = laid;
		layer?.setEdges({ order: drawnEdges, edges, places: at, size, widths, shares });
	}
	function setLook(): void {
		layer?.setLook(look, drawnEdges);
	}

	/** Draw every node in its place. */
	function settleNodes(): void {
		growing?.();
		growing = null;
		at = { x: laid.x, y: laid.y };
	}

	/** Take the nodes of a graph changed in place to their places from where they are drawn, those `was` did not hold from
	 *  the node they grow out of; another graph's are there. */
	function growNodes(was: LaidOut | null): void {
		const drawn = at;
		settleNodes();
		const [grown, to] = [laid.from, { x: laid.x, y: laid.y }];
		const node = gpuCanvas;
		if (grown === undefined || was === null || node === null || !drawnOnce) return;
		const from = { x: grown.x.slice(), y: grown.y.slice() };
		for (const [id, i] of laid.idToIdx) {
			const held = was.idToIdx.get(id);
			if (held === undefined) continue;
			from.x[i] = drawn.x[held]!;
			from.y[i] = drawn.y[held]!;
		}
		if (from.x.every((x, i) => x === to.x[i] && from.y[i] === to.y[i])) return;
		at = { x: from.x.slice(), y: from.y.slice() };
		growing = eased(node, (t) => {
			for (let i = 0; i < to.x.length; i++) {
				at.x[i] = from.x[i]! + (to.x[i]! - from.x[i]!) * t;
				at.y[i] = from.y[i]! + (to.y[i]! - from.y[i]!) * t;
			}
			if (t === 1) {
				settleNodes();
				// Another node may have come to stand under the pointer, or none.
				pointer.again();
			}
			placesDrawn();
		});
	}

	/** Draw the nodes where they are now, and the edges between them. */
	function placesDrawn(): void {
		upload(() => {
			setNodes();
			setEdges();
		});
		requestDraw();
	}

	/** Where node `i` is drawn, in the page's own pixels: what a menu opened by a key stands at. */
	export function clientPlace(i: number): Spot | null {
		const rect = gpuCanvas?.getBoundingClientRect();
		if (!rect || at.x[i] === undefined) return null;
		return { x: rect.left + camera.left(at.x[i]!), y: rect.top + camera.top(at.y[i]!) };
	}

	/** How much of the layout a CSS pixel spans. */
	export const unit = (): number => camera.ratio / camera.scale;

	/** The camera that fits the graph above the canvas's foot, and one narrowed to a few under the line that says so. */
	const fitCamera = (): Camera =>
		camera.around(
			fitBounds,
			{ top: only === null ? 0 : HEAD, bottom: FOOT },
			{ closest: FIT_CLOSEST },
		);

	/** `from`, or the nearest camera to it that shows `nodes` whole with their names, no further out than `furthest`. */
	function showing(from: Camera, nodes: readonly number[], furthest: number): Camera {
		const writing = text;
		if (!writing || nodes.some((i) => laid.x[i] === undefined)) return from;
		const grow = growthAt(from.scale);
		const whole = nodes.map((i) => ({
			x: laid.x[i]!,
			y: laid.y[i]!,
			radius: (laid.size[i]! * grow) / 2,
			name: writing.measure(shortName(names[i] ?? ''), NAME_PX),
		}));
		const { ratio } = camera;
		const view = { width, height, ratio, furthest, overlays: boxesOver(gpuCanvas) };
		return cameraOnRoute(from, whole, view) ?? from;
	}
	/** `from`, or the nearest to it that shows the path followed. */
	const withRoute = (from: Camera): Camera =>
		showing(from, along ?? [], camera.fitScale / ZOOM_OUT);

	/** Fit at once, or eased from where the camera is (or from `from`). */
	function fit(eased = false, from?: Camera): void {
		const whole = fitCamera();
		camera.fitScale = whole.scale;
		camera.moved = false;
		const to = withRoute(whole);
		if (eased) camera.ease(to, from);
		else camera.jump(to);
	}

	function requestDraw(): void {
		surface?.requestFrame();
	}

	/** How much larger than their own size nodes are drawn: they grow with the zoom, but slower than the space between
	 *  them, so a closer look spreads them apart. */
	const growthAt = (scale: number): number =>
		Math.min(1.9, Math.max(0.5, Math.sqrt(scale / camera.ratio)));

	/** The nodes and edges as this camera shows them, the nodes `grow` times their size. */
	function onCanvas(grow: number): GraphOnCanvas {
		return {
			width,
			height,
			x: at.x.map((x) => camera.left(x)),
			y: at.y.map((y) => camera.top(y)),
			diameter: laid.size.map((across) => across * grow),
			edges: laid.edges,
			overlays: boxesOver(gpuCanvas),
		};
	}

	/** Whether an edge at rest carries its arrowhead at this zoom. */
	const headed = (): boolean => edgeCount <= HEADS || camera.zoom.scale >= HEADS_FROM;

	/** How many edges carry an arrowhead, as the shader decides it. */
	function arrowsAt(grow: number): number {
		let drawn = 0;
		for (let e = 0; e < edgeCount; e++) {
			if (!headed() && look.edges[e] !== EDGE.lit) continue;
			const [a, b] = [laid.edges[e * 2]!, laid.edges[e * 2 + 1]!];
			const apart = Math.hypot(at.x[b]! - at.x[a]!, at.y[b]! - at.y[a]!) / unit();
			const open = apart - ((laid.size[a]! + laid.size[b]!) / 2) * grow - 2;
			if (open > 2.5 * (5 + 2.2 * widths[e]!)) drawn += 1;
		}
		return drawn;
	}

	function draw(): void {
		const [canvas, graph, writing] = [surface, layer, text];
		if (!canvas || !graph || !writing) {
			// Nothing can be drawn: the ask this frame answered is not left to stretch a later frame's wait.
			meter?.withdraw();
			return;
		}
		meter?.begin();
		canvas.resize(width, height, camera.ratio);
		const grow = growthAt(camera.scale);
		const colour = (token: string, fallback: string, alpha = 1) =>
			d.vec4f(...themeRgba(token, fallback, alpha));
		graph.setFrame({
			center: d.vec2f(...camera.center),
			scale: camera.scale,
			ratio: camera.ratio,
			grow,
			dimmed: DIMMED,
			heads: headed() ? 1 : 0,
			edge: colour('--muted-foreground', '#888888', EDGE_ALPHA),
			lit: colour('--primary', '#6a7fd4', litShare(litCount)),
			page: colour('--card', '#000000'),
			ink: colour('--foreground', '#dddddd'),
		});
		const wrote = writeGraph(writing, {
			on: onCanvas(grow),
			ratio: camera.ratio,
			zoom: camera.zoom.scale,
			look,
			ranked,
			degree: laid.degree,
			plain,
			names,
			relations,
			icons,
			rgb: nodeRgb,
		});
		const under = wrote.relations.length;

		let calls = 0;
		canvas.render(themeRgba('--card', '#000000'), (pass) => {
			calls += graph.drawEdges(pass);
			writing.draw(pass, 0, under);
			calls += graph.drawNodes(pass);
			writing.draw(pass, under);
			calls += (under > 0 ? 1 : 0) + (writing.count > under ? 1 : 0);
		});
		drawnOnce = true;
		if (meter) {
			meter.count('nodes', nodeCount);
			meter.count('edges', edgeCount);
			meter.count('names', wrote.names.length);
			meter.count('names budget', NODE_NAMES);
			meter.count('relationship names', under);
			meter.count('relationship names budget', EDGE_NAMES);
			meter.count('icons', wrote.icons);
			meter.count('icons budget', ICONS);
			meter.count('text MiB', RASTER_BYTES / 2 ** 20);
			meter.calls(calls);
		}
		told?.(
			{
				nodes: nodeCount,
				edges: edgeCount,
				arrows: arrowsAt(grow),
				icons: wrote.icons,
				names: wrote.names.map(({ text: name }) => name),
				boxes: wrote.names.map(({ x, y, width: w, height: h }) => [x - w / 2, y - h / 2, w, h]),
				relations: wrote.relations,
				dimmed: look.nodes.reduce((sum, v) => sum + (v === NODE.dimmed ? 1 : 0), 0),
				lit: litCount,
				zoom: camera.zoom.scale,
				places: Array.from(at.x, (x, i) => [camera.left(x), camera.top(at.y[i]!)]),
			},
			() => {
				const place = gpuCanvas?.parentElement;
				const filled = place?.clientWidth === width && place.clientHeight === height;
				return filled && canvas.idle && !camera.easing && growing === null;
			},
		);
	}

	/** The node at a css-px point: the nearest whose rim is within PICK_PAST of it, else null. */
	function nodeAt(cssX: number, cssY: number): number | null {
		const grow = growthAt(camera.scale);
		let best: number | null = null;
		let nearest = PICK_PAST;
		for (let i = 0; i < nodeCount; i++) {
			const away = Math.hypot(camera.left(at.x[i]!) - cssX, camera.top(at.y[i]!) - cssY);
			const past = away - (laid.size[i]! * grow) / 2;
			if (past < nearest) {
				nearest = past;
				best = i;
			}
		}
		return best;
	}

	/** The edge at a css-px point: the nearest within EDGE_PAST of it, none that is dimmed, else null. */
	function edgeAt(cssX: number, cssY: number): number | null {
		const [px, py] = camera.dataAt(cssX, cssY);
		let best: number | null = null;
		let nearest = EDGE_PAST * unit();
		for (let e = 0; e < edgeCount; e++) {
			if (look.edges[e] === EDGE.dimmed) continue;
			// Two that run both ways lie on one line: measured alike, the first of them is always the one found.
			const ends = [laid.edges[e * 2]!, laid.edges[e * 2 + 1]!] as const;
			const [a, b] = [Math.min(...ends), Math.max(...ends)];
			const [ax, ay] = [at.x[a]!, at.y[a]!];
			const [dx, dy] = [at.x[b]! - ax, at.y[b]! - ay];
			const t = ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy || 1);
			const along = Math.max(0, Math.min(1, t));
			const away = Math.hypot(px - ax - dx * along, py - ay - dy * along);
			if (away < nearest) {
				nearest = away;
				best = e;
			}
		}
		return best;
	}

	/** Let go of what draws it: a loss took it along with its device, and an unmount releases it (`release`). */
	function drop(release: boolean): void {
		if (release) {
			layer?.destroy();
			text?.destroy();
		}
		layer = null;
		text = null;
		drawnOnce = false;
	}

	$effect(() => {
		const canvas = gpuCanvas;
		if (!canvas) return;
		const opening = Surface.open(canvas, {
			ratioChanged,
			meter,
			draw,
			refused: (reason) => (gpuError = reason),
			// Set up at open and again on the device made after a loss, from what the props hold.
			ready: (made) => {
				gpuError = null;
				layer = new GraphLayer(made);
				text = new TextLayer(made, camera.ratio, requestDraw);
				settleNodes();
				upload(() => {
					setNodes();
					layer?.setColours(nodeRgb);
					setEdges();
					setLook();
				});
				lastLaid = laid;
				lastWeights = weights;
				lastRgb = nodeRgb;
				lastLook = look;
				lastFit = fitBounds;
				lastOnly = only;
				brought = marked;
				if (!opened) fit();
				opened = true;
			},
			lost: () => drop(false),
		});
		camera.ratio = opening.ratio;
		surface = opening;
		return () => {
			camera.stop();
			pointer.stop();
			growing?.();
			drop(true);
			opening.close();
			surface = null;
			opened = false;
		};
	});

	// Another graph, or the same one's weights, colours or looks: what changed is written again.
	$effect(() => {
		// Each is read here, before anything else is asked, so the effect follows every one from its first run.
		const now = { laid, weights, nodeRgb, look };
		if (!layer) return;
		const graph = now.laid !== lastLaid;
		const changed = {
			graph,
			edges: graph || now.weights !== lastWeights,
			colour: graph || now.nodeRgb !== lastRgb,
			look: graph || now.look !== lastLook,
		};
		if (graph) growNodes(lastLaid);
		[lastLaid, lastWeights, lastRgb, lastLook] = [now.laid, now.weights, now.nodeRgb, now.look];
		upload(() => {
			if (changed.graph) setNodes();
			if (changed.colour) layer?.setColours(nodeRgb);
			if (changed.edges || changed.look) setEdges();
			if (changed.look) setLook();
		});
		requestDraw();
	});

	/** What the graph drawn last was narrowed to, and the reader's own camera from before it was, in CSS px. */
	let lastOnly: string | null = null;
	let whole: { x: number; y: number; scale: number; moved: boolean } | null = null;

	// The parent swaps the fitBounds object with another graph: the camera is fitted to it. Where the reader picked the
	// node it is around, it starts with that node under the pointer and eases from there, so the eye never loses it.
	$effect(() => {
		void fitBounds;
		if (!layer || fitBounds === lastFit) return;
		lastFit = fitBounds;
		untrack(() => {
			leaveEdge();
			const spot = picked;
			picked = null;
			const [narrowed, turned, was] = [lastOnly !== null, only !== lastOnly, whole];
			lastOnly = only;
			if (laid.from !== undefined) {
				// Changed in place, so the nodes that were there are drawn where they were, under the pointer too.
				const over = pointer.at;
				hovered = over && nodeAt(over.x, over.y);
				let from = camera.heading;
				if (turned && only !== null) {
					// Narrowed to a few, which are fitted.
					if (!narrowed) whole = { ...from, scale: from.scale / camera.ratio, moved: camera.moved };
					return fit(true);
				}
				if (turned) {
					// Mounted since it was narrowed, it holds no view of the reader's to go back to.
					if (was === null) return fit(true);
					from = { x: was.x, y: was.y, scale: was.scale * camera.ratio };
					camera.moved = was.moved;
					whole = null;
				}
				// The reader's camera stays, or is theirs again, unless it leaves out what the change is there to show.
				camera.fitScale = fitCamera().scale;
				const to = showing(from, laid.sight ?? [], Math.min(from.scale, camera.fitScale));
				if (to === from && !turned) return;
				if (camera.moved) camera.ease(to);
				else fit(true);
				return;
			}
			hovered = whole = null;
			if (spot === null || markerIndex === null || laid.x[markerIndex] === undefined) return fit();
			const { scale } = fitCamera();
			fit(true, {
				x: laid.x[markerIndex]! - ((spot.x - width / 2) * camera.ratio) / scale,
				y: laid.y[markerIndex]! - ((spot.y - height / 2) * camera.ratio) / scale,
				scale,
			});
		});
		requestDraw();
	});

	/** The node selected, by its id, and the one the camera has taken account of. */
	const marked = $derived(
		markerIndex === null ? null : ([...laid.idToIdx.keys()][markerIndex] ?? null),
	);
	let brought: string | null = null;

	/** Where node `i` stands in the layout. */
	const standing = (i: number | null): Spot | null =>
		i === null || i >= nodeCount ? null : { x: laid.x[i]!, y: laid.y[i]! };

	// The node the keys are on is brought into view wherever it goes, and one just selected (a neighbour in the detail) from
	// wherever it is. One selected before is the reader's to drag, or to leave behind.
	$effect(() => {
		const place = standing(cursor ?? (marked === brought ? null : markerIndex));
		if (!layer) return;
		brought = marked;
		if (place) untrack(() => camera.bring(place));
	});

	// The canvas resized: a camera at its fit goes to the new one, and the reader's own stays, every node where it was; but
	// the one selected, or that the keys are on, is not left behind the detail that opened beside the graph.
	let seen = { width: 0, height: 0 };
	$effect(() => {
		const size = { width, height };
		const was = seen;
		seen = size;
		if (!layer) return;
		untrack(() => {
			if (camera.moved) return camera.hold(was, standing(cursor ?? markerIndex));
			const whole = fitCamera();
			camera.fitScale = whole.scale;
			camera.follow(withRoute(whole), was);
		});
	});

	// A path followed is read whole (`./route-camera.ts`): chosen in the list, the one followed already too, or the canvas
	// made another size by the list opening, it is brought into view with its names from wherever the camera is, or is on
	// its way to.
	$effect(() => {
		void width;
		void height;
		if (!layer || along === null || along.some((i) => laid.x[i] === undefined)) return;
		untrack(() => {
			const heading = camera.heading;
			const to = withRoute(heading);
			if (to !== heading) camera.ease(to);
		});
	});

	$effect(() => {
		void camera.now;
		void width;
		void height;
		void names;
		void icons;
		void relations;
		void appearance.resolved;
		if (layer) requestDraw();
	});

	// The camera at rest somewhere else: the pointer rests on something else too.
	$effect(() => {
		void camera.now;
		void width;
		void height;
		untrack(() => {
			if (!camera.easing) pointer.again();
		});
	});

	// ── pointer gestures: a drag moves the node it began on, or the map; a click picks ──────────────
	const panning: MapDrag = { move: (_, by) => camera.pan(by.x, by.y) };
	const pointer = new MapPointer({
		canvas: () => gpuCanvas,
		hover: (at) => {
			hovered = at && nodeAt(at.x, at.y);
			const edge = at !== null && hovered === null && reading ? edgeAt(at.x, at.y) : null;
			if (at === null || edge === null) return leaveEdge();
			readAt = at;
			if (edge === onEdge) return;
			leaveEdge();
			onEdge = edge;
			resting = setTimeout(() => (rested = edge), REST_MS);
		},
		press: (at, e) => {
			if (e.button !== 0) return null;
			camera.stop();
			leaveEdge();
			const node = onMove ? nodeAt(at.x, at.y) : null;
			return node === null ? panning : carrying(node, at);
		},
		click,
	});

	/** Carry `node` with the pointer, and what goes with it, no further than the canvas's edge. */
	function carrying(node: number, from: Spot): MapDrag {
		const of = laid;
		const carried = [node, ...(hanging?.(node) ?? [])];
		const taken = camera.dataAt(from.x, from.y);
		const within = (place: number, size: number): number =>
			Math.max(INSIDE, Math.min(size - INSIDE, place));
		let by: Place = [0, 0];
		const put = (next: Place): void => {
			settleNodes();
			by = next;
			at = { x: laid.x.slice(), y: laid.y.slice() };
			for (const i of carried) {
				at.x[i]! += by[0];
				at.y[i]! += by[1];
			}
			placesDrawn();
		};
		return {
			move: (to) => {
				if (laid !== of) return;
				hovered = node;
				const [x, y] = [laid.x[node]!, laid.y[node]!];
				const [toX, toY] = camera.dataAt(to.x, to.y);
				const [heldX, heldY] = camera.dataAt(
					within(camera.left(x + toX - taken[0]), width),
					within(camera.top(y + toY - taken[1]), height),
				);
				put([heldX - x, heldY - y]);
			},
			drop: () => {
				if (laid === of) onMove?.(node, by);
			},
			cancel: () => {
				if (laid === of) put([0, 0]);
			},
		};
	}

	/** The edge the pointer is on, before it is read and while it is. */
	let onEdge: number | null = null;
	let resting: ReturnType<typeof setTimeout> | undefined;
	function leaveEdge(): void {
		clearTimeout(resting);
		onEdge = null;
		rested = null;
	}
	$effect(() => leaveEdge);

	/** The last click: another one this soon, this near, is of the same node, though the graph may have moved under it, or
	 *  the detail that the first opened stand over it. */
	let clicked: { of: LaidOut; node: number; x: number; y: number; at: number } | null = null;
	const TWICE_MS = 400;

	/** The node clicked last, where `e` is a second press of it; null where it is none. */
	const twice = (e: MouseEvent): number | null =>
		clicked !== null &&
		e.timeStamp - clicked.at < TWICE_MS &&
		Math.hypot(e.clientX - clicked.x, e.clientY - clicked.y) <= SLOP &&
		clicked.of === laid
			? clicked.node
			: null;

	/** Open the node clicked last where `e` clicks it a second time: whether it does. */
	function opens(e: MouseEvent): boolean {
		const node = twice(e);
		clicked = null;
		if (node === null) return false;
		onOpen?.(node);
		return true;
	}
	// The second press on what the first one opened there is the graph's: it selects no words of it, and its click presses
	// nothing of it.
	$effect(() => {
		const canvas = gpuCanvas;
		if (!canvas) return;
		const offs = [
			on(
				ownWindow(canvas),
				'mousedown',
				(e) => {
					if (e.target !== canvas && twice(e) !== null) e.preventDefault();
				},
				{ capture: true },
			),
			on(
				ownWindow(canvas),
				'click',
				(e) => {
					if (e.target === canvas || !opens(e)) return;
					e.preventDefault();
					e.stopPropagation();
				},
				{ capture: true },
			),
		];
		return () => offs.forEach((off) => off());
	});

	function click(at: Spot, e: PointerEvent): void {
		if (opens(e)) return;
		const node = nodeAt(at.x, at.y);
		if (node !== null) clicked = { of: laid, node, x: e.clientX, y: e.clientY, at: e.timeStamp };
		picked = node === null ? null : at;
		onPick?.(node, camera.dataAt(at.x, at.y));
	}

	function onContextMenu(e: MouseEvent): void {
		const { x, y } = pointer.spot(e);
		const node = nodeAt(x, y);
		if (node === null || !onMenu) return;
		e.preventDefault();
		onMenu(node, e.clientX, e.clientY);
	}

	function onWheel(e: WheelEvent): void {
		e.preventDefault();
		leaveEdge();
		camera.wheel(e.deltaY, pointer.spot(e));
	}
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
	style:cursor={pointer.dragging ? 'grabbing' : hovered === null ? 'grab' : 'pointer'}
	onpointerdown={pointer.down}
	oncontextmenu={onContextMenu}
	onpointermove={pointer.move}
	onpointerup={pointer.up}
	onpointerleave={pointer.leave}
	onpointercancel={pointer.cancel}
	onwheel={onWheel}
></canvas>
{#if reading && rested !== null && rested < edgeCount}
	{@const [a, b] = laid.edges.subarray(rested * 2, rested * 2 + 2)}
	<PointerCard
		{...readAt}
		within={{ width, height }}
		along={[laid.x[b!]! - laid.x[a!]!, laid.y[b!]! - laid.y[a!]!]}
		data-testid="graph-card"
	>
		{@render reading(rested)}
	</PointerCard>
{/if}
{#if meter}
	<!-- Top right: the panels lay their legend and their controls along the bottom. -->
	<PerfReadout {meter} class="absolute top-2 right-2 z-20" />
{/if}
{#if !gpuError}
	<div
		class="pointer-events-none absolute right-2 bottom-2 left-2 z-10 flex items-end justify-end gap-2"
	>
		{@render foot?.()}
		<ZoomControls target={camera.zoom} keys={false} class="static shrink-0" />
	</div>
{/if}
{#if gpuError}
	<div
		class="bg-card absolute inset-0 z-30 grid place-items-center p-6 text-center text-sm"
		role="alert"
	>
		<div class="flex flex-col items-center gap-2">
			<p class="text-destructive">{gpuError} — the graph view needs WebGPU.</p>
			<Button variant="secondary" size="sm" onclick={() => surface?.retry()}>Try again</Button>
		</div>
	</div>
{/if}
