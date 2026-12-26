/**
 * Colour helpers for the Embedding Atlas scatter + legend: the ranked hues both the per-point recolour and the legend
 * swatches share (so a swatch can never disagree with its points). Pure (no Svelte/DOM): unit-testable and kept out of
 * AtlasMap's hot path.
 */
import { CATEGORICAL, cssOf, GREY, hexToRgb, type Rgb } from '@workbench/gpu/categorical';

export { hexToRgb, type Rgb };

/** OKLCH (`l` ∈ [0,1], `h` in degrees) → byte RGB, clipped to sRGB (CSS Color 4's conversion). */
function oklchToRgb(l: number, c: number, h: number): Rgb {
	const turn = (h * Math.PI) / 180;
	const a = c * Math.cos(turn);
	const b = c * Math.sin(turn);
	const lms = [
		(l + 0.3963377774 * a + 0.2158037573 * b) ** 3,
		(l - 0.1055613458 * a - 0.0638541728 * b) ** 3,
		(l - 0.0894841775 * a - 1.291485548 * b) ** 3,
	] as const;
	const byte = (x: number, y: number, z: number): number => {
		const v = Math.min(1, Math.max(0, lms[0] * x + lms[1] * y + lms[2] * z));
		return Math.round(255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055));
	};
	return {
		r: byte(4.0767416621, -3.3077115913, 0.2309699292),
		g: byte(-1.2684380046, 2.6097574011, -0.3413193965),
		b: byte(-0.0041960863, -0.7034186147, 1.707614701),
	};
}

/**
 * The atlas's colour tokens per theme: the lightnesses of the hues past the categorical order's seven (`@workbench/gpu/categorical`),
 * the grey of the groups past the most that take a hue (`other`), and the grey of the clustering's noise. One place, read by the
 * WebGPU scatter (which takes bytes, not CSS) and by the legend, so a swatch and its points cannot disagree.
 *
 * Each hue, and the noise's grey, clears WCAG 2.2 1.4.11's 3:1 on the panel's ground (`--card`) as it is drawn where a
 * point is read by itself, by the sRGB relative-luminance formula (`atlas-colors.test.ts`): a press on any point, one of no
 * group included, opens its row. At the fit of a crowded map no single point is read: all are drawn fainter there, those
 * of no group the most and under the rest (`atlas-look.ts`, `atlas-order.ts`), and a zoom brings each to its full strength.
 */
export const ATLAS_PALETTE = {
	light: { tail: [0.56, 0.46], other: GREY.light, noise: '#8e8e96' },
	dark: { tail: [0.72, 0.6], other: GREY.dark, noise: '#6b6b73' },
} as const;

/**
 * The opacity, out of 255, the scatter draws a dimmed point at (one outside the search's hits, or outside the map's
 * selection) unless the reader moves the slider. Dimmed points are context, so they are drawn lighter than the rest,
 * but they stay points a reader can make out and click: at 112 the faintest hue lands at 1.78:1 on the panel's dark
 * ground (`--card`) and 1.68:1 on its light one, whose opaque hues reach 3.59:1 at the least (measured 2026-12-23 by the
 * sRGB relative-luminance formula). At 8 they land at 1.03:1, invisible.
 */
export const DIM_ALPHA = 112;

const paletteOf = (dark: boolean) => (dark ? ATLAS_PALETTE.dark : ATLAS_PALETTE.light);

/** The turn from one hue past the seven to the next, in degrees: the golden angle, so neighbours in rank are far apart
 *  on the wheel however many there are. */
const GOLDEN = 137.508;

/** The hue of the category ranked `rank` (0 the largest): the categorical order's own for the first seven, then hues a
 *  golden angle apart at two lightnesses. Past the seven, colour tells most neighbours apart and the names on the map say
 *  which is which. By rank and by nothing on the map, so a topic has one colour on every map of a dataset and in its Tree. */
export function hueRgb(rank: number, dark: boolean): Rgb {
	const order = CATEGORICAL[dark ? 'dark' : 'light'];
	const own = order[rank];
	if (own) return own;
	const past = rank - order.length;
	const { tail } = paletteOf(dark);
	return oklchToRgb(tail[past % 2]!, 0.13, 25 + past * GOLDEN);
}

/** The matching CSS colour for a legend swatch. */
export function hueCss(rank: number, dark: boolean): string {
	return cssOf(hueRgb(rank, dark));
}

/** The first `distinct` ranked hues, made once, so a per-point recolour is an array lookup. */
export function buildHuePalette(distinct: number, dark: boolean): Rgb[] {
	return Array.from({ length: distinct }, (_, rank) => hueRgb(rank, dark));
}
