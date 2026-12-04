/**
 * What a recording's time strip draws, as data, and the rectangles it is drawn with. The strip (`TimeStrip.svelte`) is a
 * ruler, the waveform and any number of rows of spans and markers (speakers, segments, a labeling layer's regions, a
 * track's keyframes), all through one `TimeView`; this module lays them out and turns them into rectangles for
 * `#lib/gpu/rects.ts`. Pure apart from the colours, which the caller resolves.
 */
import { RECT_FLOATS } from '#lib/gpu/rects.ts';
import { columnsFor, LEVELS, type Waveform } from './waveform/peaks.ts';
import { xOf, type TimeView } from './view.ts';

export type Rgba = readonly [number, number, number, number];

/** A stretch on a row. */
export interface StripSpan {
	key: string;
	start: number;
	end: number;
	/** Its own fill; none fills it with the strip's part tones, alternating with its neighbours on the row, so spans end
	 *  to end (a document's parts) stay told apart with no line between them. */
	colour?: Rgba;
	label?: string;
	selected?: boolean;
	/** Drawn as an outline only: a stretch nobody marked yet (an unlabelled region) reads as unfinished. */
	hollow?: boolean;
}

/** A moment on a row: a track's keyframe. */
export interface StripMarker {
	key: string;
	t: number;
	colour: Rgba;
	selected?: boolean;
	/** Drawn as a thin tick rather than a diamond: one of many keyframes on a lane that stands for several tracks. */
	tick?: boolean;
}

export interface StripRow {
	id: string;
	label: string;
	height: number;
	spans: readonly StripSpan[];
	markers?: readonly StripMarker[];
	/** Each span's ends drawn in its own colour: a labeling layer's regions, whose ends are taken and dragged. Without it
	 *  a span is its fill alone, and only the selected one (or a hollow one) is outlined. */
	edges?: boolean;
	/** A row of turns, who speaks when: each span drawn solid in its own colour (which stands at 3:1 against the panel,
	 *  where a tint would not), a pixel of the panel left between neighbours so two turns that meet stay two, and each
	 *  span's label named on hover and for the span at the playhead (`TimeStrip.svelte`). */
	turns?: boolean;
}

export const RULER = 18;
/** The waveform lane's height when a strip names none. */
export const WAVE = 64;

/** Each row's top, from the strip's top: the ruler, the waveform (`wave` pixels tall, 0 for none), then the rows. */
export function layout(rows: readonly StripRow[], wave: number): { top: number; row: StripRow }[] {
	let top = RULER + wave;
	return rows.map((row) => {
		const at = { top, row };
		top += row.height;
		return at;
	});
}

export const stripHeight = (rows: readonly StripRow[], wave: number): number =>
	RULER + wave + rows.reduce((h, r) => h + r.height, 0);

/** The ruler's ticks: a step from a list a clock reads well in, the smallest at least `minPx` apart. */
export function ticks(view: TimeView, width: number, minPx = 72): number[] {
	const steps = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
	const span = view.end - view.start;
	const step = steps.find((s) => (s / span) * width >= minPx) ?? 3600;
	const out: number[] = [];
	for (let t = Math.ceil(view.start / step) * step; t <= view.end + 1e-9; t += step)
		out.push(Number(t.toFixed(3)));
	return out;
}

/** The palette a strip draws with, each a theme token resolved to RGBA. */
export interface StripColours {
	/** The waveform's peaks, and its RMS drawn over them. */
	wave: Rgba;
	waveRms: Rgba;
	waveCut: Rgba;
	/** The waveform's zero line, which is all silence draws. */
	baseline: Rgba;
	lane: Rgba;
	tick: Rgba;
	playhead: Rgba;
	selection: Rgba;
	/** The two fills a row's spans without a colour of their own alternate between. */
	parts: readonly [Rgba, Rgba];
}

