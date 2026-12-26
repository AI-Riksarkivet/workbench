/** The node types a knowledge graph's extraction writes, as every panel shows them. */
import { typeName, type TypeIconName, type TypeLook } from '@workbench/graph';

/** The type labels a knowledge graph's extraction writes: what each is called, its icon, and its hue in the
 *  categorical order (`@workbench/gpu/categorical`), so a type keeps its colour whichever others are present. */
const TYPES: Readonly<Record<string, { name: string; icon: TypeIconName; hue: number }>> = {
	PERSON: { name: 'Person', icon: 'person', hue: 0 },
	WORK: { name: 'Work', icon: 'work', hue: 1 },
	ORG: { name: 'Organisation', icon: 'organisation', hue: 2 },
	GEO: { name: 'Place', icon: 'place', hue: 3 },
	CONCEPT: { name: 'Concept', icon: 'concept', hue: 4 },
	VESSEL: { name: 'Vessel', icon: 'vessel', hue: 5 },
	EVENT: { name: 'Event', icon: 'event', hue: 6 },
};

/** The hue a type has of its own, where it is one the extraction writes (`TypesMet`). */
export const hueOf = (type: string): number | undefined => TYPES[type.toUpperCase()]?.hue;

/** What a type is called, and its icon: one the extraction does not write as `other`, by its own words. */
export function typeLook(type: string): TypeLook & { icon: TypeIconName } {
	const { name, icon } = TYPES[type.toUpperCase()] ?? { name: typeName(type), icon: 'other' };
	return { name, icon };
}
