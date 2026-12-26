/** The colour each class's labels are drawn in, one rule wherever they are drawn. Pure. */

/** Colours a class without one of its own takes, by its place in the ontology: distinct hues that read on the page's
 *  light and dark grounds alike. */
const PALETTE = [
	'#e6550d',
	'#3182bd',
	'#31a354',
	'#c51b8a',
	'#8c6d31',
	'#756bb1',
	'#17becf',
	'#d62728',
	'#636363',
	'#bcbd22',
];

/** Each class's colour: the one the person chose for it (`#lib/canvas/label-look.svelte.ts`), else its own, else the
 *  palette's at its place among the classes, never that of a class above it: a branch in one colour could not be told
 *  apart on a picture. A label the ontology names no class for has a colour once one was chosen for it. */
export function classColours(
	classes: readonly { readonly name: string; readonly colour: string | null }[],
	chosen: ReadonlyMap<string, { readonly colour?: string }> = new Map(),
): Map<string, string> {
	const colours = new Map(
		classes.map((c, i) => [c.name, c.colour ?? PALETTE[i % PALETTE.length] ?? '#636363']),
	);
	for (const [name, { colour }] of chosen) if (colour !== undefined) colours.set(name, colour);
	return colours;
}
