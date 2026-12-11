import { describe, expect, it } from 'vitest';
import { planeLayout, yuvToRgb, type FrameShape } from './planes.ts';

const shape = (over: Partial<FrameShape> = {}): FrameShape => ({
	format: 'I420',
	visible: { width: 320, height: 180 },
	display: { width: 320, height: 180 },
	colorSpace: { matrix: null, primaries: null, transfer: null },
	...over,
});
const size = { width: 320, height: 180 };

/** `rgb` (code values) as 8-bit Y, Cb and Cr by the weights `kr`, `kb`, as an encoder writes them (H.273). */
function encode(rgb: number[], kr: number, kb: number, full: boolean): number[] {
	const [r = 0, g = 0, b = 0] = rgb.map((c) => c / 255);
	const y = kr * r + (1 - kr - kb) * g + kb * b;
	const cb = (b - y) / (2 * (1 - kb));
	const cr = (r - y) / (2 * (1 - kr));
	const level = (x: number) => Math.max(0, Math.min(255, Math.round(x)));
	return full
		? [level(255 * y), level(128 + 255 * cb), level(128 + 255 * cr)]
		: [level(16 + 219 * y), level(128 + 224 * cb), level(128 + 224 * cr)];
}

/** The RGB a conversion makes of 8-bit code values `y`, `u`, `v`, in code values. */
function rgb(c: ReturnType<typeof yuvToRgb>, y: number, u: number, v: number): number[] {
	return c.rows.map(([a, b, d, o]) => Math.round(a * y + b * u + d * v + o * 255) + 0);
}

describe('planeLayout', () => {
	it('copies I420 as three planes and NV12 as two', () => {
		expect(planeLayout(shape(), size)).toBe('i420');
		expect(planeLayout(shape({ format: 'NV12' }), size)).toBe('nv12');
	});

	it('leaves every other format to the browser’s copy: alpha, 10 and 12 bits, 4:2:2, 4:4:4 and RGB', () => {
		// Formats the DOM's types do not all name yet (the 10- and 12-bit ones are WebCodecs' all the same).
		for (const format of ['I420A', 'I420P10', 'I420P12', 'I422', 'I444', 'NV12A', 'RGBA', 'BGRX'])
			expect(planeLayout(shape({ format: format as VideoPixelFormat }), size)).toBeNull();
	});

	it('leaves to the browser’s copy a frame whose primaries or transfer the conversion does not take, or whose matrix is RGB', () => {
		const space = (over: Partial<FrameShape['colorSpace']>) => ({
			colorSpace: { matrix: 'bt709', primaries: 'bt709', transfer: 'bt709', ...over },
		});
		expect(planeLayout(shape(space({})), size)).toBe('i420');
		for (const primaries of ['bt470bg', 'smpte170m'] as const)
			expect(planeLayout(shape(space({ primaries })), size)).toBe('i420');
		expect(planeLayout(shape(space({ transfer: 'iec61966-2-1' })), size)).toBe('i420');
		expect(planeLayout(shape(space({ primaries: 'bt2020' })), size)).toBeNull();
		expect(planeLayout(shape(space({ primaries: 'smpte432' })), size)).toBeNull();
		expect(planeLayout(shape(space({ transfer: 'pq' })), size)).toBeNull();
		expect(planeLayout(shape(space({ transfer: 'hlg' })), size)).toBeNull();
		expect(planeLayout(shape(space({ matrix: 'rgb' })), size)).toBeNull();
	});

	it('leaves to the browser’s copy a frame on the GPU (no format), one shown at another size than it is coded, and one whose size is not the film’s', () => {
		expect(planeLayout(shape({ format: null }), size)).toBeNull();
		expect(planeLayout(shape({ display: { width: 427, height: 180 } }), size)).toBeNull();
		expect(planeLayout(shape({ visible: null }), size)).toBeNull();
		expect(planeLayout(shape(), { width: 640, height: 360 })).toBeNull();
	});
});

describe('yuvToRgb', () => {
	it('maps limited range BT.709 black, white and grey to themselves, and its primaries to the code values Rec. 709 gives', () => {
		const c = yuvToRgb('bt709', false);
		expect(rgb(c, 16, 128, 128)).toEqual([0, 0, 0]);
		expect(rgb(c, 235, 128, 128)).toEqual([255, 255, 255]);
		expect(rgb(c, 126, 128, 128)).toEqual([128, 128, 128]);
		// Pure red in BT.709 limited range: Y 63, Cb 102, Cr 240.
		const [r = 0, g = 0, b = 0] = rgb(c, 63, 102, 240);
		expect([Math.abs(r - 255) <= 1, Math.abs(g) <= 1, Math.abs(b) <= 1]).toEqual([
			true,
			true,
			true,
		]);
	});

	it('takes BT.601’s coefficients for bt470bg and smpte170m, and BT.2020’s for bt2020-ncl', () => {
		// Pure red in BT.601 limited range: Y 81, Cb 90, Cr 240.
		for (const matrix of ['bt470bg', 'smpte170m'] as const) {
			const [r = 0, g = 0, b = 0] = rgb(yuvToRgb(matrix, false), 81, 90, 240);
			expect([Math.abs(r - 255) <= 1, Math.abs(g) <= 1, Math.abs(b) <= 1]).toEqual([
				true,
				true,
				true,
			]);
		}
	});

	it('gives back every primary and a mixed colour, all three channels, at either range for each matrix', () => {
		for (const [matrix, kr, kb] of [
			['bt709', 0.2126, 0.0722],
			['smpte170m', 0.299, 0.114],
			['bt2020-ncl', 0.2627, 0.0593],
		] as const)
			for (const full of [false, true])
				for (const colour of [
					[255, 0, 0],
					[0, 255, 0],
					[0, 0, 255],
					[230, 120, 40],
				]) {
					const [y = 0, u = 0, v = 0] = encode(colour, kr, kb, full);
					const back = rgb(yuvToRgb(matrix, full), y, u, v);
					const off = back.map((c, i) => Math.abs(c - (colour[i] ?? 0)));
					expect({ matrix, full, colour, off: Math.max(...off) <= 2 }).toEqual({
						matrix,
						full,
						colour,
						off: true,
					});
				}
	});

	it('reads full range BT.709 red as red: Y 54, Cb 99, Cr 255', () => {
		const [r = 0, g = 0, b = 0] = rgb(yuvToRgb('bt709', true), 54, 99, 255);
		expect([Math.abs(r - 255) <= 1, Math.abs(g) <= 1, Math.abs(b) <= 1]).toEqual([
			true,
			true,
			true,
		]);
	});

	it('reads full range samples whole: 0 is black and 255 white', () => {
		const c = yuvToRgb('bt709', true);
		expect(rgb(c, 0, 128, 128)).toEqual([0, 0, 0]);
		expect(rgb(c, 255, 128, 128)).toEqual([255, 255, 255]);
	});

	it('takes BT.601 limited range for a frame that names no matrix or range, as Chromium’s own copy does', () => {
		expect(yuvToRgb(null, null)).toEqual(yuvToRgb('smpte170m', false));
	});
});