/** What a document's parts on the strip are, by what they hold: the lines the transcript shows, or stretches. */
export const partsLabel = (parts: readonly { text?: string | null }[]): string =>
	parts.some((p) => (p.text ?? '').trim() !== '') ? 'Transcript' : 'Segments';

/** The strip as rectangles (`RECT_FLOATS` floats each), back to front: everything but the playhead, which moves on
 *  every frame of a playing recording while none of this does (`playheadRect`). */
export function stripRects(opts: {
	view: TimeView;
	width: number;
	rows: readonly StripRow[];
	waveform: Waveform | null;
	/** The waveform lane's height; 0 for none. */
	wave: number;
	colours: StripColours;
}): { rects: Float32Array; count: number } {
	const { view, width, rows, waveform, wave, colours } = opts;
	const out: number[] = [];
	const push = (x0: number, y0: number, x1: number, y1: number, c: Rgba) => {
		const a = Math.max(0, Math.min(width, Math.min(x0, x1)));
		const b = Math.max(0, Math.min(width, Math.max(x0, x1)));
		if (b - a <= 0 || y1 <= y0) return;
		out.push(a, y0, b, y1, c[0], c[1], c[2], c[3]);
	};
	const x = (t: number) => xOf(view, t, width);
	for (const t of ticks(view, width)) push(x(t) - 0.5, RULER - 6, x(t) + 0.5, RULER, colours.tick);
	if (wave > 0) {
		// The levels are on a decibel scale, each the fraction of half the lane it reaches from the zero line.
		const mid = RULER + wave / 2;
		const amp = wave / 2 - 1;
		if (waveform && waveform.audio) {
			const columns = Math.max(1, Math.floor(width));
			const values = columnsFor(waveform, view.start, view.end, columns);
			for (let c = 0; c < columns; c += 1) {
				const neg = values[c * LEVELS] ?? Number.NaN;
				const pos = values[c * LEVELS + 1] ?? Number.NaN;
				const rms = values[c * LEVELS + 2] ?? Number.NaN;
				if (Number.isNaN(neg) || Number.isNaN(pos)) continue;
				push(c, mid - pos * amp, c + 1, mid + neg * amp, colours.wave);
				if (rms > 0) push(c, mid - rms * amp, c + 1, mid + rms * amp, colours.waveRms);
			}
			// What the decode did not reach is shaded, so a cut waveform never reads as silence.
			if (waveform.covered < waveform.duration)
				push(x(waveform.covered), RULER, x(waveform.duration), RULER + wave, colours.waveCut);
		}
		push(0, mid - 0.5, width, mid + 0.5, colours.baseline);
	}
	for (const { top, row } of layout(rows, wave)) {
		push(0, top + row.height - 1, width, top + row.height, colours.lane);
		const y0 = top + 2;
		const y1 = top + row.height - 3;
		row.spans.forEach((s, i) => {
			if (s.end < view.start || s.start > view.end) return;
			const fill = s.colour ?? colours.parts[i % 2] ?? colours.parts[0];
			const [r, g, b, a] = fill;
			if (!s.hollow) {
				// A span of its own colour is tinted, so the strip shows through; the part tones and a turn are drawn as
				// they are.
				const alpha = s.colour && !row.turns ? a * (s.selected ? 0.75 : 0.45) : a;
				const x0 = x(s.start);
				const x1 = x(s.end);
				push(x0, y0, row.turns && x1 - x0 > 2 ? x1 - 1 : x1, y1, [r, g, b, alpha]);
			}
			const outlined = s.selected || s.hollow;
			if (!outlined && !row.edges) return;
			const edge: Rgba = s.selected ? colours.selection : [r, g, b, 1];
			const w = s.selected ? 2 : 1;
			push(x(s.start), y0, x(s.start) + w, y1, edge);
			push(x(s.end) - w, y0, x(s.end), y1, edge);
			if (outlined) {
				push(x(s.start), y0, x(s.end), y0 + w, edge);
				push(x(s.start), y1 - w, x(s.end), y1, edge);
			}
		});
		for (const m of row.markers ?? []) {
			if (m.t < view.start || m.t > view.end) continue;
			const cx = x(m.t);
			const cy = top + row.height / 2;
			if (m.tick) {
				push(cx - 1, top + 4, cx + 1, top + row.height - 4, m.colour);
				continue;
			}
			const r = m.selected ? 6 : 4.5;
			// A diamond, in three bands: wide in the middle, narrower above and below.
			const c = m.selected ? colours.selection : m.colour;
			push(cx - r, cy - r / 3, cx + r, cy + r / 3, c);
			push(cx - (r * 2) / 3, cy - (r * 2) / 3, cx + (r * 2) / 3, cy + (r * 2) / 3, c);
			push(cx - r / 3, cy - r, cx + r / 3, cy + r, c);
		}
	}
	return { rects: new Float32Array(out), count: out.length / RECT_FLOATS };
}

