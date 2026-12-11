/**
 * A theme token as the `#rrggbb` the WebGPU renderers clear their canvas to: they take a hex colour,
 * and the tokens are OKLCH. The browser's own 2-D canvas converts it, so any CSS colour the token holds
 * converts the same way the page paints it.
 */
function cssColorHex(css: string): string {
	const context = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
	if (!context) return '#000000';
	context.fillStyle = '#000000';
	context.fillStyle = css;
	context.fillRect(0, 0, 1, 1);
	const [r = 0, g = 0, b = 0] = context.getImageData(0, 0, 1, 1).data;
	return `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

/**
 * A theme token as a concrete colour, resolved the way the page paints it. A custom property's own value is the text it
 * was declared with, `calc()` and `clamp()` unresolved (the tokens' lightness and chroma are computed from the theme's),
 * which no canvas parses; a property that takes a colour computes it, so the token is read through one on a probe
 * element under the root. `fallback` stands where the token is not defined.
 */
export function themeColour(token: string, fallback: string): string {
	const probe = document.createElement('span');
	probe.style.display = 'none';
	probe.style.color = `var(${token}, ${fallback})`;
	document.documentElement.append(probe);
	const resolved = getComputedStyle(probe).color;
	probe.remove();
	return resolved || fallback;
}

/** The page's `--background` token, as the theme now paints it. */
export function themeBackground(): string {
	return cssColorHex(themeColour('--background', '#000000'));
}

/** A CSS colour as straight RGBA floats, through the browser's own parser (an OKLCH token converts as the page paints
 *  it); `alpha` multiplies the colour's own. */
export function rgba(css: string, alpha = 1): [number, number, number, number] {
	const context = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
	if (!context) return [0, 0, 0, alpha];
	context.clearRect(0, 0, 1, 1);
	context.fillStyle = '#000000';
	context.fillStyle = css;
	context.fillRect(0, 0, 1, 1);
	const [r = 0, g = 0, b = 0, a = 255] = context.getImageData(0, 0, 1, 1).data;
	return [r / 255, g / 255, b / 255, (a / 255) * alpha];
}
