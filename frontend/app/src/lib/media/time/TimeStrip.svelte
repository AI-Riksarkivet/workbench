<script lang="ts">
	// A recording's time strip: a ruler, its waveform and rows of spans and markers (speakers, segments, a labeling
	// layer's regions, a track's keyframes), all on one time axis, drawn with WebGPU (`#lib/gpu/rects.ts`). Shared by the
	// dataset's player, where it is read-only, and the labeling canvas, which takes its pointer through `onpointer`.
	//
	// The view zooms and scrolls: Ctrl or Cmd with the wheel (a trackpad's pinch is the same event) zooms about the
	// pointer, Shift with the wheel or a sideways swipe scrolls, and on the focused strip + and − zoom about the playhead
	// and 0 shows the whole recording. A press on the ruler or the waveform seeks, unless `onpointer` takes it. While
	// playing, the view follows the playhead.
	import { onMount, untrack, type Snippet } from 'svelte';
	import { appearance } from '@riksarkivet/ui/appearance';
	import { Button } from '@riksarkivet/ui/button';
	import { RectRenderer } from '#lib/gpu/rects.ts';
	import { themeRgba } from '#lib/gpu/theme-colours.svelte.ts';
	import { perfMeter } from '#lib/gpu/perf.ts';
	import PerfReadout from '#lib/gpu/PerfReadout.svelte';
	import { formatClock } from './timeline.ts';
	import {
		hitTest,
		layout,
		playheadRect,
		spanAtTime,
		RULER,
		stripHeight,
		stripRects,
		ticks,
		WAVE,
		type StripColours,
		type StripHit,
		type StripRow,
	} from './strip.ts';
	import { follow, panBy, wholeView, xOf, zoomAt, type TimeView } from './view.ts';
	import type { Waveform } from './waveform/peaks.ts';

	let {
		duration,
		currentTime,
		view = $bindable(wholeView(0)),
		waveform,
		waveNote = null,
		waveHeight = WAVE,
		rows = [],
		playing = false,
		clock,
		ticker,
		onseek,
		onpointer,
		label = 'Time line',
		overlay,
		class: className,
	}: {
		duration: number;
		currentTime: number;
		view?: TimeView;
		/** The waveform, once read; null while it is read or when there is none. */
		waveform: Waveform | null;
		/** What to say in the waveform's lane instead of drawing it (loading, no sound, a failure), or null. */
		waveNote?: string | null;
		/** The waveform lane's height in pixels; 0 draws none. */
		waveHeight?: number;
		rows?: readonly StripRow[];
		playing?: boolean;
		/** The playhead as the element has it now, read on each tick while it plays. */
		clock?: () => number;
		/** What paces the playhead while it plays: called with a tick, it calls it on each beat until the function it
		 *  returns is called. A video passes its presented frames, so the strip is drawn no more often than the picture;
		 *  without one, every animation frame. */
		ticker?: (tick: () => void) => () => void;
		onseek?: (t: number) => void;
		/** A press, a move with it held, and its release, with what they are over. True when the caller took the press, so
		 *  it does not seek. */
		onpointer?: (
			kind: 'down' | 'move' | 'up',
			hit: StripHit,
			event: PointerEvent,
		) => boolean | void;
		label?: string;
		/** Drawn over the strip, inside its box: the caller's DOM over the canvas (a region's handles, its class). */
		overlay?: Snippet<[{ view: TimeView; width: number; top: (row: string) => number }]>;
		class?: string;
	} = $props();

	let host = $state<HTMLDivElement | null>(null);
	let canvas = $state<HTMLCanvasElement | null>(null);
	/** The width of the rows' names, beside the axis: the spans start at its right, so a name never covers one. */
	const GUTTER = 68;
	let width = $state(0);
	let renderer: RectRenderer | null = null;
	/** Whether the renderer is set up on the device: false before, and from a loss of the device to its restore. */
	let drawable = $state(false);
	let failure = $state<string | null>(null);
	let colours = $state.raw<StripColours | null>(null);
	/** The performance readout's meter, only while `perf=1` is on (`#lib/gpu/perf.ts`); null costs a check a frame. */
	const meter = perfMeter('time strip');

	const wave = $derived(waveHeight);
	const height = $derived(stripHeight(rows, wave));
	const known = $derived(Number.isFinite(duration) && duration > 0);

	function readColours(): StripColours {
		return {
			wave: themeRgba('--primary', '#3b82f6', 0.4),
			waveRms: themeRgba('--primary', '#3b82f6', 0.9),
			waveCut: themeRgba('--muted-foreground', '#888', 0.18),
			// The zero line and the rows' rules are lines a reader must find, so the strong line, not the hairline
			// `--border`, which is 9 % white on the dark themes.
			baseline: themeRgba('--field-line', '#888', 0.9),
			lane: themeRgba('--border-strong', '#ccc', 1),
			tick: themeRgba('--muted-foreground', '#888', 0.7),
			playhead: themeRgba('--destructive', '#e11d48', 1),
			selection: themeRgba('--ring', '#3b82f6', 1),
			parts: [themeRgba('--block-2', '#93c5fd', 1), themeRgba('--block-3', '#60a5fa', 1)],
		};
	}

	// The colours are the page's tokens: read again whenever the theme, mode or accent changes, in an effect, so once
	// the page carries the new tokens.
	$effect(() => {
		void appearance.resolved;
		colours = readColours();
	});

	onMount(() => {
		if (!canvas) return;
		const made = new RectRenderer(canvas, {
			meter,
			draw,
			ready: () => {
				drawable = true;
				failure = null;
			},
			lost: () => (drawable = false),
			refused: (reason) => {
				drawable = false;
				failure = reason;
			},
		});
		renderer = made;
		return () => {
			made.close();
			renderer = null;
			meter?.dispose();
		};
	});

	// The element's time; while it plays, the time read on each tick of the follow loop below, so the element's own
	// time updates (a few a second) draw nothing the ticks do not.
	let ticked = $state<number | null>(null);
	const playhead = $derived(playing && ticked !== null ? ticked : currentTime);

	// The strip's rectangles are built when what they show changes (the view, the rows, the waveform, the size, the
	// colours) and held between draws. The playhead is not among them: it is one rectangle of its own, drawn over
	// them, so a frame of a playing recording moves it and builds nothing.
	// With the readout on, the layout's time is carried into the prepare of the frame it is drawn by: this runs when
	// its inputs change, before that frame's callback.
	const built = $derived.by(() => {
		if (colours === null || width <= 0) return null;
		const began = meter ? performance.now() : 0;
		const rects = stripRects({ view, width, rows, waveform, wave, colours });
		meter?.carry(began);
		return rects;
	});
	/** The rectangles drawn last: another array is a rebuild, counted for the performance readout. */
	let drawn: Float32Array | null = null;

	function draw(): void {
		const r = renderer;
		if (!r?.drawable || !canvas || !built || !colours) {
			// Nothing can be drawn yet: the ask this frame answered is not left to stretch a later frame's wait.
			meter?.withdraw();
			return;
		}
		meter?.begin();
		if (built.rects !== drawn) {
			drawn = built.rects;
			meter?.rebuilt();
		}
		const drew = r.draw(
			built.rects,
			built.count,
			width,
			height,
			window.devicePixelRatio || 1,
			playheadRect(view, width, height, playhead, colours.playhead),
		);
		if (!drew) meter?.withdraw();
	}

	// Drawn again whenever what it shows changes: its rectangles, the playhead, the size. Several
	// changes in one frame (a tick, the element's time, a row) are one draw, at the next animation frame
	// (the surface's scheduler, `#lib/gpu/core/surface.ts`), which also draws once the device is set up.
	$effect(() => {
		void [built, playhead, width, height];
		renderer?.requestFrame();
	});

	/** Every animation frame: the beat a strip with no ticker of its own is paced by. */
	const everyFrame = (tick: () => void): (() => void) => {
		let frame = 0;
		const loop = () => {
			tick();
			frame = requestAnimationFrame(loop);
		};
		frame = requestAnimationFrame(loop);
		return () => cancelAnimationFrame(frame);
	};

	// While it plays the playhead is read on each tick, and the view moves on when the playhead leaves it.
	$effect(() => {
		if (!playing || !clock) {
			ticked = null;
			return;
		}
		const read = clock;
		return (ticker ?? everyFrame)(() => {
			const t = read();
			ticked = t;
			const next = follow(view, t, duration, 0.05);
			if (next !== view) view = next;
		});
	});

	// A recording whose length becomes known (or changes) is shown whole, unless its holder has already chosen a stretch
	// of it to open on.
	let shownFor = -1;
	$effect(() => {
		if (!known || duration === shownFor) return;
		shownFor = duration;
		const current = untrack(() => view);
		if (
			current.end > duration ||
			current.end - current.start <= 0 ||
			(current.start === 0 && current.end === 1)
		)
			view = wholeView(duration);
	});

	function point(e: PointerEvent | WheelEvent): { x: number; y: number } {
		const box = host?.getBoundingClientRect();
		return { x: e.clientX - (box?.left ?? 0), y: e.clientY - (box?.top ?? 0) };
	}

	function hit(e: PointerEvent): StripHit {
		const { x, y } = point(e);
		return hitTest({ view, width, rows, wave, x, y });
	}

	let seeking = false;
	let pressed = false;
	function onpointerdown(e: PointerEvent): void {
		if (!known || e.button !== 0) return;
		const h = hit(e);
		pressed = true;
		host?.setPointerCapture(e.pointerId);
		if (onpointer?.('down', h, e)) return;
		if (h.area === 'ruler' || h.area === 'wave' || (h.area === 'row' && !h.span && !h.marker)) {
			seeking = true;
			onseek?.(Math.min(duration, Math.max(0, h.t)));
		}
	}
	function onpointermove(e: PointerEvent): void {
		hover = point(e);
		if (!pressed) return;
		const h = hit(e);
		if (seeking) onseek?.(Math.min(duration, Math.max(0, h.t)));
		else onpointer?.('move', h, e);
	}
	function onpointerup(e: PointerEvent): void {
		if (!pressed) return;
		pressed = false;
		if (host?.hasPointerCapture(e.pointerId)) host.releasePointerCapture(e.pointerId);
		if (seeking) seeking = false;
		else onpointer?.('up', hit(e), e);
	}

	function onwheel(e: WheelEvent): void {
		if (!known) return;
		const { x } = point(e);
		const at = view.start + (x / Math.max(1, width)) * (view.end - view.start);
		if (e.ctrlKey || e.metaKey) {
			e.preventDefault();
			view = zoomAt(view, at, Math.exp(-Math.max(-60, Math.min(60, e.deltaY)) * 0.01), duration);
		} else if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
			e.preventDefault();
			const delta = e.shiftKey && e.deltaX === 0 ? e.deltaY : e.deltaX;
			view = panBy(view, (delta / Math.max(1, width)) * (view.end - view.start), duration);
		}
	}

	function onkeydown(e: KeyboardEvent): void {
		if (!known || e.ctrlKey || e.metaKey || e.altKey) return;
		if (e.key === '+' || e.key === '=') view = zoomAt(view, playhead, 1.5, duration);
		else if (e.key === '-' || e.key === '_') view = zoomAt(view, playhead, 1 / 1.5, duration);
		else if (e.key === '0') view = wholeView(duration);
		else return;
		e.preventDefault();
		e.stopPropagation();
	}

	/** A tick's time as a clock reads it, with tenths when the view is short enough to need them. */
	function tickLabel(t: number, v: TimeView): string {
		const whole = Math.floor(t + 1e-6);
		const tenths = Math.round((t - whole) * 10);
		return v.end - v.start < 20 && tenths > 0
			? `${formatClock(whole)}.${tenths}`
			: formatClock(whole);
	}

	// A row of turns names its spans: the one under the pointer, or while the strip has the focus the one at the playhead,
	// shown over the row, and the one at the playhead said to a screen reader.
	let hover = $state<{ x: number; y: number } | null>(null);
	let focused = $state(false);
	const turnRows = $derived(layout(rows, wave).filter(({ row }) => row.turns));
	const named = $derived.by(() => {
		if (hover) {
			const h = hitTest({ view, width, rows, wave, x: hover.x, y: hover.y, grab: 0 });
			const at = h.area === 'row' ? turnRows.find(({ row }) => row.id === h.row) : undefined;
			if (h.area === 'row' && at && h.span?.label) return { span: h.span, top: at.top, x: hover.x };
		}
		if (!focused) return null;
		for (const { row, top } of turnRows) {
			const span = spanAtTime(row, playhead);
			if (span?.label) return { span, top, x: xOf(view, playhead, width) };
		}
		return null;
	});
	const speaking = $derived.by(() => {
		if (!focused) return '';
		for (const { row } of turnRows) {
			const span = spanAtTime(row, playhead);
			if (span?.label) return `${row.label}: ${span.label}`;
		}
		return '';
	});

	const tickLabels = $derived(width > 0 && known ? ticks(view, width) : []);
	const rowTops = $derived(new Map(layout(rows, wave).map(({ top, row }) => [row.id, top])));
	const zoomed = $derived(known && view.end - view.start < duration - 1e-6);
