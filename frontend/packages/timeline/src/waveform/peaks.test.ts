import { Rows } from '@workbench/arrow/rows';
import { Binary, Bool, Float64, Int32, Int64, Table, Utf8, vectorFromArray } from 'apache-arrow';
import { describe, expect, it } from 'vitest';
import { COUNTS_BYTES } from '../strip/strip.ts';
import { bucketAt, peaksOf, waveformOf, type PeaksAnswer } from './peaks.ts';

/** The viewer's peaks answer for a second of sound in one bucket, on a scale whose floor is `floorDb`. */
const answered = (floorDb: number): Rows =>
	new Rows(
		new Table({
			duration: vectorFromArray([1], new Float64()),
			decoded: vectorFromArray([1], new Float64()),
			sample_rate: vectorFromArray([8000], new Int32()),
			samples_per_bucket: vectorFromArray([8000n], new Int64()),
			audio: vectorFromArray([true], new Bool()),
			floor_db: vectorFromArray([floorDb], new Float64()),
			cut: vectorFromArray([null], new Utf8()),
			levels: vectorFromArray([Uint8Array.of(9, 9, 9)], new Binary()),
		}),
	);

const answer = (levels: number[]): PeaksAnswer => ({
	duration: levels.length / 3,
	decoded: levels.length / 3,
	sampleRate: 8000,
	samplesPerBucket: 8000,
	audio: true,
	floorDb: -60,
	levels: Uint8Array.from(levels),
	cut: null,
});

describe('a waveform’s levels', () => {
	it('are halved from bucket 0, each the larger of its two peaks and the RMS of their mean power, an odd last bucket kept, down to one bucket', () => {
		// Five buckets. Full scale (255) and the floor (0) join to half the power, −3.01 dB: 255 × (1 − 3.0103 / 60).
		const built = waveformOf(answer([128, 64, 255, 191, 255, 0, 26, 51, 77, 10, 20, 30, 1, 2, 3]));
		if (!built) throw new Error('no waveform');
		expect(built.levels.map((level) => level.count)).toEqual([5, 3, 2, 1]);
		expect([bucketAt(built, 1, 0), bucketAt(built, 1, 1), bucketAt(built, 1, 2)]).toEqual([
			[191, 255, 242],
			[26, 51, 66],
			[1, 2, 3],
		]);
		// Level 2's first bucket is base buckets 0 to 3, its second the odd bucket 4, wherever a view begins.
		expect(bucketAt(built, 2, 1)).toEqual([1, 2, 3]);
		expect(bucketAt(built, 3, 0)?.slice(0, 2)).toEqual([191, 255]);
		expect(bucketAt(built, 3, 1)).toBeNull();
	});

	it('of the viewer’s most buckets, with every coarser level and a crowded strip’s counts, are under 3 MB on the GPU', () => {
		// 360,000 buckets (`workbench.derived_media.MAX_BUCKETS`) and their halvings as texels, beside the counts'
		// texture a strip holds once a lane is drawn as counts: everything the strip keeps in textures.
		const built = waveformOf(answer(Array.from({ length: 360_000 * 3 }, (_, i) => i % 256)));
		if (!built) throw new Error('no waveform');
		expect(built.texels.byteLength + COUNTS_BYTES).toBeLessThan(3_000_000);
		// The last level is the whole recording in one bucket, its peaks the largest of all.
		expect(bucketAt(built, built.levels.length - 1, 0)?.slice(0, 2)).toEqual([255, 255]);
	});
});

describe('the viewer’s answer', () => {
	it('is a waveform on any floor the viewer admits, from -144 dBFS to under 0, and none on another', () => {
		const read = (floorDb: number): number | null => peaksOf(answered(floorDb))?.floorDb ?? null;
		expect([-144, -60, -0.5].map(read)).toEqual([-144, -60, -0.5]);
		expect([-144.5, 0, 6, Number.NaN, Number.NEGATIVE_INFINITY].map(read)).toEqual([
			null,
			null,
			null,
			null,
			null,
		]);
	});
});
