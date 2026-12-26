/**
 * A recording's waveform as it is handed to a time line (the workbench's is decoded by `derive`) and as the time strip
 * draws it (`docs/design/renderer.md` §5.1). Per bucket three levels on a decibel scale, the magnitude of its
 * most negative sample, its most positive sample and its RMS, each a byte over `floor_db`..0 dBFS. A bucket is a whole
 * number of the stream's samples (`samples_per_bucket` at `sample_rate`), counted from 0 on the media's own clock,
 * so a bucket's edges are sample numbers. How many samples is the recording's own: `derive` gives the finest buckets
 * that keep it within 360,000, never under a millisecond, and nothing here assumes a number a second.
 *
 * The answer is the finest level. The coarser levels a zoomed-out view draws are built here once, in bytes, each half
 * as many buckets, and **anchored at bucket 0**: bucket `j` of level `k` covers base buckets `[j·2ᵏ, (j+1)·2ᵏ)`
 * whatever a view shows, so what a drawn bucket holds never depends on where the view begins. Joining two buckets takes
 * the larger of each peak, which on a log scale is the level of the larger magnitude, and the RMS of their mean power,
 * which is not the larger of two RMS levels. Every level lies in one array of texels, four bytes each (negative peak,
 * positive peak, RMS, unused), row after row of `TEXELS_WIDE`, which is uploaded as it is into one `rgba8uint` texture.
 *
 * Pure: no fetch, no GPU.
 */
import type { Rows } from '@workbench/arrow/rows';

/** Why a decode stopped short of the whole recording, where it did. */
export type PeaksCut = 'bytes' | 'length' | 'time';
const CUTS: readonly string[] = ['bytes', 'length', 'time'];

/** The waveform as it is handed over: one row (`docs/design/data-path.md` §5), its levels a `binary` cell of `LEVELS` bytes a
 *  bucket. */
export interface PeaksAnswer {
	duration: number;
	decoded: number;
	/** The stream's samples a second, and the samples one bucket spans: both whole; both 0 where there is no sound. */
	sampleRate: number;
	samplesPerBucket: number;
	audio: boolean;
	floorDb: number;
	levels: Uint8Array;
	cut: PeaksCut | null;
}

/** The lowest floor an answer may name, in dBFS, as the viewer admits one (`workbench.derived_media.Peaks.floor_db`,
 *  from -144 to under 0): the range of 24-bit sound. */
const FLOOR_LEAST = -144;
/** Bytes per bucket in the answer: the negative peak's level, the positive peak's level, the RMS level. */
const LEVELS = 3;

/** The peaks answer's one row read from its columns; null where it holds none or a value that cannot be a waveform. */
export function peaksOf(rows: Rows): PeaksAnswer | null {
	if (rows.length !== 1) return null;
	const num = (name: string): number => rows.numbers(name)[0] ?? Number.NaN;
	const levels = rows.column('levels')?.get(0);
	const cut = rows.texts('cut')[0] ?? null;
	const answer = {
		duration: num('duration'),
		decoded: num('decoded'),
		sampleRate: num('sample_rate'),
		samplesPerBucket: num('samples_per_bucket'),
		audio: rows.column('audio')?.get(0) === true,
		floorDb: num('floor_db'),
		levels,
		cut,
	};
	const whole = (n: number): boolean => Number.isSafeInteger(n) && n >= 0;
	if (
		!(answer.levels instanceof Uint8Array) ||
		answer.levels.length % LEVELS !== 0 ||
		!whole(answer.sampleRate) ||
		!whole(answer.samplesPerBucket) ||
		(answer.audio && (answer.sampleRate < 1 || answer.samplesPerBucket < 1)) ||
		!(answer.floorDb >= FLOOR_LEAST && answer.floorDb < 0) ||
		!Number.isFinite(answer.duration) ||
		!Number.isFinite(answer.decoded) ||
		(cut !== null && !CUTS.includes(cut))
	)
		return null;
	return { ...answer, levels: answer.levels, cut: cut as PeaksCut | null };
}

/** Texels in one row of the waveform's texture: within every device's `maxTextureDimension2D` (8192 at the least). */
export const TEXELS_WIDE = 4096;
/** Bytes per texel: negative peak, positive peak, RMS, unused. */
const TEXEL_BYTES = 4;

/** One level of the pyramid: where its buckets begin among the texels, and how many it holds. */
export interface WaveLevel {
	offset: number;
	count: number;
}

/** The most levels a waveform has: a level of one bucket is reached from 2²⁰ buckets in 21, past the viewer's most
 *  buckets (`workbench.derived_media.MAX_BUCKETS`, 360,000: 20 levels). */
export const MAX_WAVE_LEVELS = 21;

