/**
 * Colour helpers for the Embedding Atlas scatter + legend: the ranked hues both the per-point recolour and the legend
 * swatches share (so a swatch can never disagree with its points). Pure (no Svelte/DOM): unit-testable and kept out of
 * AtlasMap's hot path.
 */
import { CATEGORICAL, hexToRgb, type Rgb } from '#lib/gpu/categorical.ts';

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
 * The atlas's colour tokens per theme: the lightnesses of the hues past the categorical order's seven (`#lib/gpu/categorical.ts`),
 * the grey of the points past the ranked hues (`other`), and the grey of the clustering's noise. One place, read by the
 * WebGPU scatter (which takes bytes, not CSS) and by the legend, so a swatch and its points cannot disagree.
 *
 * On the dark `--background` each is a graphic that must clear WCAG 2.2 1.4.11's 3:1, by the sRGB relative-luminance
 * formula (`atlas-colors.test.ts`): `other` 4.16:1, `noise` 3.81:1. None is decorative: a click on any point, a noise point included, opens its row, so each
 * is drawn as solid as any other point (`NOISE_ALPHA`), and the noise is told apart by being grey, not by fading. Where
 * so many points share the view that they overlap, all are drawn fainter alike (`atlas-look.ts`).
 */
export const ATLAS_PALETTE = {
	light: { tail: [0.56, 0.46], other: '#a1a1aa', noise: '#cccccc' },
	dark: { tail: [0.72, 0.6], other: '#71717a', noise: '#6b6b73' },
} as const;

/** The opacity, out of 255, the scatter draws noise points at beside every other point: as solid, so their grey keeps its 3:1. */
export const NOISE_ALPHA = 255;

/**
 * The opacity, out of 255, the scatter draws a dimmed point at (one outside the search's hits, or outside the map's
 * selection) unless the reader moves the slider. Dimmed points are context, so they are drawn lighter than the rest,
 * but they stay points a reader can make out and click: at 112 the faintest hue lands at 1.5:1 on the dark
 * background and 1.26:1 on the light one (whose opaque hues reach 1.73:1 at the least), measured 2026-11-16 by the
 * sRGB relative-luminance formula. At the 8 it replaced they landed at 1.02:1, invisible.
 */
export const DIM_ALPHA = 112;

const paletteOf = (dark: boolean) => (dark ? ATLAS_PALETTE.dark : ATLAS_PALETTE.light);

/** The turn from one hue past the seven to the next, in degrees: the golden angle, so neighbours in rank are far apart
 *  on the wheel however many there are. */
const GOLDEN = 137.508;

/** The hue of the category ranked `rank` (0 the largest): the categorical order's own for the first seven, then hues a
 *  golden angle apart at two lightnesses. Past the seven, colour tells neighbours apart and the names on the map say
 *  which is which. */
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
	const { r, g, b } = hueRgb(rank, dark);
	return `rgb(${r} ${g} ${b})`;
}

/** The first `distinct` ranked hues, made once, so a per-point recolour is an array lookup. */
export function buildHuePalette(distinct: number, dark: boolean): Rgb[] {
	return Array.from({ length: distinct }, (_, rank) => hueRgb(rank, dark));
}
