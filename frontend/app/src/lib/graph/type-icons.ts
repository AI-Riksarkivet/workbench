/**
 * The icons a graph's node types are drawn with, a fixed set picked by a type's name: Lucide's shapes (ISC licence,
 * https://lucide.dev), as path data on its 24-unit grid, since the canvas rasterises them into its text atlas
 * (`@workbench/gpu/text/text-atlas`) and Lucide's components hand no geometry out. The legend draws the same paths
 * (`TypeIcon.svelte`), so the two cannot disagree. Every shape is a stroke of 2 units, round at its ends.
 */
import { ATLAS_PALETTE } from '@workbench/atlas/colours';
import { CATEGORICAL, hexToRgb, type Rgb } from '@workbench/gpu/categorical';

const circle = (cx: number, cy: number, r: number): string =>
	`M${cx - r} ${cy}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0`;

export const TYPE_ICONS = {
	person: ['M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2', circle(12, 7, 4)],
	organisation: [
		'M10 18v-7',
		'M11.119 2.205a2 2 0 0 1 1.762 0l7.84 3.846A.5.5 0 0 1 20.5 7h-17a.5.5 0 0 1-.22-.949z',
		'M14 18v-7',
		'M18 18v-7',
		'M3 22h18',
		'M6 18v-7',
	],
	place: [
		'M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0',
		circle(12, 10, 3),
	],
	event: [
		'M8 2v3',
		'M16 2v3',
		'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z',
		'M3 9h18',
	],
	concept: [
		'M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5',
		'M9 18h6',
		'M10 22h4',
	],
	work: [
		'M12 5v16',
		'M20.001 19A2 2 0 0 0 22 17V5a2 2 0 0 0-1.999-2L16 3.002A5 5 0 0 0 12 5a5 5 0 0 0-4-2H4a2 2 0 0 0-2 2v12a2 2 0 0 0 1.999 2H8a5 5 0 0 1 4 2 5 5 0 0 1 4-2z',
	],
	vessel: [
		'M12 2v2',
		'M12 9.189V13',
		'M19 12V6a2 2 0 0 0-2-2H7a2 2 0 0 0-2 2v6',
		'M19.38 19A11.6 11.6 0 0 0 21 13l-8.188-3.639a2 2 0 0 0-1.624 0L3 13.001a11.6 11.6 0 0 0 2.81 7.76',
		'M2 20c.6.5 1.2 1 2.5 1 2.5 0 2.5-2 5-2 1.3 0 1.9.5 2.5 1s1.2 1 2.5 1c2.5 0 2.5-2 5-2 1.3 0 1.9.5 2.5 1',
	],
	other: [
		'M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z',
		'M7.5 7.5h.01',
	],
} as const satisfies Record<string, readonly string[]>;

export type TypeIconName = keyof typeof TYPE_ICONS;

/** The type labels a knowledge graph's extraction writes: what each is called, its icon, and its slot of the
 *  categorical order (`@workbench/gpu/categorical`), so a type keeps its colour whichever others are present. */
const TYPES: Readonly<Record<string, { name: string; icon: TypeIconName; slot: number }>> = {
	PERSON: { name: 'Person', icon: 'person', slot: 0 },
	WORK: { name: 'Work', icon: 'work', slot: 1 },
	ORG: { name: 'Organisation', icon: 'organisation', slot: 2 },
	GEO: { name: 'Place', icon: 'place', slot: 3 },
	CONCEPT: { name: 'Concept', icon: 'concept', slot: 4 },
	VESSEL: { name: 'Vessel', icon: 'vessel', slot: 5 },
	EVENT: { name: 'Event', icon: 'event', slot: 6 },
};

/** The types of the nodes `drawn`, each with how many are of it, the most first. */
export function typeCounts(drawn: readonly string[]): [type: string, count: number][] {
	const counts = new Map<string, number>();
	for (const type of drawn) counts.set(type, (counts.get(type) ?? 0) + 1);
	return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

/** `met`, and after them the types of `drawn` that are not among them, those the set knows before the rest and the most
 *  frequent first: the order types take their colours in (`typeSlots`), so one keeps its own as others are drawn. */
export function typesMet(met: readonly string[], drawn: readonly string[]): readonly string[] {
	const held = new Set(met);
	const more = typeCounts(drawn).flatMap(([type]) => (held.has(type) ? [] : [type]));
	if (more.length === 0) return met;
	const known = (type: string): boolean => type.toUpperCase() in TYPES;
	return [...met, ...more.filter(known), ...more.filter((type) => !known(type))];
}

/** The slot of the categorical order each of `met` is drawn in, given out in their order: a type the set knows its own
 *  where that is free, any other the last one free, so it meets the set's own least. One past the slots there are has
 *  none, and is drawn grey. */
export function typeSlots(met: readonly string[]): ReadonlyMap<string, number> {
	const free = Object.values(TYPES).map(({ slot }) => slot);
	const slots = new Map<string, number>();
	for (const type of met) {
		const own = free.indexOf(TYPES[type.toUpperCase()]?.slot ?? -1);
		const [slot] = free.splice(own, 1);
		if (slot === undefined) break;
		slots.set(type, slot);
	}
	return slots;
}

/** What each type is drawn in for the page's mode, by the order `met` were: its slot's hue, or grey for one past them. */
export function typeColours(met: readonly string[], dark: boolean): (type: string) => Rgb {
	const mode = dark ? 'dark' : 'light';
	const slots = typeSlots(met);
	const other = hexToRgb(ATLAS_PALETTE[mode].other);
	return (type) => CATEGORICAL[mode][slots.get(type) ?? -1] ?? other;
}

/** What a type is called, and its icon: one the set does not know as `other`, by its own words, which one written in
 *  capitals (`SPICE_TRADE`) is read as and any other holds as its writer wrote them (`ShipCrews`). */
export function typeLook(type: string): { name: string; icon: TypeIconName } {
	const known = TYPES[type.toUpperCase()];
	if (known) return known;
	const spaced = type.replaceAll('_', ' ');
	const words = spaced === spaced.toUpperCase() ? spaced.toLowerCase() : spaced;
	return {
		name: words === '' ? 'Untyped' : words.charAt(0).toUpperCase() + words.slice(1),
		icon: 'other',
	};
}