/** The waveform at every zoom, as the strip's texture holds it. */
export interface Waveform {
	duration: number;
	/** The seconds the buckets cover; less than `duration` when the decode was cut. */
	covered: number;
	/** The dBFS a level of 0 stands for. */
	floorDb: number;
	cut: PeaksCut | null;
	audio: boolean;
	sampleRate: number;
	samplesPerBucket: number;
	/** Level 0 is the answer's; each next one half as many buckets, down to one. Empty where there is no sound. */
	levels: WaveLevel[];
	/** Every level's buckets, `TEXEL_BYTES` each, in whole rows of `TEXELS_WIDE`. */
	texels: Uint8Array;
	/** Rows of `TEXELS_WIDE` texels in `texels`. */
	rows: number;
}

/** What to say of a waveform whose decode stopped short, so the shaded stretch past it is not read as silence; null
 *  for one that covers its recording. `clock` writes a length, and `whose` names what the bound is of. */
export function cutNote(
	waveform: Waveform,
	clock: (seconds: number) => string,
	whose = 'its',
): string | null {
	if (waveform.cut === null) return null;
	const bound = { time: 'time', bytes: 'byte', length: 'length' }[waveform.cut];
	return `The waveform covers ${clock(waveform.covered)} of ${clock(waveform.duration)}: its read stopped at ${whose} ${bound} bound.`;
}

/** The power each level byte stands for, by the scale's floor; none at 0, which stands for anything quieter. */
function powers(floorDb: number): Float64Array {
	const table = new Float64Array(256);
	for (let level = 1; level < 256; level += 1)
		table[level] = 10 ** ((floorDb * (1 - level / 255)) / 10);
	return table;
}

/** The level byte a power stands at. */
const levelOf = (power: number, floorDb: number): number =>
	power <= 0
		? 0
		: Math.min(255, Math.max(0, Math.round(255 * (1 - (10 * Math.log10(power)) / floorDb))));

/** The answer as a waveform: its buckets as texels, and every coarser level after them, each bucket two of the level
 *  before joined; an odd last bucket stays as it is. An answer past `MAX_WAVE_LEVELS` levels (more buckets than the
 *  viewer answers) is no waveform. */
export function waveformOf(answer: PeaksAnswer): Waveform | null {
	const count = answer.audio ? answer.levels.length / LEVELS : 0;
	const levels: WaveLevel[] = [];
	let total = 0;
	for (let n = count; n > 0; n = n === 1 ? 0 : Math.ceil(n / 2)) {
		levels.push({ offset: total, count: n });
		total += n;
	}
	if (levels.length > MAX_WAVE_LEVELS) return null;
	const rows = Math.max(1, Math.ceil(total / TEXELS_WIDE));
	const texels = new Uint8Array(rows * TEXELS_WIDE * TEXEL_BYTES);
	const source = answer.levels;
	for (let i = 0; i < count; i += 1) {
		texels[i * TEXEL_BYTES] = source[i * LEVELS] ?? 0;
		texels[i * TEXEL_BYTES + 1] = source[i * LEVELS + 1] ?? 0;
		texels[i * TEXEL_BYTES + 2] = source[i * LEVELS + 2] ?? 0;
	}
	const power = powers(answer.floorDb);
	for (let k = 1; k < levels.length; k += 1) {
		const from = levels[k - 1];
		const to = levels[k];
		if (!from || !to) break;
		for (let j = 0; j < to.count; j += 1) {
			const a = (from.offset + j * 2) * TEXEL_BYTES;
			const out = (to.offset + j) * TEXEL_BYTES;
			if (j * 2 + 1 >= from.count) {
				texels[out] = texels[a] ?? 0;
				texels[out + 1] = texels[a + 1] ?? 0;
				texels[out + 2] = texels[a + 2] ?? 0;
				continue;
			}
			const b = a + TEXEL_BYTES;
			texels[out] = Math.max(texels[a] ?? 0, texels[b] ?? 0);
			texels[out + 1] = Math.max(texels[a + 1] ?? 0, texels[b + 1] ?? 0);
			const joined = ((power[texels[a + 2] ?? 0] ?? 0) + (power[texels[b + 2] ?? 0] ?? 0)) / 2;
			texels[out + 2] = levelOf(joined, answer.floorDb);
		}
	}
	return {
		duration: answer.duration,
		covered: answer.decoded,
		floorDb: answer.floorDb,
		cut: answer.cut,
		audio: answer.audio && count > 0,
		sampleRate: answer.sampleRate,
		samplesPerBucket: answer.samplesPerBucket,
		levels,
		texels,
		rows,
	};
}

/** Bucket `index` of level `level` as its three levels; null past what the level holds. */
export function bucketAt(
	waveform: Waveform,
	level: number,
	index: number,
): [number, number, number] | null {
	const at = waveform.levels[level];
	if (!at || index < 0 || index >= at.count) return null;
	const texel = (at.offset + index) * TEXEL_BYTES;
	return [
		waveform.texels[texel] ?? 0,
		waveform.texels[texel + 1] ?? 0,
		waveform.texels[texel + 2] ?? 0,
	];
}
