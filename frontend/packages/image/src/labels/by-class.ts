import type { LayerConfig } from './AnnotationLayer.ts';

/** Each class drawn in its colour (`#rrggbb`), the empty name's a label without one's. */
export const byClass = (colours: ReadonlyMap<string, string>): LayerConfig => ({
	classes: new Map(
		[...colours].map(([name, css]) => [name, { colour: Number.parseInt(css.slice(1), 16) }]),
	),
	column: 'label',
	layers: new Map(),
});
