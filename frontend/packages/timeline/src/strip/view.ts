/**
 * A view of a recording's time axis: the stretch `[start, end)` seconds drawn across a width, zoomed and scrolled.
 * Every lane under a recording (the waveform, the segments, the regions, a track's keyframes) is drawn through the same
 * view, so a moment is at the same x in all of them. Pure.
 */

export interface TimeView {
	start: number;
	end: number;
}

/** The shortest stretch a view shows where its holder names no bound of its own: a tenth of a second. The time strip
 *  names its own, from its time base (`axis.ts` `shortestSpan`). */
const MIN_SPAN = 0.1;

/** The whole recording, or one second while its length is not known. */
export const wholeView = (duration: number): TimeView => ({
	start: 0,
	end: duration > 0 ? duration : 1,
});

/** `view` held inside `[0, duration]`, no shorter than `shortest` (nor longer than the recording). */
export function clampView(view: TimeView, duration: number, shortest = MIN_SPAN): TimeView {
	const total = duration > 0 ? duration : 1;
	const span = Math.min(total, Math.max(shortest, view.end - view.start));
	const start = Math.min(Math.max(0, view.start), total - span);
	return { start, end: start + span };
}

/** The view zoomed by `factor` (above 1 closer) about the moment `at`, which stays where it was on the axis. */
export function zoomAt(
	view: TimeView,
	at: number,
	factor: number,
	duration: number,
	shortest = MIN_SPAN,
): TimeView {
	const total = duration > 0 ? duration : 1;
	// The span is bounded before the view is placed, so a zoom stopped at its bound still keeps `at` where it was.
	const span = Math.min(total, Math.max(shortest, (view.end - view.start) / factor));
	const f = view.end > view.start ? (at - view.start) / (view.end - view.start) : 0.5;
	return clampView({ start: at - f * span, end: at - f * span + span }, duration, shortest);
}

/** The view moved by `seconds` (later when positive), its length as it is. */
export const panBy = (view: TimeView, seconds: number, duration: number): TimeView =>
	clampView({ start: view.start + seconds, end: view.end + seconds }, duration, 0);

/** The view moved just enough to show `t`, its length as it is, with `margin` of it kept on the side `t` comes in
 *  from. */
export function follow(view: TimeView, t: number, duration: number, margin = 0.1): TimeView {
	const span = view.end - view.start;
	if (t < view.start)
		return clampView({ start: t - span * margin, end: t - span * margin + span }, duration, 0);
	if (t > view.end)
		return clampView({ start: t - span * (1 - margin), end: t + span * margin }, duration, 0);
	return view;
}

/** The view with the stretch from `start` to `end` in it whole, `margin` of the view clear on either side: as it is where
 *  that is so already, moved as little as it takes, or, where the stretch does not fit, as close as it does. */
export function showing(
	view: TimeView,
	start: number,
	end: number,
	duration: number,
	margin = 0.05,
): TimeView {
	const span = Math.max(view.end - view.start, (end - start) / (1 - 2 * margin));
	const clear = span * margin;
	const from = Math.min(start - clear, Math.max(end + clear - span, view.start));
	return clampView({ start: from, end: from + span }, duration, 0);
}

/** How fast a view scrolls under a pointer held `past` pixels beyond its edge (before it where negative), in pixels a
 *  second: slowly just past it, faster further out, never so fast that what goes by cannot be seen. */
export const edgeSpeed = (past: number): number =>
	Math.sign(past) * Math.min(600, 60 + 6 * Math.abs(past));

/** Where `t` falls across a width of `width` pixels. */
export const xOf = (view: TimeView, t: number, width: number): number =>
	((t - view.start) / (view.end - view.start)) * width;
