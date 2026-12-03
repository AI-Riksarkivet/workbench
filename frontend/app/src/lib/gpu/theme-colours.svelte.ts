/**
 * Theme tokens as the RGBA a canvas draws with, each resolved once per appearance: the first read of a token after the
 * mode, theme or accent changed resolves it (`themeColour`, a probe element and a computed style), and every later read
 * is a lookup, so a canvas that builds its rows on every frame of a drag reads no style. Reading one inside a `$derived`
 * or an `$effect` makes it depend on `appearance.resolved`, so what it drew is drawn again in the new colours.
 */
import { appearance } from '@riksarkivet/ui/appearance';
import { themeColour } from './css-color.ts';
import { rgba } from './rects.ts';

type Rgba = [number, number, number, number];

const cache = new Map<string, Rgba>();
let cachedFor = '';

/** `token` (`--primary`) as RGBA in the appearance the page paints now, `fallback` where it is not defined; `alpha`
 *  multiplies its own. */
export function themeRgba(token: string, fallback: string, alpha = 1): Rgba {
	const { dark, theme, accent, revision } = appearance.resolved;
	const now = `${dark}|${theme}|${accent}|${revision}`;
	if (now !== cachedFor) {
		cache.clear();
		cachedFor = now;
	}
	const key = `${token}|${fallback}|${alpha}`;
	let colour = cache.get(key);
	if (!colour) {
		colour = rgba(themeColour(token, fallback), alpha);
		cache.set(key, colour);
	}
	return colour;
}
