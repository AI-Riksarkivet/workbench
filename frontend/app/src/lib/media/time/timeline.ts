/**
 * The time axis a recording's viewers share: its clock, its spans (segments, transcript lines, words) and
 * which span the playhead is in. Pure, and named in no dataset's terms.
 */

/** A stretch of a recording, in seconds. */
export interface Span {
	start: number;
	end: number;
}

/** Seconds as a clock reads: `m:ss`, or `h:mm:ss` from an hour on. */
export function formatClock(seconds: number): string {
	const total = Math.max(0, Math.round(Number.isFinite(seconds) ? seconds : 0));
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const sec = total % 60;
	const pad = (n: number) => String(n).padStart(2, '0');
	return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

/**
 * Seconds to the frame, as a labeling transport reads them: the frame shown at `seconds`, its number counted from 0 at
 * `fps` (`frameAt`), and the clock at that frame's start with hundredths (`m:ss.cc`, `h:mm:ss.cc`), which tell apart
 * every frame up to 50 a second. A frame's start is what identifies it, wherever in the frame the element's clock is (a
 * step seeks to a frame's middle). Without a rate (`fps` 0) the number is 0 and the clock is `seconds`.
 */
export function formatFrameClock(seconds: number, fps: number): { clock: string; frame: number } {
	const t = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
	const frame = fps > 0 ? frameAt(t, fps) : 0;
	const hundredths = Math.round((fps > 0 ? frame / fps : t) * 100);
	const whole = Math.floor(hundredths / 100);
	const clock = `${formatClock(whole)}.${String(hundredths % 100).padStart(2, '0')}`;
	return { clock, frame };
}

/** The frame shown at `seconds` at `fps`, counted from 0: a frame's time is its start, so the frame whose span holds the
 *  moment. A micro-second's slack keeps a moment computed as a frame's exact start (600 s at 30000/1001 is frame
 *  17 982.000) from reading as the frame before it. */
const frameAt = (seconds: number, fps: number): number =>
	Math.max(0, Math.floor(seconds * fps + 1e-6));

/**
 * The scrubber's positions: a fixed number over any length, so a seek slider costs the same for six seconds as for
 * four hours (a slider computes something per step it can take, and one step per hundredth of a second over an hour is
 * 360,000 of them). A thousand is finer than a pixel on any track narrower than a thousand pixels, so a press lands on
 * the time under the pointer, and the keys step in seconds rather than in positions.
 */
export const SCRUB_STEPS = 1000;

const unit = (x: number): number => Math.min(1, Math.max(0, Number.isFinite(x) ? x : 0));

/** The scrubber's position for time `t` of a recording `length` seconds long; 0 while the length is not known. */
export const scrubPosition = (t: number, length: number): number =>
	length > 0 ? Math.round(unit(t / length) * SCRUB_STEPS) : 0;

/** The time the scrubber's `position` stands for in a recording `length` seconds long. */
export const scrubTime = (position: number, length: number): number =>
	unit(position / SCRUB_STEPS) * Math.max(0, length);

/**
 * The span the playhead at `t` is in: the one whose `[start, end)` holds it, else, in a gap between spans (the
 * silence between two segments), the last one that began before it, so a view that follows the playhead stays
 * where it is. -1 before the first span begins. Spans are in order of their start.
 */
export function spanAt(spans: readonly Span[], t: number): number {
	let lo = 0;
	let hi = spans.length - 1;
	let before = -1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		const span = spans[mid];
		if (span === undefined) break;
		if (t < span.start) hi = mid - 1;
		else {
			before = mid;
			if (t < span.end) return mid;
			lo = mid + 1;
		}
	}
	return before;
}
