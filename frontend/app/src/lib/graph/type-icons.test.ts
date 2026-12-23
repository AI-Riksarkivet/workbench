import { describe, expect, it } from 'vitest';
import { typeCounts, typeLook, typeSlots, typesMet } from './type-icons.ts';

describe('how a node type is drawn', () => {
	it('gives each type met a colour of its own, the known ones theirs, and a type past the seven none', () => {
		const slots = typeSlots(typesMet([], ['Ort', 'Event', 'Skepp', 'Person']));

		expect(new Set(slots.values()).size).toBe(4);
		expect([slots.get('Event'), slots.get('Person')]).toEqual(
			['EVENT', 'PERSON'].map((known) => typeSlots([known]).get(known)),
		);

		const many = typeSlots(Array.from({ length: 9 }, (_, i) => `TYPE_${i}`));
		expect(new Set(many.values()).size).toBe(7);
		expect([...many.keys()]).toEqual(Array.from({ length: 7 }, (_, i) => `TYPE_${i}`));
	});

	it('keeps the colour of every type met as more are, a known one among them', () => {
		const overview = typesMet([], ['Lots', 'Styrman', 'Styrman', 'Ort']);
		const later = typesMet(overview, ['Skrivare', 'VESSEL', 'Skrivare', 'Lots']);

		// The most frequent first, and a known one before the others it is met with.
		expect(overview).toEqual(['Styrman', 'Lots', 'Ort']);
		expect(later).toEqual(['Styrman', 'Lots', 'Ort', 'VESSEL', 'Skrivare']);
		const [before, after] = [typeSlots(overview), typeSlots(later)];
		expect(overview.map((type) => after.get(type))).toEqual(
			overview.map((type) => before.get(type)),
		);
		expect(new Set(after.values()).size).toBe(5);
	});

	it('counts the types there are, the most first, whatever one is called', () => {
		const drawn = ['Ort', 'constructor', 'Skepp', 'constructor', '__proto__'];

		expect(typeCounts(drawn)).toEqual([
			['constructor', 2],
			['__proto__', 1],
			['Ort', 1],
			['Skepp', 1],
		]);
	});

	it('names a type it does not know in words, one a writer gave its own case as they wrote it', () => {
		const called = (type: string): string => typeLook(type).name;

		expect(['PERSON', 'SPICE_TRADE', 'ShipCrews', 'ship_crew', ''].map(called)).toEqual([
			'Person',
			'Spice trade',
			'ShipCrews',
			'Ship crew',
			'Untyped',
		]);
	});
});
