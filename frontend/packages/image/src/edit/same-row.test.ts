import { Field, Float32, List, Table, Utf8, vectorFromArray } from 'apache-arrow';
import { expect, test } from 'vitest';
import { sameRow } from './same-row.ts';

const tableOf = (names: string[], outline = [0, 0, 5, 5]) =>
	new Table({
		label: vectorFromArray(names, new Utf8()),
		polygon: vectorFromArray(
			names.map(() => outline),
			new List(new Field('item', new Float32())),
		),
	});

test('a row is the same label in another table only where all it holds is', () => {
	const held = tableOf(['Heron', 'Tern']);
	expect(sameRow(held, tableOf(['Skua', 'Tern', 'Gull']), 1)).toBe(true);
	expect(sameRow(held, tableOf(['Tern']), 1)).toBe(false);
	expect(sameRow(held, tableOf(['Heron', 'Skua', 'Tern']), 1)).toBe(false);
	expect(sameRow(held, tableOf(['Heron', 'Tern'], [0, 0, 5, 6]), 1)).toBe(false);
});
