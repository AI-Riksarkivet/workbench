<script lang="ts" module>
	import { d, tgpu } from 'typegpu';

	/** The uniforms both pipelines read; their layout is the schema's. */
	const Uniforms = d.struct({
		center: d.vec2f,
		scale: d.f32,
		lineWidth: d.f32, // device px
		resolution: d.vec2f,
		edgeAlpha: d.f32, // 0..1
		dimmed: d.f32, // 0..1
		edgeRgb: d.vec3f,
	});

	/** An edge: its two ends in data coords (ax, ay, bx, by). */
	const edgeLayout = tgpu.vertexLayout(d.arrayOf(d.vec4f), 'instance');
	// A node's attributes, each in a buffer of its own so each is re-uploaded alone.
	const positionLayout = tgpu.vertexLayout(d.arrayOf(d.vec2f), 'instance');
	/** Diameter, device px. */
	const sizeLayout = tgpu.vertexLayout(d.arrayOf(d.f32), 'instance');
	/** The category RGB (alpha byte unused). */
	const colourLayout = tgpu.vertexLayout(d.disarrayOf(d.unorm8x4), 'instance');
	/** The state enum in `.x`, its one byte padded to the four a vertex attribute takes. */
	const stateLayout = tgpu.vertexLayout(d.disarrayOf(d.uint8x4), 'instance');
</script>