/** The playhead as one rectangle, drawn over the strip's own (`stripRects`): two pixels wide over the strip's whole
 *  `height`, and of no width, so nothing, while the playhead is outside the view. */
export function playheadRect(
	view: TimeView,
	width: number,
	height: number,
	playhead: number,
	colour: Rgba,
): Float32Array {
	const px = xOf(view, playhead, width);
	const x0 = Math.max(0, Math.min(width, px - 1));
	const x1 = Math.max(0, Math.min(width, px + 1));
	return new Float32Array([x0, 0, x1, height, colour[0], colour[1], colour[2], colour[3]]);
}

/** What a pointer at (`x`, `y`) is over: the ruler, the waveform, a row (and on it a span, near which of its edges, or
 *  a marker). */
export type StripHit =
	| { area: 'ruler' | 'wave'; t: number }
	| {
			area: 'row';
			t: number;
			row: string;
			span: StripSpan | null;
			edge: 'start' | 'end' | null;
			marker: StripMarker | null;
	  };

/** The span of `row` at time `t`: the last one that began at or before it and has not ended. */
export function spanAtTime(row: StripRow, t: number): StripSpan | null {
	let found: StripSpan | null = null;
	for (const s of row.spans) if (s.start <= t && t < s.end) found = s;
	return found;
}

export function hitTest(opts: {
	view: TimeView;
	width: number;
	rows: readonly StripRow[];
	wave: number;
	x: number;
	y: number;
	/** How near an edge, in pixels, a press takes the edge rather than the span. */
	grab?: number;
}): StripHit {
	const { view, width, rows, wave, x, y, grab = 6 } = opts;
	const t = view.start + (x / width) * (view.end - view.start);
	if (y < RULER) return { area: 'ruler', t };
	if (y < RULER + wave) return { area: 'wave', t };
	for (const { top, row } of layout(rows, wave)) {
		if (y < top || y >= top + row.height) continue;
		const marker =
			(row.markers ?? []).find((m) => Math.abs(xOf(view, m.t, width) - x) <= grab) ?? null;
		const near = (s: StripSpan) =>
			Math.min(Math.abs(xOf(view, s.start, width) - x), Math.abs(xOf(view, s.end, width) - x));
		const inside = row.spans.filter(
			(s) => xOf(view, s.start, width) - grab <= x && x <= xOf(view, s.end, width) + grab,
		);
		const span = inside.sort((a, b) => near(a) - near(b))[0] ?? null;
		let edge: 'start' | 'end' | null = null;
		if (span) {
			const ds = Math.abs(xOf(view, span.start, width) - x);
			const de = Math.abs(xOf(view, span.end, width) - x);
			if (Math.min(ds, de) <= grab) edge = ds <= de ? 'start' : 'end';
		}
		return { area: 'row', t, row: row.id, span, edge, marker };
	}
	return { area: 'ruler', t };
}
