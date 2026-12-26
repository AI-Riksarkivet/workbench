/**
 * The hues a canvas tells kinds apart by (the graph's entity types, the atlas's clusters and categories), in the one
 * order they are given out: seven, checked with the data visualisation skill's palette validator on the shipped themes'
 * colours (2026-12-21, 2026-12-23): in both modes every one inside its lightness band and at 3:1 or more (WCAG 2.2
 * § 1.4.11) on the ground a canvas stands on (`--card`: 4.89 the least in the dark, 3.58 in the light), the worst
 * neighbours in the order 10.1 (dark) and 8.8 (light) apart for a colour-blind reader and
 * 18.7 for any other. Colour alone never says what a mark is: a node carries its icon, a cluster its name.
 *
 * They are the marks' own and not the theme's, which has one accent and no ramp of kinds: the accent stays what is
 * selected and what can be acted on.
 */
export interface Rgb {
	r: number;
	g: number;
	b: number;
}

/** `#rgb` / `#rrggbb` → byte RGB (black on a malformed value). */
export function hexToRgb(hex: string): Rgb {
	let h = hex.trim().replace('#', '');
	if (h.length === 3) h = h[0]! + h[0]! + h[1]! + h[1]! + h[2]! + h[2]!;
	const n = Number.parseInt(h, 16);
	if (!Number.isFinite(n)) return { r: 0, g: 0, b: 0 };
	return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

/** `colour` as CSS writes it. */
export const cssOf = ({ r, g, b }: Rgb): string => `rgb(${r} ${g} ${b})`;

const HEX = {
	//       blue       orange     aqua       yellow     magenta    green      violet
	dark: ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef'],
	light: ['#257de0', '#d9541a', '#00906f', '#b57a00', '#d9458a', '#008a17', '#6a4ce2'],
} as const;

/** The hues in their order, for the page's mode. */
export const CATEGORICAL: Readonly<Record<'dark' | 'light', readonly Rgb[]>> = {
	dark: HEX.dark.map(hexToRgb),
	light: HEX.light.map(hexToRgb),
};

/** What is past the hues, for the page's mode. */
export const GREY = { light: '#a1a1aa', dark: '#71717a' } as const;

const linear = (byte: number): number => {
	const v = byte / 255;
	return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
};

/** The ink an icon is drawn in on a mark of `colour`: near-black or white, whichever is further from it in luminance
 *  contrast. */
export function inkOn({ r, g, b }: Rgb): Rgb {
	const luminance = 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
	const onWhite = 1.05 / (luminance + 0.05);
	const onBlack = (luminance + 0.05) / 0.05;
	return onBlack >= onWhite ? { r: 10, g: 11, b: 15 } : { r: 255, g: 255, b: 255 };
}
