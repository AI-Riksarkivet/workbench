import { describe, expect, it } from 'vitest';
import { columnsFor, decodeLevels, halve, waveformOf } from './peaks.ts';

/** The levels' bytes, as the viewer's `binary` column holds them. */
const bytesOf = (bytes: number[]): Uint8Array => Uint8Array.from(bytes);

const answer = (levels: number[], rest: { duration: number; decoded: number; rate: number }) => ({
	...rest,
	audio: true,
	floor_db: -60,
	levels: bytesOf(levels),
	cut: rest.decoded < rest.duration ? ('time' as const) : null,
});

describe('a waveform', () => {
	it('decodes the answer’s bytes to fractions of its scale', () => {
		expect([...decodeLevels(bytesOf([0, 255, 51]))]).toEqual([0, 1, Math.fround(0.2)]);
	});

	it('halves a level by the larger of each peak and the RMS of the joined power, keeping an odd last bucket', () => {
		// Full scale and the floor join to half the power, −3 dB: 1 − 3.0103 / 60 of the scale.
		const level = { rate: 4, values: new Float32Array([0.5, 0.25, 1, 0.75, 1, 0, 0.1, 0.2, 0.3]) };
		const halved = halve(level, -60);
		expect(halved.rate).toBe(2);
		expect([...halved.values].map((v) => Number(v.toFixed(4)))).toEqual([
			0.75, 1, 0.9498, 0.1, 0.2, 0.3,
		]);
	});

	it('is built down to a level of at most the floor', () => {
		const built = waveformOf(answer(Array(24).fill(10), { duration: 8, decoded: 8, rate: 1 }), 2);
		expect(built.levels.map((l) => l.values.length / 3)).toEqual([8, 4, 2]);
	});

	it('draws each column from the coarsest level still finer than a column, nothing past what the decode covered', () => {
		const levels = [10, 20, 0, 40, 30, 0, 50, 60, 0, 80, 70, 0];
		const built = waveformOf(answer(levels, { duration: 4, decoded: 2, rate: 2 }), 1);
		const columns = columnsFor(built, 0, 4, 4);
		expect([...columns].map((v) => (Number.isNaN(v) ? 'gap' : Math.round(v * 255)))).toEqual([
			40,
			30,
			0,
			80,
			70,
			0,
			'gap',
			'gap',
			'gap',
			'gap',
			'gap',
			'gap',
		]);
	});
});
