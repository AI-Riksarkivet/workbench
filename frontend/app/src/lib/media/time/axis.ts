/**
 * The time strip's axis as it is drawn (`docs/design/renderer.md` §5.1, §5.3): a view in seconds placed on the
 * recording's own grid of pixel columns, and the whole numbers the GPU is given.
 *
 * - **Columns are counted from the recording's start, never from the view's edge.** A view is drawn `columns` device
 *   pixels wide, each column lasting `columnSeconds`; column `j` of the recording is `[j, j + 1) × columnSeconds`,
 *   and the view begins on a whole column (`first`). A view scrolled by whole pixels shows the same columns shifted,
 *   so nothing drawn per column (the waveform's buckets, a density count) changes shape while it is only scrolled.
 * - **With a waveform, a column is a whole number of 1/65,536 buckets** (`bucketsQ`), so the shader finds a column's
 *   buckets in whole numbers (`strip-wave.fragment.wgsl`): column `j` holds the positions `[j × bucketsQ,
 *   (j + 1) × bucketsQ)`. The drawn bucket's width is the least of the ladder 1, 2, 3, 4, 6, 8, 12, 16, 24, … base
 *   buckets (a power of two, or three times one) that is no narrower than a column (`ladder`), so it changes only
 *   when the zoom crosses a step.
 * - **A time is a whole number of the strip's units** (a sample, a frame: `time-base.ts`), given to the GPU as two
 *   32-bit words; the view's origin is a whole unit and a fraction, subtracted there before anything is a float
 *   (`unitOrigin`, `words`), so an edge at 2 h 59 min is as steady as one at 0 s.
 * - **Past `STEP_PIXELS` CSS pixels a bucket the waveform is drawn as steps** (`steps`): each bucket a flat step
 *   exactly as wide as it is, its edges where the bucket's are, counted from the recording's start. The strip invents
 *   no detail between buckets and interpolates nothing.
 * - **The zoom stops where one unit of the strip's time base is `UNIT_PIXELS` CSS pixels wide** (`shortestSpan`): a
 *   sample of a recording, a frame of a film, so every unit a label's time can be is a place the pointer reaches, and
 *   nothing closer shows anything more. It stops sooner where the recording would be more than `MAX_COLUMNS` device
 *   columns long, which is what the shaders' 32-bit column numbers carry.
 *
 * Pure: no element, no GPU.
 */
import type { TimeBase } from './time-base.ts';
import type { TimeView } from './view.ts';

/** What a waveform's buckets are counted in: the stream's samples a second, and the samples one bucket spans. */
export interface WaveGrid {
	sampleRate: number;
	samplesPerBucket: number;
}

/** The parts of a bucket a column's width is counted in. */
export const BUCKET_PARTS = 65_536;
/** From this many CSS pixels a bucket on, the waveform is drawn as steps, one a bucket. */
const STEP_PIXELS = 2;
/** The widest one unit of the strip's time base is drawn, in CSS pixels: a film's frame is wide enough that two
 *  neighbouring keyframes' diamonds (9 pixels) stand apart and 51 frames cross a 1,228-pixel strip (2 s at 25 a
 *  second), and a recording's sample is a place a pointer holds without effort. */
const UNIT_PIXELS = 24;
/** The most device columns a recording is asked to be long at the closest zoom: a column's number, counted from the
 *  recording's start, is a 32-bit word in the shaders (`strip-wave.fragment.wgsl`). Half its range, because a column
 *  is a whole number of bucket parts and `axisOf` may draw one up to three quarters of a part finer than asked: 1.75
 *  times the columns at the most, which is still under 2³². */
const MAX_COLUMNS = 2 ** 31;

/**
 * The shortest stretch a strip `width` CSS pixels wide shows of a recording `duration` seconds long: where one unit is
 * `UNIT_PIXELS` wide. The unit is `base`'s, or the sound's sample where the strip draws a waveform and the base is
 * finer than it (a player counting in microseconds, a film's 90 kHz timescale): nothing is to be seen or placed
 * between two samples. It stops sooner where a device column would be less than one of a bucket's `BUCKET_PARTS`
 * parts (a bucket of more than 2,730 samples at one device pixel a CSS pixel), or the recording more than
 * `MAX_COLUMNS` columns long: an hour of 48 kHz at 12.4 device pixels a sample, three hours at 4.1.
 */
export function shortestSpan(
	width: number,
	dpr: number,
	base: TimeBase,
	grid: WaveGrid | null,
	duration: number,
): number {
	const unit = Math.max(base.num / base.den, grid ? 1 / grid.sampleRate : 0);
	const columnSeconds = Math.max(
		unit / (UNIT_PIXELS * dpr),
		grid ? grid.samplesPerBucket / grid.sampleRate / BUCKET_PARTS : 0,
		Math.max(0, duration) / MAX_COLUMNS,
	);
	return Math.max(0, width) * dpr * columnSeconds;
}

