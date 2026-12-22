/**
 * The icons a graph's entity types are drawn with, a fixed set until a dataset's descriptor states its own (#123):
 * Lucide's shapes (ISC licence, https://lucide.dev), as path data on its 24-unit grid, since the canvas rasterises them
 * into its text atlas (`#lib/gpu/text/text-atlas.ts`) and Lucide's components hand no geometry out. The legend draws
 * the same paths (`TypeIcon.svelte`), so the two cannot disagree. Every shape is a stroke of 2 units, round at its ends.
 */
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
 *  categorical order (`#lib/gpu/categorical.ts`), so a type keeps its colour whichever others are present. */
const TYPES: Readonly<Record<string, { name: string; icon: TypeIconName; slot: number }>> = {
	PERSON: { name: 'Person', icon: 'person', slot: 0 },
	WORK: { name: 'Work', icon: 'work', slot: 1 },
	ORG: { name: 'Organisation', icon: 'organisation', slot: 2 },
	GEO: { name: 'Place', icon: 'place', slot: 3 },
	CONCEPT: { name: 'Concept', icon: 'concept', slot: 4 },
	VESSEL: { name: 'Vessel', icon: 'vessel', slot: 5 },
	EVENT: { name: 'Event', icon: 'event', slot: 6 },
};

/** A type's name, icon and colour slot; one the set does not know keeps its own label and is drawn as `other`, in grey
 *  (a null slot). */
export function typeLook(type: string): { name: string; icon: TypeIconName; slot: number | null } {
	const known = TYPES[type.toUpperCase()];
	if (known) return known;
	const words = type.replaceAll('_', ' ').toLocaleLowerCase();
	return {
		name: words === '' ? 'Untyped' : words.charAt(0).toUpperCase() + words.slice(1),
		icon: 'other',
		slot: null,
	};
}
