/**
 * A label's time as the annotator stores it (`docs/PUBLISHED-LABELS.md` § Time): a whole number of its media's own
 * units, a frame at the film's frame rate or a sample at the recording's sample rate, and the time base one unit lasts
 * (`num`/`den` seconds). The canvas holds every time it draws, matches and saves as such a number, so a keyframe on
 * frame 269,999 of a 25 fps film is that frame and no other, and two keyframes are on one frame when their numbers are
 * equal. The base is the item's, which its dataset declares and the annotator names with the rows (`declaredBase`).
 * Seconds appear only where the media element and the time strip speak them: the element's clock read into a unit
 * (`unitAt`, `nearestUnit`), and a unit drawn or sought (`secondsOf`, `unitMiddle`).
 *
 * Pure: no element, no clock.
 */

/** What one unit lasts: `num`/`den` seconds, in lowest terms (`workbench.media_time.TimeBase`). */
export interface TimeBase {
	num: number;
	den: number;
}

/** Whether two time bases are the same. */
const sameBase = (a: TimeBase, b: TimeBase): boolean => a.num === b.num && a.den === b.den;

/** The moment `unit` begins, in seconds: where the strip draws it. */
export const secondsOf = (unit: number, base: TimeBase): number => (unit * base.num) / base.den;

/** The middle of `unit`, in seconds: where a seek to it lands, so it shows that unit whatever rounding the element
 *  applies to the time it is given. */
export const unitMiddle = (unit: number, base: TimeBase): number =>
	((unit + 0.5) * base.num) / base.den;

/** The microsecond, the base a label written in seconds was migrated to (`annotator.item_time`): what the canvas counts in
 *  while the item's own base is not declared, so a row is still drawn where it is. */
export const MICROSECONDS: TimeBase = { num: 1, den: 1_000_000 };

const inMicroseconds = (seconds: number): number => Math.floor(seconds * 1e6) / 1e6;
/** What a media element's clock reads once it is sent to the moment `seconds`: the element counts whole microseconds and
 *  drops what is left of one, on the way in and again on the way out (measured in Chromium 160 on 3,000 seeks: sent to
 *  7.9379375 s it reads 7.937937, to 8.084079166666667 s 8.084078). So a clock is never compared with a moment as it
 *  stands, only with what it reads there. */
const clockReads = (seconds: number): number => inMicroseconds(inMicroseconds(seconds));

/** Whether a media element whose clock reads `clock` has come to the moment `at`, in seconds. */
export const hasReached = (clock: number, at: number): boolean => clock >= clockReads(at);

/** The shortest unit a media element's clock tells from the next: its middle is further from the next one's start than
 *  the clock can fall short, under 2 microseconds. */
const CLOCK_TELLS = 4e-6;

/** The unit the moment `seconds` falls in, counted from 0: the one whose span holds it. For the element's own clock
 *  (`currentTime`, a seek that landed inside a unit), which can be anywhere in a unit, and at a unit's start reads a
 *  hair before it. */
export const unitAt = (seconds: number, base: TimeBase): number => {
	const t = Math.max(0, seconds);
	const unit = Math.floor((t * base.den) / base.num);
	return base.num / base.den >= CLOCK_TELLS && hasReached(t, secondsOf(unit + 1, base))
		? unit + 1
		: unit;
};

/** How much of a unit a media's stated length may be short of a whole number of them: containers round it, to the
 *  millisecond at the coarsest. */
const LENGTH_SLACK = 0.1;
/** The last whole unit of a media `length` seconds long: what is left over, less than a unit, is what its sound goes on
 *  past its last frame. No unit is the last while the length is not known. */
export const lastUnit = (length: number, { num, den }: TimeBase): number =>
	Number.isFinite(length) && length > 0
		? Math.max(0, Math.floor((length * den) / num + LENGTH_SLACK) - 1)
		: Infinity;

/** The frame a film of `length` seconds shows at the moment `seconds`: at its very end, its last. */
export const frameShown = (seconds: number, length: number, base: TimeBase): number =>
	Math.min(unitAt(seconds, base), lastUnit(length, base));

/** The unit whose start is nearest the moment `seconds`. For a moment that is a unit's start as a float holds it: a
 *  presented frame's own time (`mediaTime`, which carries the decoder's rounding, a hair either side of the frame's
 *  start), or the seconds a unit was drawn at and is now let go at. Flooring such a moment just below a start names the
 *  unit before it. */
export const nearestUnit = (seconds: number, base: TimeBase): number =>
	Math.max(0, Math.round((Math.max(0, seconds) * base.den) / base.num));

/** How many whole units `seconds` lasts, at least one: a step of the keyboard's nudge. */
export const unitsIn = (seconds: number, base: TimeBase): number =>
	Math.max(1, Math.round((seconds * base.den) / base.num));

/** `unit` of `from` as the unit of `to` whose start is nearest its start, a half rounding up, in whole numbers so no
 *  float rounds it. A row kept in another base than its media's (a migrated one, in microseconds) sits a hair from a
 *  unit's start, either side: frame 269,999 of a 25 fps film, migrated from float32 seconds, is 10,799,959,961 µs, a
 *  thousandth of a frame before it. The annotator's rule (`workbench.media_time.TimeBase.rebase`). */
export function rebase(unit: number, from: TimeBase, to: TimeBase): number {
	if (sameBase(from, to)) return unit;
	const numerator = BigInt(unit) * BigInt(from.num) * BigInt(to.den);
	const denominator = BigInt(from.den) * BigInt(to.num);
	return Number((2n * numerator + denominator) / (2n * denominator));
}

/** The time base a wire table's metadata names (`time_base`, `num/den`): the item's, as its dataset declares it; null
 *  where it names none or one that is no length. */
export function declaredBase(metadata: ReadonlyMap<string, string> | undefined): TimeBase | null {
	const match = /^(\d{1,10})\/(\d{1,10})$/.exec(metadata?.get('time_base') ?? '');
	if (!match) return null;
	const num = Number(match[1]);
	const den = Number(match[2]);
	return num > 0 && den > 0 ? { num, den } : null;
}