<script lang="ts">
	import { untrack } from 'svelte';
	import type { TgpuRenderPipeline, TgpuRoot, TgpuUniform } from 'typegpu';
	import LoadFailure from '#lib/shell/load-failure.svelte';
	import {
		acquireGpuCanvas,
		vertexBufferFor,
		writeVertices,
		type VertexBuffer,
	} from '#lib/gpu/webgpu.ts';
	import { perfMeter } from '#lib/gpu/perf.ts';
	import PerfReadout from '#lib/gpu/PerfReadout.svelte';
	/**
	 * gpu-graph — a self-contained WebGPU node-link renderer for the KG explorer.
	 *
	 * A sibling of atlas/gpu-scatter, also drawn through TypeGPU: same device/context init, data-space pan +
	 * cursor-anchored wheel zoom, coalesced rAF redraw, and instanced-quad node
	 * sprites. Two differences make it a graph renderer:
	 *   1. positions arrive as plain Float32Array (node counts are small, ≤ ~2000),
	 *      and they MUTATE IN PLACE during the d3-force ticks — so the parent bumps
	 *      `layoutVersion` each tick as the re-upload signal (buffer identity is
	 *      stable; only the contents change);
	 *   2. an EDGE pipeline (instanced thin quads, one instance per edge) is drawn
	 *      BENEATH the nodes — each instance expands the A→B segment into a 2 px
	 *      ribbon in screen space.
	 *
	 * Hover/pick are a CPU nearest-node search (cheap at this scale, no grid):
	 *   • onHover(index | null, clientX, clientY) — rAF-throttled
	 *   • onPick(index | null)                    — a drag-free click
	 * Hidden nodes (state 3) are skipped in both render and picking.
	 */

	type FitBounds = { minX: number; minY: number; maxX: number; maxY: number };

	let {
		nodesX,
		nodesY,
		layoutVersion,
		nodeRgb,
		nodeSize,
		nodeState,
		edges,
		edgeAlpha = 90,
		fitBounds,
		width,
		height,
		background,
		onHover,
		onPick,
		markerIndex = null,
	}: {
		nodesX: Float32Array; // data-space X per node
		nodesY: Float32Array; // data-space Y per node
		layoutVersion: number; // bump to re-upload positions (they mutate in place)
		nodeRgb: Uint8Array; // 3 bytes/node, category hue
		nodeSize: Float32Array; // device-px diameter per node
		nodeState: Uint8Array; // 0 normal / 2 dimmed / 3 hidden
		edges: Uint32Array; // flat node-index pairs [a0,b0,a1,b1,...]
		edgeAlpha?: number; // 0..255
		fitBounds: FitBounds; // data extent; swap identity to refit
		width: number; // css px
		height: number; // css px
		background: string; // css hex
		onHover?: (index: number | null, clientX: number, clientY: number) => void;
		onPick?: (index: number | null) => void;
		markerIndex?: number | null; // node index to ring-highlight
	} = $props();

	const dpr = Math.min(globalThis.devicePixelRatio ?? 1, 1.5);
	const PICK_RADIUS = 14; // css px — nearest-node hit radius
	const DIMMED_ALPHA = 0.16;
	const EDGE_RGB: [number, number, number] = [0.55, 0.58, 0.64]; // slate

	/** The performance readout's meter, only while `perf=1` is on (`#lib/gpu/perf.ts`); null costs a check a frame. */
	const meter = perfMeter('graph');
	$effect(() => () => meter?.dispose());

	let gpuCanvas = $state<HTMLCanvasElement | null>(null);
	let gpuError = $state<string | null>(null);
	/** Why the GPU device was lost while drawing; the canvas is set up again on Try again. */
	let lostDetail = $state<string | null>(null);

	// camera (data coords at canvas centre + device-px per data unit)
	let center = $state.raw<[number, number]>([0, 0]);
	let scale = $state(1);
	/** Whether the camera is still at its fit: a resized canvas (a panel resized, an entity's detail opening
	 *  beside it) is fitted again, until the reader pans or zooms. */
	let fitted = true;
	// a $state counter the marker derivation depends on so the ring tracks ticks
	let posTick = $state(0);

	// GPU handles (plain refs; not reactive)
	let gpu: GpuHandles | null = null;
	let posBuffer: VertexBuffer<typeof positionLayout> | null = null;
	let sizeBuffer: VertexBuffer<typeof sizeLayout> | null = null;
	let colorBuffer: VertexBuffer<typeof colourLayout> | null = null;
	let stateBuffer: VertexBuffer<typeof stateLayout> | null = null;
	let edgeBuffer: VertexBuffer<typeof edgeLayout> | null = null;
	let nodeCount = 0;
	let edgeCount = 0;
	let ready = false;

	let lastLayout = -1;
	let lastEdges: Uint32Array | null = null;
	let lastRgb: Uint8Array | null = null;
	let lastSize: Float32Array | null = null;
	let lastState: Uint8Array | null = null;
	let lastFit: FitBounds | null = null;

	function clearRgb(hex: string): GPUColor {
		let h = hex.trim().replace('#', '');
		if (h.length === 3) h = h[0]! + h[0]! + h[1]! + h[1]! + h[2]! + h[2]!;
		const n = Number.parseInt(h, 16);
		if (!Number.isFinite(n)) return { r: 0, g: 0, b: 0, a: 1 };
		return { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255, a: 1 };
	}

	type GpuHandles = {
		root: TgpuRoot;
		context: GPUCanvasContext;
		nodePipeline: TgpuRenderPipeline;
		edgePipeline: TgpuRenderPipeline;
		uniforms: TgpuUniform<typeof Uniforms>;
	};

	// One shared uniform; two pipelines (edges drawn first, beneath).
	async function initGpu(canvas: HTMLCanvasElement): Promise<GpuHandles | null> {
		const acquired = await acquireGpuCanvas(canvas);
		if (!acquired.ok) {
			gpuError = acquired.reason;
			return null;
		}
		const { root, context, format } = acquired;
		const uniforms = root.createUniform(Uniforms);
		const target = {
			format,
			blend: {
				color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
				alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
			},
		} as const;

		const toClip = tgpu.fn([d.vec2f], d.vec4f) /* wgsl */ `(screen) {
  let clip = (screen / u.resolution) * 2.0 - vec2f(1.0, 1.0);
  return vec4f(clip.x, -clip.y, 0.0, 1.0);   // flip Y (screen is y-down)
}`.$uses({ u: uniforms });

		// ── edges: one instance per edge, a unit quad expanded into a screen ribbon ──
		const vsEdge = tgpu.vertexFn({
			in: { vi: d.builtin.vertexIndex, seg: d.vec4f },
			out: { pos: d.builtin.position },
		}) /* wgsl */ `{
  var T = array<f32,6>(0.0, 1.0, 0.0, 0.0, 1.0, 1.0);
  var S = array<f32,6>(-0.5, -0.5, 0.5, 0.5, -0.5, 0.5);
  let a = (in.seg.xy - u.center) * u.scale + u.resolution * 0.5;
  let b = (in.seg.zw - u.center) * u.scale + u.resolution * 0.5;
  var dir = b - a;
  let len = max(length(dir), 1e-4);
  dir = dir / len;
  let perp = vec2f(-dir.y, dir.x);
  let p = mix(a, b, T[in.vi]) + perp * (S[in.vi] * u.lineWidth);
  return Out(toClip(p));
}`.$uses({ u: uniforms, toClip });

		const fsEdge = tgpu.fragmentFn({ in: {}, out: d.vec4f }) /* wgsl */ `{
  return vec4f(u.edgeRgb * u.edgeAlpha, u.edgeAlpha);  // premultiplied
}`.$uses({ u: uniforms });

		// ── nodes: instanced round sprites, per-node size + colour + state ───────────
		const vsNode = tgpu.vertexFn({
			in: {
				vi: d.builtin.vertexIndex,
				iPos: d.vec2f,
				iSize: d.f32,
				iColor: d.vec4f,
				iState: d.vec4u,
			},
			out: {
				pos: d.builtin.position,
				rgb: d.vec3f,
				quad: d.vec2f,
				state: d.interpolate('flat', d.u32),
			},
		}) /* wgsl */ `{
  var C = array<vec2f,6>(
    vec2f(-0.5,-0.5), vec2f(0.5,-0.5), vec2f(-0.5,0.5),
    vec2f(-0.5,0.5),  vec2f(0.5,-0.5), vec2f(0.5,0.5));
  let corner = C[in.vi];
  let screen = (in.iPos - u.center) * u.scale + u.resolution * 0.5;
  let p = screen + corner * in.iSize;
  return Out(toClip(p), in.iColor.rgb, corner, in.iState.x);
}`.$uses({ u: uniforms, toClip });

		const fsNode = tgpu.fragmentFn({
			in: { rgb: d.vec3f, quad: d.vec2f, state: d.interpolate('flat', d.u32) },
			out: d.vec4f,
		}) /* wgsl */ `{
  if (in.state == 3u) { discard; }              // HIDDEN
  if (dot(in.quad, in.quad) > 0.25) { discard; }   // round mask
  var a : f32 = 1.0;
  if (in.state == 2u) { a = u.dimmed; }         // DIMMED
  return vec4f(in.rgb * a, a);                   // premultiplied
}`.$uses({ u: uniforms });

		const edgePipeline = root.createRenderPipeline({
			attribs: { seg: edgeLayout.attrib },
			vertex: vsEdge,
			fragment: fsEdge,
			targets: target,
			primitive: { topology: 'triangle-list' },
		});
		const nodePipeline = root.createRenderPipeline({
			attribs: {
				iPos: positionLayout.attrib,
				iSize: sizeLayout.attrib,
				iColor: colourLayout.attrib,
				iState: stateLayout.attrib,
			},
			vertex: vsNode,
			fragment: fsNode,
			targets: target,
			primitive: { topology: 'triangle-list' },
		});

		// Build both now rather than on the first draw, as a raw `createRenderPipeline` did.
		edgePipeline.initSync();
		nodePipeline.initSync();

		return { root, context, nodePipeline, edgePipeline, uniforms };
	}

	function uploadPositions(): void {
		if (!gpu) return;
		const { root } = gpu;
		const n = Math.min(nodesX.length, nodesY.length);
		nodeCount = n;
		const inter = new Float32Array(n * 2);
		for (let i = 0; i < n; i++) {
			inter[i * 2] = nodesX[i]!;
			inter[i * 2 + 1] = nodesY[i]!;
		}
		posBuffer = vertexBufferFor(positionLayout, posBuffer, n, (schema) =>
			root.createBuffer(schema).$usage('vertex'),
		);
		if (n > 0) writeVertices(root, posBuffer, inter);
	}

	function uploadSize(): void {
		if (!gpu) return;
		const { root } = gpu;
		const n = nodeCount;
		const arr = nodeSize.length >= n ? nodeSize.subarray(0, n) : new Float32Array(n).fill(10);
		sizeBuffer = vertexBufferFor(sizeLayout, sizeBuffer, n, (schema) =>
			root.createBuffer(schema).$usage('vertex'),
		);
		if (n > 0) writeVertices(root, sizeBuffer, arr);
	}

	function uploadColor(): void {
		if (!gpu) return;
		const { root } = gpu;
		const n = nodeCount;
		const rgba = new Uint8Array(n * 4);
		for (let i = 0; i < n; i++) {
			rgba[i * 4] = nodeRgb[i * 3] ?? 0;
			rgba[i * 4 + 1] = nodeRgb[i * 3 + 1] ?? 0;
			rgba[i * 4 + 2] = nodeRgb[i * 3 + 2] ?? 0;
		}
		colorBuffer = vertexBufferFor(colourLayout, colorBuffer, n, (schema) =>
			root.createBuffer(schema).$usage('vertex'),
		);
		if (n > 0) writeVertices(root, colorBuffer, rgba);
	}

	function uploadState(): void {
		if (!gpu) return;
		const { root } = gpu;
		const n = nodeCount;
		const padded = new Uint8Array(n * 4);
		for (let i = 0; i < n; i++) padded[i * 4] = nodeState[i] ?? 0;
		stateBuffer = vertexBufferFor(stateLayout, stateBuffer, n, (schema) =>
			root.createBuffer(schema).$usage('vertex'),
		);
		if (n > 0) writeVertices(root, stateBuffer, padded);
	}

	function uploadEdges(): void {
		if (!gpu) return;
		const { root } = gpu;
		const m = Math.floor(edges.length / 2);
		edgeCount = m;
		const seg = new Float32Array(m * 4);
		for (let e = 0; e < m; e++) {
			const a = edges[e * 2]!;
			const b = edges[e * 2 + 1]!;
			seg[e * 4] = nodesX[a] ?? 0;
			seg[e * 4 + 1] = nodesY[a] ?? 0;
			seg[e * 4 + 2] = nodesX[b] ?? 0;
			seg[e * 4 + 3] = nodesY[b] ?? 0;
		}
		edgeBuffer = vertexBufferFor(edgeLayout, edgeBuffer, m, (schema) =>
			root.createBuffer(schema).$usage('vertex'),
		);
		if (m > 0) writeVertices(root, edgeBuffer, seg);
	}

	function fit(): void {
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
		scale = 0.9 * Math.min((w * dpr) / spanX, (h * dpr) / spanY);
		center = [(minX + maxX) / 2, (minY + maxY) / 2];
		fitted = true;
	}

	let drawRaf = 0;
	function requestDraw(): void {
		if (drawRaf !== 0) return;
		meter?.request();
		drawRaf = requestAnimationFrame(() => {
			drawRaf = 0;
			draw();
		});
	}

	function draw(): void {
		const canvas = gpuCanvas;
		if (!gpu || !canvas) return;
		const { root, context, nodePipeline, edgePipeline, uniforms } = gpu;
		meter?.begin();
		const resW = Math.max(1, Math.round(width * dpr));
		const resH = Math.max(1, Math.round(height * dpr));
		if (canvas.width !== resW) canvas.width = resW;
		if (canvas.height !== resH) canvas.height = resH;

		uniforms.write({
			center: d.vec2f(center[0], center[1]),
			scale,
			lineWidth: Math.max(1, 2 * dpr),
			resolution: d.vec2f(resW, resH),
			edgeAlpha: Math.max(0, Math.min(255, edgeAlpha)) / 255,
			dimmed: DIMMED_ALPHA,
			edgeRgb: d.vec3f(...EDGE_RGB),
		});

		meter?.encode();
		const encoder = root.createCommandEncoder();
		const pass = encoder.beginRenderPass({
			colorAttachments: [
				{ view: context, clearValue: clearRgb(background), loadOp: 'clear', storeOp: 'store' },
			],
			timestampWrites: meter?.timestampWrites(),
		});
		if (edgeCount > 0 && edgeBuffer) {
			edgePipeline.with(edgeLayout, edgeBuffer).with(pass).draw(6, edgeCount);
		}
		if (nodeCount > 0 && posBuffer && sizeBuffer && colorBuffer && stateBuffer) {
			nodePipeline
				.with(positionLayout, posBuffer)
				.with(sizeLayout, sizeBuffer)
				.with(colourLayout, colorBuffer)
				.with(stateLayout, stateBuffer)
				.with(pass)
				.draw(6, nodeCount);
		}
		pass.end();
		encoder.submit();
		if (meter) {
			const edgesDrawn = edgeCount > 0 && edgeBuffer ? edgeCount : 0;
			const nodesDrawn = nodeCount > 0 && posBuffer ? nodeCount : 0;
			meter.end();
			meter.count('nodes', nodesDrawn);
			meter.count('edges', edgesDrawn);
			meter.calls((edgesDrawn > 0 ? 1 : 0) + (nodesDrawn > 0 ? 1 : 0));
		}
	}

	function screenToData(cssX: number, cssY: number): [number, number] {
		const resW = width * dpr;
		const resH = height * dpr;
		return [
			(cssX * dpr - resW * 0.5) / scale + center[0],
			(cssY * dpr - resH * 0.5) / scale + center[1],
		];
	}

	/** Nearest non-hidden node to a css-px point, within PICK_RADIUS, else null. */
	function nearestNode(cssX: number, cssY: number): number | null {
		let best = -1;
		let bestD = PICK_RADIUS * PICK_RADIUS;
		for (let i = 0; i < nodeCount; i++) {
			if ((nodeState[i] ?? 0) === 3) continue;
			const sx = ((nodesX[i]! - center[0]) * scale) / dpr + width / 2;
			const sy = ((nodesY[i]! - center[1]) * scale) / dpr + height / 2;
			const d = (sx - cssX) * (sx - cssX) + (sy - cssY) * (sy - cssY);
			if (d < bestD) {
				bestD = d;
				best = i;
			}
		}
		return best < 0 ? null : best;
	}

	$effect(() => {
		const canvas = gpuCanvas;
		if (!canvas) return;
		let cancelled = false;
		(async () => {
			const h = await initGpu(canvas);
			if (!h) return;
			if (cancelled) {
				h.root.destroy();
				return;
			}
			gpu = h;
			meter?.attachRoot(h.root, canvas);
			// A device lost while drawing (a driver reset, the browser reclaiming the GPU) is said, with a way
			// to draw again; one this component destroyed on unmount is not.
			void h.root.device.lost.then((info) => {
				if (cancelled || info.reason === 'destroyed') return;
				lostDetail = info.message || 'the browser gave no reason';
			});
			ready = true;
			uploadPositions();
			uploadSize();
			uploadColor();
			uploadState();
			uploadEdges();
			lastLayout = layoutVersion;
			lastEdges = edges;
			lastRgb = nodeRgb;
			lastSize = nodeSize;
			lastState = nodeState;
			lastFit = fitBounds;
			fit();
			requestDraw();
		})();
		return () => {
			cancelled = true;
			if (drawRaf !== 0) {
				cancelAnimationFrame(drawRaf);
				drawRaf = 0;
			}
			for (const b of [posBuffer, sizeBuffer, colorBuffer, stateBuffer, edgeBuffer]) b?.destroy();
			gpu?.uniforms.buffer.destroy();
			gpu?.root.destroy();
			gpu = null;
			posBuffer = sizeBuffer = colorBuffer = stateBuffer = edgeBuffer = null;
			ready = false;
		};
	});

	// positions mutate in place every force tick — layoutVersion is the signal.
	$effect(() => {
		void layoutVersion;
		if (!ready || layoutVersion === lastLayout) return;
		lastLayout = layoutVersion;
		uploadPositions();
		uploadEdges(); // endpoints are derived from the (moved) positions
		posTick++;
		requestDraw();
	});

	// edge topology changed (new subgraph) — rebuild from current positions.
	$effect(() => {
		void edges;
		if (!ready || edges === lastEdges) return;
		lastEdges = edges;
		uploadEdges();
		requestDraw();
	});

	$effect(() => {
		void nodeRgb;
		if (!ready || nodeRgb === lastRgb) return;
		lastRgb = nodeRgb;
		uploadColor();
		requestDraw();
	});

	$effect(() => {
		void nodeSize;
		if (!ready || nodeSize === lastSize) return;
		lastSize = nodeSize;
		uploadSize();
		requestDraw();
	});

	$effect(() => {
		void nodeState;
		if (!ready || nodeState === lastState) return;
		lastState = nodeState;
		uploadState();
		requestDraw();
	});

	// parent swaps the fitBounds object to request a refit (Fit button / settle).
	$effect(() => {
		void fitBounds;
		if (!ready || fitBounds === lastFit) return;
		lastFit = fitBounds;
		fit();
		requestDraw();
	});

	// The canvas resized while the camera was at its fit: fit it again.
	$effect(() => {
		void width;
		void height;
		if (ready && fitted) untrack(() => fit());
	});

	$effect(() => {
		void center;
		void scale;
		void width;
		void height;
		void edgeAlpha;
		void background;
		if (ready) requestDraw();
	});

	// ── pointer gestures: drag pans, drag-free click picks ────────────────────
	type Drag = { startX: number; startY: number; lastX: number; lastY: number; moved: boolean };
	let drag: Drag | null = null;
	const CLICK_SLOP = 4;

	let hoverRaf = 0;
	let pendingHover: { idx: number | null; cx: number; cy: number } | null = null;
	function flushHover(): void {
		hoverRaf = 0;
		if (pendingHover) onHover?.(pendingHover.idx, pendingHover.cx, pendingHover.cy);
	}

	function localCss(e: PointerEvent | WheelEvent): [number, number] {
		const rect = gpuCanvas?.getBoundingClientRect();
		if (!rect) return [0, 0];
		return [e.clientX - rect.left, e.clientY - rect.top];
	}

	function onPointerDown(e: PointerEvent): void {
		const [cx, cy] = localCss(e);
		gpuCanvas?.setPointerCapture(e.pointerId);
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
		pendingHover = { idx: nearestNode(cx, cy), cx: e.clientX, cy: e.clientY };
		if (hoverRaf === 0) hoverRaf = requestAnimationFrame(flushHover);
	}

	function onPointerUp(e: PointerEvent): void {
		const d = drag;
		drag = null;
		if (gpuCanvas?.hasPointerCapture(e.pointerId)) gpuCanvas.releasePointerCapture(e.pointerId);
		if (!d || d.moved) return;
		const [cx, cy] = localCss(e);
		onPick?.(nearestNode(cx, cy));
	}

	function onPointerLeave(): void {
		if (hoverRaf !== 0) {
			cancelAnimationFrame(hoverRaf);
			hoverRaf = 0;
		}
		pendingHover = null;
		onHover?.(null, 0, 0);
	}

	function onPointerCancel(): void {
		drag = null;
	}

	function onWheel(e: WheelEvent): void {
		e.preventDefault();
		const [cx, cy] = localCss(e);
		const [dx, dy] = screenToData(cx, cy);
		const next = Math.max(1e-4, Math.min(1e7, scale * Math.exp(-e.deltaY * 0.001)));
		const resW = width * dpr;
		const resH = height * dpr;
		scale = next;
		fitted = false;
		center = [dx - (cx * dpr - resW * 0.5) / next, dy - (cy * dpr - resH * 0.5) / next];
	}

	$effect(() => () => {
		if (hoverRaf !== 0) cancelAnimationFrame(hoverRaf);
	});

	const markerScreen = $derived.by((): { left: number; top: number } | null => {
		void posTick;
		// The props' own length, not the uploaded count: a remounted graph rings its node before its first upload.
		if (markerIndex === null || markerIndex < 0 || markerIndex >= nodesX.length) return null;
		const left = ((nodesX[markerIndex]! - center[0]) * scale) / dpr + width / 2;
		const top = ((nodesY[markerIndex]! - center[1]) * scale) / dpr + height / 2;
		if (left < -8 || left > width + 8 || top < -8 || top > height + 8) return null;
		return { left, top };
	});
