/**
 * The atlas's points are graphics a reader must make out: WCAG 2.2 1.4.11 asks 3:1 of each against what is behind it, the
 * panel's ground (`--card` of the theme a first visit gets in each mode, as the browser paints it).
 */
import { describe, expect, it } from 'vitest';
import { ATLAS_PALETTE, DIM_ALPHA, hexToRgb, hueRgb, type Rgb } from './atlas-colors.ts';

const DARK_GROUND: Rgb = { r: 21, g: 22, b: 25 };
const LIGHT_GROUND: Rgb = { r: 252, g: 253, b: 254 };

function luminance({ r, g, b }: Rgb): number {
	const [lr = 0, lg = 0, lb = 0] = [r, g, b].map((c) => {
		const v = c / 255;
		return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
}

const contrast = (a: Rgb, b: Rgb): number => {
	const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
	return ((hi ?? 0) + 0.05) / ((lo ?? 0) + 0.05);
};

describe('the atlas’s palette', () => {
	it('gives every hue and the points of no group 3:1 or more where each is read by itself', () => {
		const inDark = Array.from({ length: 360 }, (_, rank) => hueRgb(rank, true));
		inDark.push(hexToRgb(ATLAS_PALETTE.dark.other), hexToRgb(ATLAS_PALETTE.dark.noise));
		const inLight = Array.from({ length: 360 }, (_, rank) => hueRgb(rank, false));
		inLight.push(hexToRgb(ATLAS_PALETTE.light.noise));

		expect(Math.min(...inDark.map((rgb) => contrast(rgb, DARK_GROUND)))).toBeGreaterThanOrEqual(3);
		expect(Math.min(...inLight.map((rgb) => contrast(rgb, LIGHT_GROUND)))).toBeGreaterThanOrEqual(
			3,
		);
	});
});

describe('a dimmed point', () => {
	const landed = (rgb: Rgb, background: Rgb, alpha: number): Rgb => ({
		r: alpha * rgb.r + (1 - alpha) * background.r,
		g: alpha * rgb.g + (1 - alpha) * background.g,
		b: alpha * rgb.b + (1 - alpha) * background.b,
	});

	it('stays visible in both themes, and fainter than the points in view', () => {
		for (const [background, dark, floor] of [
			[DARK_GROUND, true, 1.45],
			[LIGHT_GROUND, false, 1.2],
		] as const) {
			const hues = Array.from({ length: 360 }, (_, rank) => hueRgb(rank, dark));
			const faintest = Math.min(
				...hues.map((rgb) => contrast(landed(rgb, background, DIM_ALPHA / 255), background)),
			);
			const opaque = Math.min(...hues.map((rgb) => contrast(rgb, background)));
			expect(faintest).toBeGreaterThanOrEqual(floor);
			expect(faintest).toBeLessThan(opaque);
		}
	});
});