</script>

<!-- The rows' names in a gutter of their own, which no row draws under, beside the time axis; there from the first
     frame, so the axis does not narrow under a pointer when the rows arrive. -->
<div class={['flex w-full', className]} style:height={`${height}px`}>
	<div class="relative shrink-0" style:width={`${GUTTER}px`} data-testid="strip-gutter">
		{#each rows as row (row.id)}
			<span
				class="text-muted-foreground absolute right-1 left-0 truncate px-1 text-[10px] leading-4"
				style:top={`${(rowTops.get(row.id) ?? 0) + 2}px`}
				title={row.label}
			>
				{row.label}
			</span>
		{/each}
	</div>
	<!-- One focusable group: its keys zoom, and every row it draws is listed for a screen reader as its label. -->
	<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
	<div
		bind:this={host}
		bind:clientWidth={width}
		class="focus-visible:ring-ring relative h-full min-w-0 flex-1 touch-none outline-none select-none focus-visible:ring-2"
		role="group"
		aria-label={label}
		aria-roledescription="time line"
		tabindex="0"
		data-testid="time-strip"
		data-view={`${view.start.toFixed(2)}-${view.end.toFixed(2)}`}
		data-ready={known && drawable && (waveform !== null || wave === 0) ? 'true' : 'false'}
		{onpointerdown}
		{onpointermove}
		{onpointerup}
		onpointerleave={() => (hover = null)}
		onfocus={() => (focused = true)}
		onblur={() => (focused = false)}
		onpointercancel={onpointerup}
		{onwheel}
		{onkeydown}
	>
		<canvas bind:this={canvas} class="absolute inset-0 h-full w-full" aria-hidden="true"></canvas>
		{#if failure}
			<!-- Its own presses are not the strip's: Try again asks for the app's device, and seeks nothing. -->
			<div
				class="absolute inset-x-2 top-5 flex items-center gap-2"
				role="presentation"
				onpointerdown={(e) => e.stopPropagation()}
			>
				<p class="text-muted-foreground text-xs" role="status">
					{failure}: the time line draws with WebGPU.
				</p>
				<Button variant="outline" size="sm" onclick={() => renderer?.retry()}>Try again</Button>
			</div>
		{/if}
		<!-- The ruler's times. -->
		<div
			class="pointer-events-none absolute inset-x-0 top-0"
			style:height={`${RULER}px`}
			aria-hidden="true"
		>
			{#each tickLabels as t (t)}
				{@const x = xOf(view, t, width)}
				<!-- Kept inside the strip at its ends, and clear of the zoomed stretch's label at the top right. -->
				{#if x > 14 && x < width - (zoomed ? 96 : 14)}
					<span
						class="text-muted-foreground absolute top-0 -translate-x-1/2 text-[10px] tabular-nums"
						style:left={`${x}px`}>{tickLabel(t, view)}</span
					>
				{/if}
			{/each}
		</div>
		{#if wave > 0 && waveNote}
			<p
				class="text-muted-foreground pointer-events-none absolute inset-x-2 text-xs"
				style:top={`${RULER + wave / 2 - 8}px`}
				data-testid="wave-note"
			>
				{waveNote}
			</p>
		{/if}
		{@render overlay?.({ view, width, top: (row) => rowTops.get(row) ?? 0 })}
		{#if named}
			<span
				class="bg-popover text-popover-foreground border-border pointer-events-none absolute z-10 -translate-x-1/2 -translate-y-full rounded border px-1.5 py-0.5 text-[11px] whitespace-nowrap tabular-nums shadow-sm"
				style:left={`${Math.min(width - 60, Math.max(60, named.x))}px`}
				style:top={`${named.top}px`}
				aria-hidden="true"
				data-testid="strip-named"
			>
				{named.span.label} · {formatClock(named.span.start)}–{formatClock(named.span.end)}
			</span>
		{/if}
		{#if zoomed}
			<span
				class="bg-background/80 text-muted-foreground pointer-events-none absolute top-0 right-1 rounded px-1 text-[10px] tabular-nums"
				data-testid="strip-zoom"
			>
				{formatClock(view.start)}–{formatClock(view.end)}
			</span>
		{/if}
		<!-- What the canvas draws, for a reader that cannot see it: the stretch shown and each row with what it holds. -->
		<div class="sr-only" data-testid="strip-summary">
			<p>{formatClock(view.start)} to {formatClock(view.end)} shown</p>
			<p aria-live="polite" data-testid="strip-speaking">{speaking}</p>
			<ul>
				{#each rows as row (row.id)}
					<li
						data-row={row.id}
						data-spans={row.spans.length}
						data-markers={row.markers?.length ?? 0}
					>
						{row.label || row.id}: {row.spans.length} stretch{row.spans.length === 1
							? ''
							: 'es'}{row.markers?.length
							? `, ${row.markers.length} keyframe${row.markers.length === 1 ? '' : 's'}`
							: ''}
					</li>
				{/each}
			</ul>
		</div>
		{#if meter && drawable}
			<!-- Top right, over the ruler: the zoomed stretch's label moves left of it while it is shown. -->
			<PerfReadout {meter} class={`absolute top-0 z-20 ${zoomed ? 'right-24' : 'right-1'}`} />
		{/if}
	</div>
</div>