/** Whether `axis` is the closest the strip shows: a view of the `shortest` stretch would be drawn on these columns. */
export function closest(
	axis: Axis,
	width: number,
	grid: WaveGrid | null,
	shortest: number,
): boolean {
	const asked = axisOf(
		{ start: axis.start, end: axis.start + shortest },
		width,
		axis.dpr,
		grid,
		axis,
	);
	return asked.columnSeconds >= axis.columnSeconds;
}

/** Whether a waveform on `axis` is drawn as steps: a bucket is `STEP_PIXELS` CSS pixels wide or more. */
export const steps = (axis: Axis): boolean =>
	axis.bucketsQ > 0 && axis.bucketsQ * STEP_PIXELS * axis.dpr <= BUCKET_PARTS;

/** A view as the strip draws it. */
export interface Axis {
	/** Device pixels across. */
	columns: number;
	/** Device pixels to a CSS pixel. */
	dpr: number;
	/** The seconds one column lasts. */
	columnSeconds: number;
	/** The view's first column, counted from the recording's start. */
	first: number;
	/** `BUCKET_PARTS`ths of a waveform bucket in one column; 0 where the strip draws no waveform. */
	bucketsQ: number;
	/** The stretch drawn, in seconds: `first × columnSeconds`, and `columns` columns on. */
	start: number;
	end: number;
}

/**
 * `view` over `width` CSS pixels at `dpr`, on the recording's column grid. `held` is the axis drawn before: a view
 * that asks for the same zoom to within a rounding (a scroll, whose span is the same up to its last bits) keeps that
 * axis's column width exactly, so a scroll never changes what a column holds.
 */
export function axisOf(
	view: TimeView,
	width: number,
	dpr: number,
	grid: WaveGrid | null,
	held: Axis | null,
): Axis {
	const columns = Math.max(1, Math.round(width * dpr));
	const span = Math.max(1e-9, view.end - view.start);
	const sameSize = held !== null && held.columns === columns && held.dpr === dpr;
	let bucketsQ = 0;
	let columnSeconds = span / columns;
	if (grid !== null) {
		const bucketSeconds = grid.samplesPerBucket / grid.sampleRate;
		const asked = (columnSeconds / bucketSeconds) * BUCKET_PARTS;
		bucketsQ =
			sameSize && held.bucketsQ > 0 && Math.abs(asked - held.bucketsQ) < 0.75
				? held.bucketsQ
				: Math.min(0xffff_ffff, Math.max(1, Math.round(asked)));
		columnSeconds = (bucketsQ / BUCKET_PARTS) * bucketSeconds;
	} else if (
		sameSize &&
		held.bucketsQ === 0 &&
		Math.abs(columnSeconds / held.columnSeconds - 1) < 1e-9
	)
		columnSeconds = held.columnSeconds;
	const first = Math.max(0, Math.round(view.start / columnSeconds));
	if (
		sameSize &&
		held.first === first &&
		held.bucketsQ === bucketsQ &&
		held.columnSeconds === columnSeconds
	)
		return held;
	const start = first * columnSeconds;
	return {
		columns,
		dpr,
		columnSeconds,
		first,
		bucketsQ,
		start,
		end: start + columns * columnSeconds,
	};
}

/** A step of the bucket ladder: the drawn bucket is `2^level` base buckets, or three times that. */
export interface Ladder {
	level: number;
	triple: boolean;
}

/** The least width of the ladder 1, 2, 3, 4, 6, 8, 12, … that is no narrower than a column of `bucketsQ`. */
export function ladder(bucketsQ: number): Ladder {
	if (bucketsQ <= BUCKET_PARTS) return { level: 0, triple: false };
	for (let level = 1; level < 32; level += 1) {
		if (2 ** level * BUCKET_PARTS >= bucketsQ) return { level, triple: false };
		if (3 * 2 ** (level - 1) * BUCKET_PARTS >= bucketsQ) return { level: level - 1, triple: true };
	}
	return { level: 31, triple: false };
}

/** The base buckets one drawn bucket of `step` spans. */
export const ladderWidth = (step: Ladder): number => (step.triple ? 3 : 1) * 2 ** step.level;

/** A moment in a strip's units: the whole unit it falls in, and how far into it. */
export interface UnitMoment {
	unit: number;
	fraction: number;
}

/** The moment `seconds` in units of `base`. */
export function unitMoment(seconds: number, base: TimeBase): UnitMoment {
	const units = Math.max(0, (seconds * base.den) / base.num);
	const unit = Math.floor(units);
	return { unit, fraction: units - unit };
}

/** The units of `base` in one CSS pixel of `axis`. */
export const unitsPerPixel = (axis: Axis, base: TimeBase): number =>
	(axis.columnSeconds * axis.dpr * base.den) / base.num;

/** A whole number below 2⁶⁴ as its low and high 32-bit words. */
export function words(unit: number): [number, number] {
	const whole = Math.max(0, Math.floor(unit));
	return [whole % 4_294_967_296, Math.floor(whole / 4_294_967_296)];
}

/** Where unit `unit` of `base` is drawn on `axis`, in CSS pixels from its left edge. */
export function pixelOf(axis: Axis, unit: number, base: TimeBase): number {
	const origin = unitMoment(axis.start, base);
	return (unit - origin.unit - origin.fraction) / unitsPerPixel(axis, base);
}
