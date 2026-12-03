/**
 * A recording's waveform as the viewer answers it (`viewer.services.peaks`): per bucket three levels on a decibel scale,
 * the magnitude of its most negative sample, its most positive sample and its RMS, each a byte over `floor_db`..0 dBFS,
 * `rate` buckets a second. The answer is the finest level; the coarser levels a zoomed-out view draws are built here,
 * once, by joining pairs of buckets, so drawing any view reads at most a few buckets per pixel.
 *
 * A level is kept as the fraction of the scale it stands at (0 at or below the floor, 1 at full scale), which is also
 * the fraction of half the lane it is drawn to. Joining buckets takes the larger peak, which on a log scale is the
 * level of the larger magnitude, and the RMS of their joined power, which is not the larger of two RMS levels.
 *
 * Pure: no fetch, no GPU.
 */
import * as v from 'valibot';

export const PeaksSchema = v.object({
	duration: v.number(),
	decoded: v.number(),
	rate: v.pipe(v.number(), v.minValue(0)),
	audio: v.boolean(),
	floor_db: v.pipe(v.number(), v.maxValue(-1)),
	levels: v.string(),
	cut: v.nullable(v.picklist(['bytes', 'length', 'time'])),
});
export type PeaksAnswer = v.InferOutput<typeof PeaksSchema>;

/** Floats per bucket: the negative peak's level, the positive peak's level, the RMS level. */
export const LEVELS = 3;

/** One zoom level: `LEVELS` fractions of the scale per bucket, `rate` buckets a second. */
export interface Level {
	rate: number;
	values: Float32Array;
}

/** The waveform at every zoom: level 0 is the answer's, each next one half as many buckets. */
export interface Waveform {
	duration: number;
	/** The seconds the buckets cover; less than `duration` when the decode was cut. */
	covered: number;
	/** The dBFS a fraction of 0 stands for. */
	floorDb: number;
	levels: Level[];
	cut: PeaksAnswer['cut'];
	audio: boolean;
}

/** The answer's bytes as fractions of the scale, `LEVELS` per bucket. */
export function decodeLevels(base64: string): Float32Array {
	const raw = atob(base64);
	const out = new Float32Array(raw.length);
	for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i) / 255;
	return out;
}

/** The power a fraction of the scale stands for; none at the floor, which stands for anything quieter. */
const powerOf = (fraction: number, floorDb: number): number =>
	fraction <= 0 ? 0 : 10 ** ((floorDb * (1 - fraction)) / 10);

/** The fraction of the scale a power stands at. */
const fractionOf = (power: number, floorDb: number): number =>
	power <= 0 ? 0 : Math.min(1, Math.max(0, 1 - (10 * Math.log10(power)) / floorDb));

/** Buckets `from` to `to` of `values` joined into one: the larger of each peak, the RMS of their mean power. */
function join(
	values: Float32Array,
	from: number,
	to: number,
	floorDb: number,
): [number, number, number] {
	let neg = 0;
	let pos = 0;
	let power = 0;
	for (let b = from; b < to; b += 1) {
		neg = Math.max(neg, values[b * LEVELS] ?? 0);
		pos = Math.max(pos, values[b * LEVELS + 1] ?? 0);
		power += powerOf(values[b * LEVELS + 2] ?? 0, floorDb);
	}
	return [neg, pos, fractionOf(power / Math.max(1, to - from), floorDb)];
}

/** Half as many buckets, each two joined; an odd last bucket stays as it is. */
export function halve(level: Level, floorDb: number): Level {
	const count = level.values.length / LEVELS;
	const n = Math.ceil(count / 2);
	const out = new Float32Array(n * LEVELS);
	for (let i = 0; i < n; i += 1)
		out.set(join(level.values, i * 2, Math.min(count, i * 2 + 2), floorDb), i * LEVELS);
	return { rate: level.rate / 2, values: out };
}

/** The answer as a waveform with its levels, down to one of at most `floor` buckets. */
export function waveformOf(answer: PeaksAnswer, floor = 256): Waveform {
	const levels: Level[] = [{ rate: answer.rate, values: decodeLevels(answer.levels) }];
	for (;;) {
		const last = levels[levels.length - 1];
		if (!last || last.values.length / LEVELS <= floor) break;
		levels.push(halve(last, answer.floor_db));
	}
	return {
		duration: answer.duration,
		covered: answer.decoded,
		floorDb: answer.floor_db,
		levels,
		cut: answer.cut,
		audio: answer.audio,
	};
}

/**
 * The waveform's columns for a view of `[start, end)` seconds drawn `columns` wide: per column its buckets joined,
 * `LEVELS` fractions each, read from the finest level with at least one bucket a column. NaN where the column is past
 * what the buckets cover.
 */
export function columnsFor(
	waveform: Waveform,
	start: number,
	end: number,
	columns: number,
): Float32Array {
	const out = new Float32Array(columns * LEVELS).fill(Number.NaN);
	const span = end - start;
	if (columns <= 0 || !(span > 0)) return out;
	const perColumn = span / columns;
	// The coarsest level still finer than a column, so a column spans one bucket or more and no bucket is skipped.
	let level = waveform.levels[0];
	for (const l of waveform.levels) if (1 / l.rate <= perColumn) level = l;
	if (!level) return out;
	const count = level.values.length / LEVELS;
	for (let c = 0; c < columns; c += 1) {
		const t0 = start + c * perColumn;
		const t1 = t0 + perColumn;
		const b0 = Math.max(0, Math.floor(t0 * level.rate));
		const b1 = Math.min(count, Math.max(b0 + 1, Math.ceil(t1 * level.rate)));
		if (b0 >= count) continue;
		out.set(join(level.values, b0, b1, waveform.floorDb), c * LEVELS);
	}
	return out;
}
