import { expect, it } from 'vitest';
import type { Field } from './form.ts';
import { grouped } from './roles.ts';

it('says what was left out of the description in its place, at its role or in its group where it has none, and names the rest nothing fits apart', () => {
	const absent = (path: string): Field =>
		({ path, state: 'absent', kind: 'column' }) as unknown as Field;
	const { groups, absent: unfit } = grouped([absent('search.caption'), absent('search.time')], {
		lost: {
			'search.caption': 'the caption, the column said, is not in chunks',
			'atlas.sound': 'the x column of the atlas "sound", x, holds text, not numbers',
		},
	});
	expect(
		groups.map(({ name, fields, lost }) => [name, fields.map((field) => field.path), lost]),
	).toEqual([
		['Items', ['search.caption'], []],
		['Also in the tables', [], ['The x column of the atlas "sound", x, holds text, not numbers.']],
	]);
	expect(unfit.map((field) => field.path)).toEqual(['search.time']);
});