</script>

{#if gpuError}
	<div class="text-destructive grid h-full place-items-center p-6 text-center text-sm">
		{gpuError} — the graph view needs WebGPU.
	</div>
{:else if lostDetail}
	<div class="grid h-full place-items-center p-6">
		<LoadFailure
			what="WebGPU stopped drawing the graph: the GPU device was lost."
			detail={lostDetail}
			hint="Try again to set the GPU up afresh. If it keeps failing, reload the page."
			onretry={() => (lostDetail = null)}
		/>
	</div>
{:else}
	<canvas
		bind:this={gpuCanvas}
		class="absolute inset-0 block touch-none"
		style:width="{width}px"
		style:height="{height}px"
		style:cursor="grab"
		onpointerdown={onPointerDown}
		onpointermove={onPointerMove}
		onpointerup={onPointerUp}
		onpointerleave={onPointerLeave}
		onpointercancel={onPointerCancel}
		onwheel={onWheel}
	></canvas>
	<div
		class="pointer-events-none absolute inset-0"
		style:background-image="radial-gradient(rgba(130,130,130,0.12) 1px, transparent 1.5px)"
		style:background-size="24px 24px"
	></div>
	{#if meter}
		<!-- Top right: the panels lay their legend and their controls along the bottom. -->
		<PerfReadout {meter} class="absolute top-2 right-2 z-20" />
	{/if}
	{#if markerScreen}
		<div
			class="border-primary pointer-events-none absolute z-10 size-5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2"
			style:left="{markerScreen.left}px"
			style:top="{markerScreen.top}px"
			style:box-shadow="0 0 0 2px rgba(0,0,0,0.45), 0 0 10px 2px var(--color-primary)"
		></div>
	{/if}
{/if}
