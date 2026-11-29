<script lang="ts" module>
	import { d, tgpu } from 'typegpu';

	/** The uniforms every point reads; their layout is the schema's. */
	const Uniforms = d.struct({
		center: d.vec2f, // data coords shown at canvas centre
		scale: d.f32, // device px per data unit
		pointSize: d.f32, // point diameter, device px
		resolution: d.vec2f, // device px
		filterAlpha: d.f32, // 0..1 opacity for DIMMED points (slider)
		noiseAlpha: d.f32, // 0..1 opacity for NOISE points
	});

	// One instance per point, each attribute in a buffer of its own so each is re-uploaded alone.
	/** Position: the raw float16 x/y bits; the shader reads them as a vec2f. */
	const positionLayout = tgpu.vertexLayout(d.disarrayOf(d.float16x2), 'instance');
	/** Base colour: the category RGB (alpha byte unused); the shader applies the state's alpha itself. */
	const colourLayout = tgpu.vertexLayout(d.disarrayOf(d.unorm8x4), 'instance');
	/** State: the membership enum in `.x`, its one byte padded to the four a vertex attribute takes. */
	const stateLayout = tgpu.vertexLayout(d.disarrayOf(d.uint8x4), 'instance');
</script>

<script lang="ts">
	import type { TgpuRenderPipeline, TgpuRoot, TgpuUniform } from 'typegpu';
	import LoadFailure from '#lib/shell/load-failure.svelte';
	import {
		acquireGpuCanvas,
		vertexBufferFor,
		writeVertices,
		type VertexBuffer,
	} from '#lib/gpu/webgpu.ts';
	/**
	 * gpu-scatter — a self-contained WebGPU point-scatter renderer for the atlas.
	 *
	 * Modern WebGPU only, through TypeGPU (its schemas lay out the uniforms and the
	 * vertex buffers): the point renderer uses instanced quads (WebGPU has no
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
	 *   • onHover(dataX, dataY)  — rAF-throttled cursor → data coords
	 *   • onHoverEnd()           — pointer left the canvas
	 *   • onPick(dataX, dataY)   — a click (drag-free) at data coords
	 *   • onLasso(flatDataXY)    — lasso polygon vertices in DATA coords
	 *
	 * Camera is data-space pan/zoom (cursor-anchored wheel). The lasso draws on a
	 * separate 2D overlay so the GPU surface is never disturbed mid-gesture.
	 */

	type Mode = 'lasso' | 'pan';
	type FitBounds = { minX: number; minY: number; maxX: number; maxY: number };
	type Insets = { top: number; right: number; bottom: number; left: number };

	let {
		xBits,
		yBits,
		fitBounds,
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
		markerXY = null,
		insets = { top: 0, right: 0, bottom: 0, left: 0 },
	}: {
		xBits: Uint16Array; // raw float16 bits, length count — GPU position X
		yBits: Uint16Array; // raw float16 bits, length count — GPU position Y
		fitBounds: FitBounds; // data extent (from decoded f32 in AtlasMap) for fit()
		baseRgb: Uint8Array; // length 3*count or 4*count, per-point category RGB hue
		state: Uint8Array; // length count, membership enum (0 NORMAL / 1 NOISE / 2 DIMMED / 3 HIDDEN)
		filterAlpha: number; // 0..120 byte-scale opacity of DIMMED points (slider)
		noiseAlpha: number; // 0..255 byte-scale opacity of NOISE points (const)
		pointSize: number; // device px diameter; clamped to a sane minimum
		width: number; // css px
		height: number; // css px
		background: string; // css hex, e.g. '#0a0a0a'
		onHover: (dataX: number, dataY: number) => void;
		onHoverEnd: () => void;
		onPick: (dataX: number, dataY: number) => void;
		onLasso: (polyDataXY: number[]) => void; // flat [x0,y0,x1,y1,...] in DATA coords
		mode: Mode;
		markerXY?: [number, number] | null; // active point in DATA coords → highlight ring
		/** Css px the overlays drawn over the map cover at each edge: the fit keeps the points out of them. */
		insets?: Insets;
	} = $props();

	const dpr = Math.min(globalThis.devicePixelRatio ?? 1, 1.5);

	let gpuCanvas = $state<HTMLCanvasElement | null>(null);
	let overlayCanvas = $state<HTMLCanvasElement | null>(null);
	let gpuError = $state<string | null>(null);
	/** Why the GPU device was lost while drawing; the canvas is set up again on Try again. */
	let lostDetail = $state<string | null>(null);

	// ── camera (data coords at canvas centre + device-px per data unit) ───────
	let center = $state.raw<[number, number]>([0, 0]);
	let scale = $state(1);
	/** Whether the reader moved the camera since the last fit: a fit on an overlay's resize never undoes their view. */
	let moved = false;

	// ── GPU handles (plain refs; not reactive) ────────────────────────────────
	let gpu: GpuHandles | null = null;
	// Each vertex buffer is reused across recolours/repositions (a write only) and replaced ONLY when the data
	// outgrows it (`vertexBufferFor`). The hot path (a filterAlpha slider tick) touches NO vertex buffer at all, it
	// writes the uniform, and a selection change re-uploads only the state buffer.
	let posBuffer: VertexBuffer<typeof positionLayout> | null = null;
	let colorBuffer: VertexBuffer<typeof colourLayout> | null = null;
	let stateBuffer: VertexBuffer<typeof stateLayout> | null = null;
	let count = 0;
	let ready = false; // device + pipeline initialised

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

	type GpuHandles = {
		root: TgpuRoot;
		context: GPUCanvasContext;
		pipeline: TgpuRenderPipeline;
		uniforms: TgpuUniform<typeof Uniforms>;
	};

	// Returns the freshly-created handles WITHOUT writing the shared refs. The
	// caller assigns them only if its effect wasn't torn down mid-await; otherwise
	// it destroys the root (and with it the device), so an unmount during
	// requestAdapter/requestDevice can't orphan a live GPUDevice that nothing destroys.
	async function initGpu(canvas: HTMLCanvasElement): Promise<GpuHandles | null> {
		const acquired = await acquireGpuCanvas(canvas);
		if (!acquired.ok) {
			gpuError = acquired.reason;
			return null;
		}
		const { root, context, format } = acquired;
		const uniforms = root.createUniform(Uniforms);

		// WebGPU has no point-size primitive: each point is an instanced quad, its corner from the vertex index.
		const vertex = tgpu.vertexFn({
			in: { vi: d.builtin.vertexIndex, iPos: d.vec2f, iColor: d.vec4f, iState: d.vec4u },
			out: {
				pos: d.builtin.position,
				rgb: d.vec3f, // per-point category hue
				quad: d.vec2f, // [-0.5,0.5] local, for the round mask
				state: d.interpolate('flat', d.u32), // membership enum
			},
		}) /* wgsl */ `{
  var C = array<vec2f,6>(
    vec2f(-0.5,-0.5), vec2f(0.5,-0.5), vec2f(-0.5,0.5),
    vec2f(-0.5,0.5),  vec2f(0.5,-0.5), vec2f(0.5,0.5));
  let corner = C[in.vi];
  let screen = (in.iPos - u.center) * u.scale + u.resolution * 0.5;
  let p = screen + corner * u.pointSize;
  let clip = (p / u.resolution) * 2.0 - vec2f(1.0, 1.0);
  // flip Y (screen is y-down)
  return Out(vec4f(clip.x, -clip.y, 0.0, 1.0), in.iColor.rgb, corner, in.iState.x);
}`.$uses({ u: uniforms });

		const fragment = tgpu.fragmentFn({
			in: { rgb: d.vec3f, quad: d.vec2f, state: d.interpolate('flat', d.u32) },
			out: d.vec4f,
		}) /* wgsl */ `{
  // alpha per membership state — reproduces AtlasMap's old alphaFor() exactly.
  // Priority: HIDDEN > DIMMED (filtered-out / not-selected) > NOISE > NORMAL.
  if (in.state == 3u) { discard; }                 // HIDDEN
  if (dot(in.quad, in.quad) > 0.25) { discard; }   // round point
  var a : f32 = 1.0;                               // NORMAL
  if (in.state == 2u) { a = u.filterAlpha; }       // DIMMED
  else if (in.state == 1u) { a = u.noiseAlpha; }   // NOISE
  return vec4f(in.rgb * a, a);                     // premultiplied (a=0 → invisible no-op)
}`.$uses({ u: uniforms });

		const pipeline = root.createRenderPipeline({
			attribs: {
				iPos: positionLayout.attrib,
				iColor: colourLayout.attrib,
				iState: stateLayout.attrib,
			},
			vertex,
			fragment,
			targets: {
				format,
				blend: {
					color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
					alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
				},
			},
			primitive: { topology: 'triangle-list' },
		});

		// Build it now rather than on the first draw, as a raw `createRenderPipeline` did.
		pipeline.initSync();

		return { root, context, pipeline, uniforms };
	}

	// ── data → GPU buffers ────────────────────────────────────────────────────
	/** Interleave the raw f16 x/y bits into ONE Uint16Array(n*2), the GPU's
	 *  float16x2 positions (half a float32x2 buffer). */
	function uploadPositions(): void {
		if (!gpu) return;
		const { root } = gpu;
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
		if (n > 0) writeVertices(root, posBuffer, interleaved);
	}

	/** Upload the per-point base RGB (the category hue). Always unorm8x4 on the
	 *  GPU (the shader reads .rgb; the alpha byte is unused). Accepts a packed
	 *  3-byte/point source and expands, or a 4-byte/point source uploaded as-is.
	 *  Rebuilt rarely (colorBy / theme change), so the expand cost is negligible. */
	function uploadBase(): void {
		if (!gpu) return;
		const { root } = gpu;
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
		if (n > 0) writeVertices(root, colorBuffer, rgba4);
	}

	/** Upload the per-point state enum. The source is one byte per point; the
	 *  GPU attribute is uint8x4 (a vertex buffer's stride is a multiple of 4), so
	 *  each byte is expanded into `.x` with the rest zero. */
	function uploadState(): void {
		if (!gpu) return;
		const { root } = gpu;
		const n = count;
		const padded = new Uint8Array(n * 4);
		for (let i = 0; i < n; i++) padded[i * 4] = pointState[i] ?? 0;
		stateBuffer = vertexBufferFor(stateLayout, stateBuffer, n, (schema) =>
			root.createBuffer(schema).$usage('vertex'),
		);
		if (n > 0) writeVertices(root, stateBuffer, padded);
	}

	/** Fit the camera so the whole point cloud is visible & centred. The data
	 *  extent is computed by AtlasMap from the SAME decoded f32 x/y the grid uses
	 *  (we only hold the raw f16 bits here), so the initial fit matches the
	 *  rendered f16 positions. */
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
		// The points fit the area the overlays leave free, centred in it: the camera's centre is the canvas's,
		// so the data's midpoint is placed off it by the free area's offset from the canvas centre.
		const freeW = Math.max(1, w - insets.left - insets.right);
		const freeH = Math.max(1, h - insets.top - insets.bottom);
		scale = 0.9 * Math.min((freeW * dpr) / spanX, (freeH * dpr) / spanY);
		const offsetX = insets.left + freeW / 2 - w / 2;
		const offsetY = insets.top + freeH / 2 - h / 2;
		center = [
			(minX + maxX) / 2 - (offsetX * dpr) / scale,
			(minY + maxY) / 2 - (offsetY * dpr) / scale,
		];
		moved = false;
	}

	// ── coalesced redraw (one rAF, never a synchronous loop) ──────────────────
	let drawRaf = 0;
	function requestDraw(): void {
		if (drawRaf !== 0) return;
		drawRaf = requestAnimationFrame(() => {
			drawRaf = 0;
			draw();
		});
	}

	function draw(): void {
		const canvas = gpuCanvas;
		if (!gpu || !canvas) return;
		const { root, context, pipeline, uniforms } = gpu;
		const resW = Math.max(1, Math.round(width * dpr));
		const resH = Math.max(1, Math.round(height * dpr));
		if (canvas.width !== resW) canvas.width = resW;
		if (canvas.height !== resH) canvas.height = resH;

		// Byte alphas → 0..1 here. A slider tick changes only filterAlpha and is
		// picked up on the next draw — no vertex buffer re-upload.
		uniforms.write({
			center: d.vec2f(center[0], center[1]),
			scale,
			pointSize: Math.max(1.5, pointSize),
			resolution: d.vec2f(resW, resH),
			filterAlpha: filterAlpha / 255,
			noiseAlpha: noiseAlpha / 255,
		});

		const encoder = root.createCommandEncoder();
		const pass = encoder.beginRenderPass({
			colorAttachments: [
				{ view: context, clearValue: clearRgb(background), loadOp: 'clear', storeOp: 'store' },
			],
		});
		let drawn = 0;
		if (count > 0 && posBuffer && colorBuffer && stateBuffer) {
			pipeline
				.with(positionLayout, posBuffer)
				.with(colourLayout, colorBuffer)
				.with(stateLayout, stateBuffer)
				.with(pass)
				.draw(6, count);
			drawn = count;
		}
		pass.end();
		encoder.submit();
		// Test hook: expose how many instanced points the last frame drew, so an
		// e2e check can assert the WebGPU scatter actually rendered (pointsDrawn > 0).
		if (typeof window !== 'undefined') {
			(window as unknown as { __atlasStats?: { pointsDrawn: number } }).__atlasStats = {
				pointsDrawn: drawn,
			};
		}
	}

	// ── coord helpers ─────────────────────────────────────────────────────────
	/** CSS-px (relative to canvas) → data coords. */
	function screenToData(cssX: number, cssY: number): [number, number] {
		const resW = width * dpr;
		const resH = height * dpr;
		const dx = (cssX * dpr - resW * 0.5) / scale + center[0];
		const dy = (cssY * dpr - resH * 0.5) / scale + center[1];
		return [dx, dy];
	}

	// ── lifecycle: init once the canvas mounts ────────────────────────────────
	$effect(() => {
		const canvas = gpuCanvas;
		if (!canvas) return;
		let cancelled = false;
		(async () => {
			const h = await initGpu(canvas);
			if (!h) return; // init failed — gpuError is set, nothing to clean up
			if (cancelled) {
				// Torn down while requestAdapter/requestDevice was still pending:
				// destroy the just-created root and its device rather than orphaning
				// it (the cleanup below already ran with the refs still null).
				h.root.destroy();
				return;
			}
			gpu = h;
			// A device lost while drawing (a driver reset, the browser reclaiming the GPU) is said, with a way
			// to draw again; one this component destroyed on unmount is not.
			void h.root.device.lost.then((info) => {
				if (cancelled || info.reason === 'destroyed') return;
				lostDetail = info.message || 'the browser gave no reason';
			});
			ready = true;
			uploadPositions();
			uploadBase();
			uploadState();
			lastXBits = xBits;
			lastBaseRgb = baseRgb;
			lastState = pointState;
			fit();
			requestDraw();
		})();
		return () => {
			cancelled = true;
			if (drawRaf !== 0) {
				cancelAnimationFrame(drawRaf);
				drawRaf = 0;
			}
			posBuffer?.destroy();
			colorBuffer?.destroy();
			stateBuffer?.destroy();
			gpu?.uniforms.buffer.destroy();
			gpu?.root.destroy();
			gpu = null;
			posBuffer = null;
			colorBuffer = null;
			stateBuffer = null;
			ready = false;
		};
	});

	// Re-upload + refit when the position bits swap identity (space change / new
	// data). Identity keys on xBits (x and y always swap together on a load).
	$effect(() => {
		void xBits;
		void yBits;
		if (!ready || xBits === lastXBits) return;
		uploadPositions();
		lastXBits = xBits;
		fit();
		requestDraw();
	});

	// The overlays measure after the map mounts and change size as the toolbar wraps: refit to the area they leave
	// free, unless the reader has moved the camera since.
	$effect(() => {
		void insets.top;
		void insets.right;
		void insets.bottom;
		void insets.left;
		if (!ready || moved) return;
		fit();
		requestDraw();
	});

	// Re-upload the base hue only when it swaps identity (colorBy / theme change).
	$effect(() => {
		void baseRgb;
		if (!ready || baseRgb === lastBaseRgb) return;
		uploadBase();
		lastBaseRgb = baseRgb;
		requestDraw();
	});

	// Re-upload the membership state only when it swaps identity (filter /
	// selection / hidden change) — n bytes, 8× smaller than the old RGBA buffer.
	$effect(() => {
		void pointState;
		if (!ready || pointState === lastState) return;
		uploadState();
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
		if (ready) requestDraw();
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
	let hoverRaf = 0;
	let pendingHover: [number, number] | null = null;
	function flushHover(): void {
		hoverRaf = 0;
		if (pendingHover) onHover(pendingHover[0], pendingHover[1]);
	}

	function localCss(e: PointerEvent | WheelEvent): [number, number] {
		const rect = gpuCanvas?.getBoundingClientRect();
		if (!rect) return [0, 0];
		return [e.clientX - rect.left, e.clientY - rect.top];
	}

	function onPointerDown(e: PointerEvent): void {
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
			} else {
				drag.lassoPts.push([cx, cy]);
				drawLassoOverlay();
			}
			return;
		}
		// plain hover (rAF-coalesced)
		const [dx, dy] = screenToData(cx, cy);
		pendingHover = [dx, dy];
		if (hoverRaf === 0) hoverRaf = requestAnimationFrame(flushHover);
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
			onPick(dx, dy);
			return;
		}
		if (d.kind === 'lasso' && d.lassoPts.length >= 3) {
			const flat: number[] = [];
			for (const [px, py] of d.lassoPts) {
				const [dx, dy] = screenToData(px, py);
				flat.push(dx, dy);
			}
			onLasso(flat);
		}
	}

	function onPointerLeave(): void {
		if (hoverRaf !== 0) {
			cancelAnimationFrame(hoverRaf);
			hoverRaf = 0;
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
		ctx2d.strokeStyle = 'rgba(99,102,241,0.9)';
		ctx2d.fillStyle = 'rgba(99,102,241,0.12)';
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
		if (hoverRaf !== 0) cancelAnimationFrame(hoverRaf);
	});

	const cursor = $derived(mode === 'pan' ? 'grab' : 'crosshair');

	// Screen position (css px) of the active-point highlight ring, recomputed as
	// the camera pans/zooms (reads center/scale — the same transform `screenToData`
	// inverts). Hidden when the point is off-screen.
	const markerScreen = $derived.by((): { left: number; top: number } | null => {
		if (!markerXY) return null;
		const left = ((markerXY[0] - center[0]) * scale) / dpr + width / 2;
		const top = ((markerXY[1] - center[1]) * scale) / dpr + height / 2;
		if (left < -8 || left > width + 8 || top < -8 || top > height + 8) return null;
		return { left, top };
	});
</script>

{#if gpuError}
	<div class="text-destructive grid h-full place-items-center p-6 text-center text-sm">
		{gpuError} — the embedding map needs WebGPU.
	</div>
{:else if lostDetail}
	<div class="grid h-full place-items-center p-6">
		<LoadFailure
			what="WebGPU stopped drawing the embedding map: the GPU device was lost."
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
		style:cursor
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
		style:width="{width}px"
		style:height="{height}px"
	></canvas>
	<!-- subtle dot grid backing the embedding space (theme-neutral grey) -->
	<div
		class="pointer-events-none absolute inset-0"
		style:background-image="radial-gradient(rgba(130,130,130,0.14) 1px, transparent 1.5px)"
		style:background-size="22px 22px"
	></div>
	{#if markerScreen}
		<!-- highlight ring for the active hit (the point shown in the player / table) -->
		<div
			class="border-primary pointer-events-none absolute z-10 size-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2"
			style:left="{markerScreen.left}px"
			style:top="{markerScreen.top}px"
			style:box-shadow="0 0 0 2px rgba(0,0,0,0.45), 0 0 10px 2px var(--color-primary)"
		></div>
	{/if}
{/if}
